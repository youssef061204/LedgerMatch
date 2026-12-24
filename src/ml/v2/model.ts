/** Portable execution of the trained matcher. Parity with native XGBoost is tested in tests/unit/matcher-v2.test.ts. */
import { z } from 'zod';
import type { Invoice, Payment } from '../../domain/matching';
import { CONTEXT, FEATURES, context, features } from './features';
import { InvoiceIndex, type Channel } from './retrieval';

const linear = z.object({ kind: z.literal('linear'), coefficients: z.array(z.number()), intercept: z.number() });
const tree = z.object({ feature: z.array(z.number().int()), threshold: z.array(z.number()), left: z.array(z.number().int()), right: z.array(z.number().int()), value: z.array(z.number()) });
const predictor = z.discriminatedUnion('kind', [linear, z.object({ kind: z.literal('boosted'), trees: z.array(tree).min(1).max(1000) })]);
const model = z.object({ ranker: predictor, right: predictor, absent: predictor, threshold: z.number(), limits: z.array(z.object({ target: z.number(), threshold: z.number(), accepted: z.number(), precision: z.number().nullable(), coverage: z.number() })) });
const schema = z.object({ version: z.literal('2.0.0'), features: z.array(z.string()), selected: z.string(), modelId: z.string(), models: z.record(z.string(), model), metadata: z.record(z.string(), z.unknown()).optional() });
export type Predictor = z.infer<typeof predictor>;
export type MatcherModel = z.infer<typeof model>;
export type Matcher = z.infer<typeof schema>;

function check(p: Predictor, width: number) {
  if (p.kind === 'linear') { if (p.coefficients.length !== width) throw new Error('Wrong number of coefficients'); return; }
  for (const t of p.trees) {
    const n = t.feature.length;
    if (!n || n > 10_000 || [t.threshold, t.left, t.right, t.value].some(a => a.length !== n)) throw new Error('Invalid tree shape');
    // Children always come later, so a walk always ends.
    for (let i = 0; i < n; i++) if (t.feature[i] < -1 || t.feature[i] >= width || (t.feature[i] !== -1 && [t.left[i], t.right[i]].some(c => c <= i || c >= n))) throw new Error('Invalid tree');
  }
}
export function parseMatcher(value: unknown): Matcher {
  const m = schema.parse(value);
  if (JSON.stringify(m.features) !== JSON.stringify(FEATURES)) throw new Error('The model was trained on other features');
  if (!m.models[m.selected]) throw new Error('The selected model is missing');
  for (const x of Object.values(m.models)) { check(x.ranker, FEATURES.length); check(x.right, CONTEXT.length); check(x.absent, CONTEXT.length); }
  return m;
}
export const sigmoid = (n: number) => 1 / (1 + Math.exp(-Math.max(-40, Math.min(40, n))));
export function margin(p: Predictor, row: number[]): number {
  if (p.kind === 'linear') return p.coefficients.reduce((s, w, i) => s + w * row[i], p.intercept);
  let sum = 0;
  for (const t of p.trees) {
    let i = 0;
    while (t.feature[i] !== -1) i = row[t.feature[i]] < Math.fround(t.threshold[i]) ? t.left[i] : t.right[i];
    sum = Math.fround(sum + Math.fround(t.value[i]));
  }
  return sum;
}
export type Ranked = { invoiceId: string; score: number; remaining: number; channels: Channel[]; evidence: { reference: number; exactAmount: boolean; daysAfterInvoice: number } };
export type Decision = { ranked: Ranked[]; confidence: number; noInvoice: number; accept: boolean };

export function match(m: MatcherModel, index: InvoiceIndex, payment: Payment): Decision {
  const pool = index.find(payment);
  if (!pool.length) return { ranked: [], confidence: 0, noInvoice: 1, accept: false };
  const rows = features(payment, pool, index.around(payment)), scores = rows.map(r => margin(m.ranker, r));
  const order = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
  const c = context(rows, scores, order), confidence = sigmoid(margin(m.right, c));
  const at = (name: typeof FEATURES[number], i: number) => rows[i][FEATURES.indexOf(name)];
  return {
    ranked: order.map(i => ({ invoiceId: pool[i].invoice.id, score: scores[i], remaining: pool[i].remaining, channels: pool[i].channels, evidence: { reference: at('stretch_similarity', i), exactAmount: at('amount_exact', i) === 1, daysAfterInvoice: at('days_since_invoice', i) } })),
    confidence, noInvoice: sigmoid(margin(m.absent, c)), accept: confidence >= m.threshold,
  };
}
