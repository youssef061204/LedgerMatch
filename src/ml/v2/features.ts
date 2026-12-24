/** Second stage: the only feature code, used by training export and by live matching. Labels never enter it. */
import type { Invoice, Payment } from '../../domain/matching';
import { bestStretch, compact, damage, lookalike, similarity } from './text';

export const FEATURE_VERSION = '2.0.0';
export const FEATURES = [
  'whole_similarity', 'stretch_similarity', 'word_similarity', 'digits_similarity', 'id_inside', 'lookalike_equal', 'reference_missing', 'reference_has_digits',
  'reference_length_ratio', 'stretch_lead', 'stretch_place', 'whole_lead', 'digits_lead', 'reference_score', 'reference_score_lead', 'shared_end', 'shared_start',
  'amount_exact', 'amount_gap_log', 'amount_gap_ratio', 'paid_fraction', 'round_fraction', 'fee_sized_gap', 'exact_rivals', 'only_exact',
  'customer_given', 'customer_open_invoices', 'days_since_invoice', 'days_from_due', 'issued_after_payment', 'age_place', 'pool_size',
  'found_by_reference', 'found_by_amount', 'found_by_customer', 'channels', 'crowd_log', 'another_is_exact', 'named_but_other_exact', 'names_excluded', 'names_excluded_lead',
] as const;
export type Pool = { invoice: Invoice; remaining: number; channels: string[]; referenceScore: number }[];
const days = (a: string, b: string) => (Date.parse(a) - Date.parse(b)) / 86_400_000;
const clamp = (n: number, m: number) => Math.max(-m, Math.min(m, n));

export function features(p: Payment, pool: Pool, around: { crowd: number; excluded: number }): number[][] {
  const text = (p.reference ?? '').slice(0, 200);
  const reference = compact(text), digits = reference.replace(/\D/g, '');
  const words = text.split(/[\s,;:()[\]{}"'<>]+/).map(compact).filter(w => w.length >= 3).slice(0, 12);
  const base = pool.map(c => {
    const id = compact(c.invoice.id), idDigits = id.replace(/\D/g, '');
    let start = 0, end = 0;
    while (start < id.length && start < reference.length && id[start] === reference[start]) start++;
    while (end < id.length && end < reference.length && id[id.length - 1 - end] === reference[reference.length - 1 - end]) end++;
    return {
      id, whole: reference ? similarity(damage(reference, id), Math.max(reference.length, id.length)) : 0,
      stretch: reference ? similarity(bestStretch(reference, id), id.length) : 0,
      word: words.length ? Math.max(...words.map(w => similarity(damage(w, id), Math.max(w.length, id.length)))) : 0,
      digits: digits && idDigits ? similarity(bestStretch(digits, idDigits), idDigits.length) : 0,
      start: start / id.length, end: end / id.length,
    };
  });
  const lead = (values: number[], i: number) => values[i] - values.reduce((m, v, j) => (j !== i && v > m ? v : m), 0);
  const stretches = base.map(b => b.stretch), wholes = base.map(b => b.whole), digitScores = base.map(b => b.digits), scores = pool.map(c => c.referenceScore);
  const exact = pool.filter(c => c.remaining === p.amount).length;
  const waits = pool.map(c => Math.abs(days(p.paymentDate, c.invoice.invoiceDate) - 30));
  return pool.map((c, i) => {
    const b = base[i], gap = c.remaining - p.amount, age = days(p.paymentDate, c.invoice.invoiceDate), fraction = p.amount / Math.max(1, c.remaining);
    const row = [
      b.whole, b.stretch, b.word, b.digits, Number(!!reference && reference.includes(b.id)), Number(!!reference && lookalike(reference) === lookalike(b.id)), Number(!reference), Number(!!digits),
      reference ? Math.min(4, reference.length / b.id.length) : 0, lead(stretches, i), stretches.filter(v => v > b.stretch).length, lead(wholes, i), lead(digitScores, i), c.referenceScore, lead(scores, i), b.end, b.start,
      Number(gap === 0), Math.log1p(Math.abs(gap)), Math.abs(gap) / Math.max(1, c.remaining), fraction, Number([0.25, 0.5, 0.75, 0.2, 0.3, 0.6].some(f => Math.abs(fraction - f) < 0.0005)), Number(gap > 0 && gap <= 3500), exact, Number(gap === 0 && exact === 1),
      Number(!!p.customerId), p.customerId ? pool.filter(x => x.invoice.customerId === p.customerId).length : 0, clamp(age, 730), clamp(days(p.paymentDate, c.invoice.dueDate), 730), Number(age < 0), waits.filter(w => w < waits[i]).length, pool.length,
      Number(c.channels.includes('reference')), Number(c.channels.includes('amount')), Number(c.channels.includes('customer')), c.channels.length, Math.log1p(around.crowd), Number(gap !== 0 && exact > 0), Number(gap !== 0 && exact > 0 && b.stretch >= 0.99), around.excluded, around.excluded - b.stretch,
    ].map(Math.fround);
    if (row.length !== FEATURES.length || row.some(n => !Number.isFinite(n))) throw new Error('Invalid feature vector');
    return row;
  });
}

/** What the pool looks like once ranked: the evidence for "is the first one right" and "is there an invoice at all". */
export const CONTEXT = ['top', 'lead', 'pool_size', 'reference_missing', 'reference_has_digits', 'customer_given', 'best_stretch', 'top_stretch', 'top_stretch_lead', 'top_whole', 'top_exact', 'exact_rivals', 'top_gap_ratio', 'top_days', 'crowd_log', 'another_is_exact', 'evidence_conflict', 'names_excluded', 'names_excluded_lead'] as const;
export function context(rows: number[][], scores: number[], order: number[]): number[] {
  const f = (name: typeof FEATURES[number], i: number) => rows[i][FEATURES.indexOf(name)];
  const top = order[0];
  return [scores[top], order.length > 1 ? scores[top] - scores[order[1]] : 10, order.length, f('reference_missing', top), f('reference_has_digits', top), f('customer_given', top), Math.max(...rows.map((_, i) => f('stretch_similarity', i))), f('stretch_similarity', top), f('stretch_lead', top), f('whole_similarity', top), f('amount_exact', top), f('exact_rivals', top), f('amount_gap_ratio', top), f('days_since_invoice', top), f('crowd_log', top), f('another_is_exact', top), f('named_but_other_exact', top), f('names_excluded', top), f('names_excluded_lead', top)].map(Math.fround);
}
