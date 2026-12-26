/**
 * First stage: a small pool of possible invoices for one payment, taken from
 * four independent channels so a damaged reference, a missing customer or an
 * unusual amount can each fail alone. Every channel is bounded.
 */
import type { Candidate, Invoice, Payment } from '../../domain/matching';
import { bestStretch, compact, grams, lookalike, similarity } from './text';

export const POOL = 20;
const PER_CHANNEL = 24;
/** A piece of text found in more invoices than this says too little to follow. */
const COMMON = 1500;
type Entry = { invoice: Invoice; remaining: number; day: number; key: string };
export type Channel = 'reference' | 'amount' | 'customer';

const dayOf = (iso: string) => Date.parse(iso) / 86_400_000;
function push<K>(map: Map<K, number[]>, key: K, value: number) { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); }
function firstAtLeast(order: number[], value: (i: number) => number, target: number) {
  let low = 0, high = order.length;
  while (low < high) { const mid = (low + high) >>> 1; if (value(order[mid]) < target) low = mid + 1; else high = mid; }
  return low;
}

export class InvoiceIndex {
  readonly entries: Entry[] = [];
  private readonly byGram = new Map<string, number[]>();
  private readonly byCustomer = new Map<string, number[]>();
  private readonly byAmount = new Map<string, number[]>();
  /** The same invoices by balance, per customer, and where each one stands in the currency's list. */
  private readonly byCustomerAmount = new Map<string, number[]>();
  private readonly place: Int32Array;
  private readonly score: Float64Array;
  private last?: { payment: Payment; found: [number, number][] };

  constructor(invoices: Invoice[], outstanding?: Map<string, number>) {
    for (const invoice of invoices) {
      const remaining = outstanding?.get(invoice.id) ?? invoice.amount - invoice.paid;
      if (remaining <= 0) continue;
      const i = this.entries.length;
      this.entries.push({ invoice, remaining, day: dayOf(invoice.invoiceDate), key: lookalike(compact(invoice.id)) });
      for (const g of grams(this.entries[i].key)) push(this.byGram, g, i);
      push(this.byCustomer, `${invoice.currency}|${invoice.customerId}`, i);
      push(this.byAmount, invoice.currency, i);
    }
    for (const list of this.byCustomer.values()) list.sort((a, b) => this.entries[a].day - this.entries[b].day);
    for (const list of this.byAmount.values()) list.sort((a, b) => this.entries[a].remaining - this.entries[b].remaining || this.entries[a].day - this.entries[b].day);
    this.place = new Int32Array(this.entries.length); this.score = new Float64Array(this.entries.length);
    for (const list of this.byAmount.values()) list.forEach((i, k) => { this.place[i] = k; push(this.byCustomerAmount, `${this.entries[i].invoice.currency}|${this.entries[i].invoice.customerId}`, i); });
  }

  /** Shared rules with the exact matcher: same currency, enough balance, and the stated customer. */
  private fits(e: Entry, p: Payment) { return e.invoice.currency === p.currency && e.remaining >= p.amount && (!p.customerId || p.customerId === e.invoice.customerId); }

  private spelledLike(p: Payment): [number, number][] {
    // find() and namesExcluded() ask about the same payment in turn.
    if (this.last?.payment !== p) this.last = { payment: p, found: this.spell(p) };
    return this.last.found;
  }
  private spell(p: Payment): [number, number][] {
    const reference = compact((p.reference ?? '').slice(0, 200));
    if (reference.length < 3) return [];
    const words = (p.reference ?? '').slice(0, 200).split(/[\s,;:()[\]{}"'<>]+/).map(compact).filter(w => /\d/.test(w) && w.length >= 3);
    const wanted = new Set([reference, ...words].flatMap(w => grams(lookalike(w))));
    const { score } = this, touched: number[] = [];
    const total = this.entries.length;
    for (const g of wanted) {
      const list = this.byGram.get(g);
      // Ids that share only common pieces are still reachable through amount and customer.
      if (!list || list.length > COMMON) continue;
      const weight = Math.log1p(total / list.length);
      for (const i of list) { if (score[i] === 0) touched.push(i); score[i] += weight; }
    }
    const found = touched.map((i): [number, number] => [i, score[i]]);
    for (const i of touched) score[i] = 0;
    return found.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  }
  private byBalance(p: Payment): number[] {
    const list = this.byAmount.get(p.currency) ?? [];
    const day = dayOf(p.paymentDate);
    const at = firstAtLeast(list, i => this.entries[i].remaining, p.amount);
    const exact: number[] = [], near: number[] = [];
    const value = (i: number) => this.entries[i].remaining, far = p.amount * 1.05 + 5000;
    // Past `far`, the walk ends at the first invoice that does not fit.
    let end = list.length, from = at, own = list;
    if (p.customerId) {
      for (end = Math.max(at, firstAtLeast(list, value, far)); end < list.length; end++) { const e = this.entries[list[end]]; if (e.remaining > far && !this.fits(e, p)) break; }
      own = this.byCustomerAmount.get(`${p.currency}|${p.customerId}`) ?? [];
      from = firstAtLeast(own, value, p.amount);
    }
    for (let k = from; k < own.length && this.place[own[k]] < end && exact.length < 400 && near.length < PER_CHANNEL / 2; k++) (value(own[k]) === p.amount ? exact : near).push(own[k]);
    // Among equal balances, the invoice most likely being paid was issued shortly before the payment.
    const wait = (i: number) => { const d = day - this.entries[i].day; return d < 0 ? 1000 - d : Math.abs(d - 30); };
    return [...exact.sort((a, b) => wait(a) - wait(b)).slice(0, PER_CHANNEL), ...near];
  }
  private byAccount(p: Payment): number[] {
    if (!p.customerId) return [];
    const list = this.byCustomer.get(`${p.currency}|${p.customerId}`) ?? [];
    const at = firstAtLeast(list, i => this.entries[i].day, dayOf(p.paymentDate));
    return list.slice(Math.max(0, at - PER_CHANNEL), at + 4).filter(i => this.fits(this.entries[i], p));
  }

  /** How well the reference names an open invoice the rules exclude: too small, another customer, another currency. */
  namesExcluded(p: Payment): number {
    const reference = compact((p.reference ?? '').slice(0, 200));
    let best = 0;
    for (const [i] of this.spelledLike(p).slice(0, 6)) if (!this.fits(this.entries[i], p)) { const id = compact(this.entries[i].invoice.id); best = Math.max(best, similarity(bestStretch(reference, id), id.length)); }
    return best;
  }
  /** How ordinary this amount is here: open invoices within 1% of it. In a big ledger an equal amount is weaker evidence. */
  crowd(p: Payment): number {
    const list = this.byAmount.get(p.currency) ?? [], value = (i: number) => this.entries[i].remaining;
    return firstAtLeast(list, value, Math.floor(p.amount * 1.01) + 1) - firstAtLeast(list, value, Math.ceil(p.amount * 0.99));
  }

  around(p: Payment) { return { crowd: this.crowd(p), excluded: this.namesExcluded(p) }; }

  /** The pool, best first, with the channels that found each invoice. */
  find(p: Payment, limit = POOL): { invoice: Invoice; remaining: number; channels: Channel[]; referenceScore: number }[] {
    const reference = this.spelledLike(p).filter(([i]) => this.fits(this.entries[i], p)).slice(0, PER_CHANNEL), amount = this.byBalance(p), account = this.byAccount(p);
    const pool = new Map<number, { channels: Channel[]; rank: number; referenceScore: number }>();
    const add = (i: number, channel: Channel, place: number, referenceScore = 0) => {
      const e = pool.get(i) ?? { channels: [], rank: 0, referenceScore: 0 };
      e.channels.push(channel); e.rank += 1 / (6 + place); e.referenceScore = Math.max(e.referenceScore, referenceScore); pool.set(i, e);
    };
    reference.forEach(([i, s], k) => add(i, 'reference', k, s));
    amount.forEach((i, k) => add(i, 'amount', k));
    // Most recent before the payment first.
    [...account].reverse().forEach((i, k) => add(i, 'customer', k + 6));
    return [...pool].sort((a, b) => b[1].rank - a[1].rank || a[0] - b[0]).slice(0, limit).map(([i, e]) => ({ invoice: this.entries[i].invoice, remaining: this.entries[i].remaining, channels: e.channels, referenceScore: e.referenceScore }));
  }
  candidates(p: Payment, limit = POOL): Candidate[] {
    return this.find(p, limit).map((c, i) => ({ invoiceId: c.invoice.id, score: Math.max(0, 100 - i), reasons: [] }));
  }
}
