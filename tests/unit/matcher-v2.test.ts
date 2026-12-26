import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { reconcile } from '../../src/domain/matching';
import { loadRanker, rankReviews } from '../../src/server/ml';
import { makeLedger } from '../../src/ml/v2/dataset';
import { margin, match, parseMatcher, sigmoid } from '../../src/ml/v2/model';
import { InvoiceIndex, POOL } from '../../src/ml/v2/retrieval';
import { bestStretch, compact } from '../../src/ml/v2/text';

const load = (f: string) => JSON.parse(readFileSync(`models/${f}`, 'utf8'));
const bundle = parseMatcher(load('matcher-v2.json')), model = bundle.models[bundle.selected];

describe('portable model', () => {
  test.each(load('matcher-v2.parity.json').map((p: { model: string }) => [p.model, p]) as [string, { model: string; x: number[][]; ranker: number[]; context: number[][]; right: number[]; absent: number[] }][])('%s gives the same scores as Python', (name, p) => {
    const m = bundle.models[name];
    // XGBoost adds the same starting score to every row of a ranking model. It cannot change an order, so it is not exported.
    const start = name.startsWith('rank_') ? 0.5 : 0;
    p.x.forEach((row, i) => expect(margin(m.ranker, row) + start).toBeCloseTo(p.ranker[i], 3));
    p.context.forEach((row, i) => {
      expect(sigmoid(margin(m.right, row))).toBeCloseTo(p.right[i], 4);
      expect(sigmoid(margin(m.absent, row))).toBeCloseTo(p.absent[i], 4);
    });
  });
  test('refuses a model with a looping tree, other features or no selection', () => {
    const raw = load('matcher-v2.json');
    expect(() => parseMatcher({ ...raw, selected: 'nothing' })).toThrow();
    expect(() => parseMatcher({ ...raw, features: raw.features.slice(1) })).toThrow();
    const looped = structuredClone(raw), trees = looped.models[looped.selected].ranker.trees;
    trees[0].left[0] = 0;
    expect(() => parseMatcher(looped)).toThrow();
  });
});

describe('retrieval and matching', () => {
  const ledger = makeLedger(9001), index = new InvoiceIndex(ledger.invoices);
  test('pools are bounded, unique, and only hold invoices that could take the payment', () => {
    for (const { payment } of ledger.cases) {
      const pool = index.find(payment);
      expect(pool.length).toBeLessThanOrEqual(POOL);
      expect(new Set(pool.map(p => p.invoice.id)).size).toBe(pool.length);
      for (const p of pool) {
        expect(p.remaining).toBeGreaterThanOrEqual(payment.amount);
        expect(p.invoice.currency).toBe(payment.currency);
        if (payment.customerId) expect(p.invoice.customerId).toBe(payment.customerId);
      }
    }
  });
  test('a decision does not depend on the order the database returns invoices in', async () => {
    process.env.ML_MODEL_FILE = 'matcher-v2.json';
    const ranker = (await loadRanker(true))!, payments = ledger.cases.map(c => c.payment);
    const run = (invoices: typeof ledger.invoices) => { const result = reconcile(invoices, payments, new Set()); rankReviews(ranker, invoices, payments, result); return new Map(result.reviews.map(r => [r.paymentId, r])); };
    const a = run(ledger.invoices);
    expect(a.size).toBeGreaterThan(20);
    expect(run([...ledger.invoices].reverse())).toEqual(a);
  });
  test('an empty ledger is answered with no match', () => {
    expect(match(model, new InvoiceIndex([]), ledger.cases[0].payment)).toEqual({ ranked: [], confidence: 0, noInvoice: 1, accept: false });
  });
  test('misread characters and swapped digits stay close, other numbers do not', () => {
    const id = compact('INV-204815');
    expect(bestStretch(compact('INV-2O48I5'), id)).toBeLessThan(bestStretch(compact('INV-739206'), id));
    expect(bestStretch(compact('INV-204851'), id)).toBeLessThan(bestStretch(compact('INV-739206'), id));
  });
});

test('training ledgers repeat exactly and never share an invoice across roles', () => {
  expect(makeLedger(3)).toEqual(makeLedger(3));
  const seen = new Map<string, string>();
  for (let i = 0; i < 40; i++) { const l = makeLedger(i); expect(seen.has(l.id)).toBe(false); seen.set(l.id, l.role); }
  expect(new Set(seen.values()).size).toBeGreaterThan(1);
});
