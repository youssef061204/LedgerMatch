import { describe, expect, test } from 'vitest';
import { checkSplit, MAX_INVOICES, MAX_LINES, namesInvoice, SEARCH_BUDGET, splitPayment, type OpenInvoice } from '../../src/domain/allocation';

const inv = (id: string, outstanding: number, more: Partial<OpenInvoice> = {}): OpenInvoice => ({ id, customerId: 'C1', currency: 'CAD', invoiceDate: '2026-08-01', outstanding, ...more });
const pay = (amount: number, reference: string | null = null, more = {}) => ({ amount, currency: 'CAD', customerId: 'C1' as string | null, reference, paymentDate: '2026-09-01', ...more });
function random(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; }; }

describe('splitting a payment', () => {
  test('$12,450.00 covers $7,200, $3,750 and $1,500', () => {
    const r = splitPayment(pay(1_245_000), [inv('A', 720_000), inv('B', 375_000), inv('C', 150_000), inv('D', 480_000), inv('E', 299_900)]);
    expect(r.splits[0]).toMatchObject({ kind: 'exact', credit: 0, lines: [{ invoiceId: 'A', amount: 720_000 }, { invoiceId: 'B', amount: 375_000 }, { invoiceId: 'C', amount: 150_000 }] });
    expect(r.complete).toBe(true);
  });
  test('invoices named in the reference come first', () => {
    const r = splitPayment(pay(300, 'INV-3 INV-4'), [inv('INV-1', 100), inv('INV-2', 200), inv('INV-3', 140), inv('INV-4', 160)]);
    expect(r.splits[0].lines.map(l => l.invoiceId).sort()).toEqual(['INV-3', 'INV-4']);
    expect(r.splits.length).toBe(2);
  });
  test('an overpayment settles what was named and leaves credit', () => {
    expect(splitPayment(pay(1000, 'INV-1'), [inv('INV-1', 900)]).splits[0]).toMatchObject({ kind: 'credit', credit: 100, lines: [{ invoiceId: 'INV-1', amount: 900 }] });
  });
  test('without a customer only written invoices of one customer are used', () => {
    const open = [inv('INV-1', 100), inv('INV-2', 200, { customerId: 'C2' })];
    expect(splitPayment(pay(300, null, { customerId: null }), open).splits).toEqual([]);
    expect(splitPayment(pay(300, 'INV-1 INV-2', { customerId: null }), open).splits).toEqual([]);
  });
  test('a longer number does not name a shorter invoice', () => {
    expect(namesInvoice('payment INV-1042', 'INV-104')).toBe(false);
    expect(namesInvoice('payment INV 104', 'INV-104')).toBe(true);
    expect(namesInvoice('inv-104, inv-105', 'INV-105')).toBe(true);
    expect(namesInvoice('20481', '481')).toBe(false);
  });
  test('finds every exact combination a brute force search finds', () => {
    const r = random(7);
    for (let n = 0; n < 400; n++) {
      const open = Array.from({ length: 2 + Math.floor(r() * 10) }, (_, i) => inv(`I${i}`, 1 + Math.floor(r() * 30))), amount = 1 + Math.floor(r() * 80);
      let expected = 0;
      for (let mask = 1; mask < 2 ** open.length; mask++) { const c = open.filter((_, i) => mask & (1 << i)); if (c.length <= MAX_LINES && c.reduce((s, i) => s + i.outstanding, 0) === amount) expected++; }
      expect(splitPayment(pay(amount), open, { limit: 1e6 }).splits.filter(s => s.kind === 'exact').length).toBe(expected);
    }
  });
  test('the worst case stays inside the limits', () => {
    const r = splitPayment(pay(1_000_003), Array.from({ length: 300 }, (_, i) => inv(`I${i}`, 200_000 + i * 2)));
    expect(r.considered).toBe(MAX_INVOICES);
    expect(r.searched).toBeLessThanOrEqual(SEARCH_BUDGET + 1);
  });
});

// 100,000 random sequences of allocating and reversing, checked after every step.
test('no sequence of allocations and reversals creates or loses a cent', { timeout: 120_000 }, () => {
  const r = random(20261224), pick = (n: number) => Math.floor(r() * n);
  let applied = 0, refused = 0, reversed = 0, credits = 0;
  for (let sequence = 0; sequence < 100_000; sequence++) {
    const owed = Array.from({ length: 2 + pick(4) }, () => 1 + pick(400)), paid = owed.map(() => 0);
    const money = Array.from({ length: 1 + pick(3) }, () => 1 + pick(900));
    const active = new Map<number, { lines: { invoiceId: string; amount: number }[]; credit: number }>();
    for (let step = 0; step < 5; step++) {
      const p = pick(money.length), held = active.get(p);
      if (held) { for (const l of held.lines) paid[+l.invoiceId.slice(3)] -= l.amount; active.delete(p); reversed++; }
      else {
        const open = owed.map((o, i) => inv(`INV${i}`, o - paid[i])), balances = new Map(open.map(i => [i.id, i]));
        const payment = pay(money[p], r() < 0.4 ? `INV${pick(owed.length)}` : null);
        const suggested = splitPayment(payment, open).splits[0];
        // Half follow the suggestion; half are arbitrary, and mostly wrong, requests.
        const request = suggested && r() < 0.5 ? suggested : { lines: owed.map((_, i) => ({ invoiceId: `INV${i}`, amount: pick(300) })).filter(() => r() < 0.6), credit: pick(3) ? 0 : pick(200) };
        const problem = checkSplit(payment, request.lines, request.credit, balances);
        if (request === suggested && problem) throw new Error(`Suggested a split the rules refuse: ${problem}`);
        if (problem) { refused++; continue; }
        for (const l of request.lines) paid[+l.invoiceId.slice(3)] += l.amount;
        active.set(p, { lines: request.lines, credit: request.credit }); applied++; if (request.credit) credits++;
      }
      let total = 0;
      for (const [id, a] of active) { const sum = a.lines.reduce((s, l) => s + l.amount, 0); if (sum + a.credit !== money[id]) throw new Error('Payment not conserved'); total += sum; }
      if (paid.reduce((a, b) => a + b, 0) !== total || paid.some((x, i) => x < 0 || x > owed[i])) throw new Error('Invoice not conserved');
    }
  }
  expect(Math.min(applied, refused, reversed)).toBeGreaterThan(10_000);
  expect(credits).toBeGreaterThan(0);
});
