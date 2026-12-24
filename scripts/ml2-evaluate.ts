/**
 * The published comparison: old matcher, v2 rankers, and v2 trained without
 * any OCR or transposition example, on the same payments.
 *   npx tsx scripts/ml2-evaluate.ts [--check-only]
 * Writes artifacts/evaluation/matcher-v2.json. Nothing is fitted here.
 */
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { reconcile, type Invoice, type Payment } from '../src/domain/matching';
import { HOLD_STATUSES, parseModel, rankVectors } from '../src/ml/model';
import { features as oldFeatures } from '../src/ml/features';
import { InvoiceIndex } from '../src/ml/v2/retrieval';
import { match, parseMatcher } from '../src/ml/v2/model';
import { seededRandom } from '../src/ml/dataset';

type Case = { id: string; payment: Payment; truth: string | null; kind: string; family: string; withheld?: boolean; identifiable: boolean | null; ledger: string };
type Set_ = { cases: Case[]; ledgers: Map<string, Invoice[]> };
type Row = { rank: number; accepted: boolean; right: boolean; confidence: number };
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const lines = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map(l => JSON.parse(l));

function frozen(name: string, draw = ''): Set_ {
  const manifest = JSON.parse(readFileSync(`evaluation/v2/manifest${draw}.json`, 'utf8'));
  for (const f of [`${name}-ledgers.jsonl`, `${name}-cases.jsonl`]) if (sha(readFileSync(`.local/eval-v2${draw}/${f}`)) !== manifest.sha256[f]) throw new Error(`${f} is not the frozen file; run node evaluation/v2/generate.mjs`);
  return { ledgers: new Map(lines(`.local/eval-v2${draw}/${name}-ledgers.jsonl`).map(l => [l.ledger, l.invoices])), cases: lines(`.local/eval-v2${draw}/${name}-cases.jsonl`) };
}
/** The 2026-09 test and withheld-corruption sets, exactly as they were published. */
function historical(name: string): Set_ {
  const manifest = JSON.parse(readFileSync('.local/ml-data/manifest.json', 'utf8')), bytes = readFileSync(`.local/ml-data/${name}.jsonl`);
  if (sha(bytes) !== manifest.files[name]) throw new Error(`${name} changed`);
  const samples = bytes.toString('utf8').trim().split('\n').map(l => JSON.parse(l)).filter(s => s.route === 'exception');
  // Two invoices with the same balance, dates and customer, and no usable reference, cannot be told apart by anyone.
  return { ledgers: new Map(samples.map(s => [s.id, s.invoices])), cases: samples.map(s => ({ id: s.id, ledger: s.id, payment: s.payment, truth: s.trueInvoiceId, kind: s.scenario, family: s.scenario, identifiable: s.trueInvoiceId === null ? null : !['missing', 'incorrect_reference', 'outside_candidates', 'duplicate_looking', 'misleading'].includes(s.scenario) })) };
}

const divide = (a: number, b: number) => (b ? a / b : null);
function wilson(k: number, n: number) { if (!n) return null; const z = 1.96, p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - h) / d, (c + h) / d]; }
function summary(rows: Row[], cases: Case[]) {
  const valid = rows.filter((_, i) => cases[i].truth), clear = rows.filter((_, i) => cases[i].identifiable), accepted = rows.filter(r => r.accepted), right = accepted.filter(r => r.right).length;
  const within = (k: number, of: Row[]) => divide(of.filter(r => r.rank > 0 && r.rank <= k).length, of.length);
  const hits = valid.filter(r => r.rank === 1).length, clearHits = clear.filter(r => r.rank === 1).length;
  return { payments: rows.length, withInvoice: valid.length, top1: divide(hits, valid.length), top1Interval95: wilson(hits, valid.length), recall: { 1: within(1, valid), 5: within(5, valid), 10: within(10, valid), 20: within(20, valid) },
    identifiable: clear.length, identifiableTop1: divide(clearHits, clear.length), identifiableTop1Interval95: wilson(clearHits, clear.length), identifiableRecall20: within(20, clear),
    accepted: accepted.length, precision: divide(right, accepted.length), precisionInterval95: wilson(right, accepted.length), coverage: divide(accepted.length, rows.length), wrongAccepted: accepted.length - right,
    acceptedWithoutInvoice: rows.filter((r, i) => r.accepted && !cases[i].truth).length, brier: divide(rows.reduce((s, r) => s + (r.confidence - Number(r.right)) ** 2, 0), rows.length) };
}
/** Paired bootstrap over whole ledgers for the synthetic sets, over payments when there is one ledger. */
function paired(a: Row[], b: Row[], cases: Case[], value: (r: Row, c: Case) => number | null) {
  const units = new Map<string, { a: number; b: number; n: number }>(), single = new Set(cases.map(c => c.ledger)).size === 1;
  cases.forEach((c, i) => { const x = value(a[i], c), y = value(b[i], c); if (x === null || y === null) return; const k = single ? c.id : c.ledger, u = units.get(k) ?? { a: 0, b: 0, n: 0 }; u.a += x; u.b += y; u.n++; units.set(k, u); });
  const list = [...units.values()], random = seededRandom(97), diffs: number[] = [];
  for (let t = 0; t < 2000; t++) { let d = 0, n = 0; for (let i = 0; i < list.length; i++) { const u = list[Math.floor(random() * list.length)]; d += u.b - u.a; n += u.n; } diffs.push(d / n); }
  diffs.sort((x, y) => x - y);
  return { difference: list.reduce((s, u) => s + u.b - u.a, 0) / list.reduce((s, u) => s + u.n, 0), interval95: [diffs[50], diffs[1949]], resampledBy: single ? 'payment' : 'ledger', resamples: 2000 };
}

const oldText = readFileSync('models/ranker.json', 'utf8'), old = parseModel(JSON.parse(oldText));
const text = readFileSync('models/matcher-v2.json', 'utf8'), matcher = parseMatcher(JSON.parse(text));
const strictText = readFileSync('.local/ml2-strict/matcher.json', 'utf8'), strict = parseMatcher(JSON.parse(strictText));
const report: Record<string, unknown> = {};
for (const [name, set] of Object.entries({ ...(process.argv.includes('--confirm') ? { confirm_synthetic: frozen('synthetic', '-confirm'), confirm_retail: frozen('retail', '-confirm') } : {}), synthetic: frozen('synthetic'), retail: frozen('retail'), historical_test: historical('test'), historical_withheld: historical('robustness') })) {
  const rows: Record<string, Row[]> = { v1_logistic: [], v1_xgboost: [] };
  const cases: Case[] = [];
  const latency: number[] = [];
  const indexes = new Map<string, InvoiceIndex>();
  for (const c of set.cases) {
    const invoices = set.ledgers.get(c.ledger)!;
    // Both systems start with the exact rules; only what those leave for review is ranked.
    const base = reconcile(invoices, [c.payment], new Set(), { candidateLimit: 20 });
    if (base.allocations.length) continue;
    cases.push(c);
    const review = base.reviews[0], held = HOLD_STATUSES.has(review.status);
    const x = oldFeatures(c.payment, invoices, review.candidates), ids = review.candidates.map(q => q.invoiceId);
    for (const m of ['logistic', 'xgboost'] as const) { const r = rankVectors(old.models[m], x, ids); rows[`v1_${m}`].push({ rank: r.order.findIndex(i => ids[i] === c.truth) + 1, accepted: !held && r.order.length > 0 && r.confidence >= old.models[m].threshold, right: r.order.length > 0 && ids[r.order[0]] === c.truth, confidence: r.confidence }); }
    if (!indexes.has(c.ledger)) indexes.set(c.ledger, new InvoiceIndex(invoices));
    const index = indexes.get(c.ledger)!;
    const run = (key: string, m: (typeof matcher.models)[string]) => { const start = performance.now(), d = match(m, index, c.payment); if (key === 'v2') latency.push(performance.now() - start); (rows[key] ??= []).push({ rank: d.ranked.findIndex(q => q.invoiceId === c.truth) + 1, accepted: !held && d.accept, right: d.ranked.length > 0 && d.ranked[0].invoiceId === c.truth, confidence: d.confidence }); };
    run('v2', matcher.models[matcher.selected]);
    for (const k of Object.keys(matcher.models)) if (k !== matcher.selected) run(`v2_${k}`, matcher.models[k]);
    run('v2_without_ocr_training', strict.models[strict.selected]);
  }
  const by = (key: (c: Case) => string) => Object.fromEntries([...new Set(cases.map(key))].sort().map(v => { const at = cases.flatMap((c, i) => (key(c) === v ? [i] : [])); return [v, Object.fromEntries(['v1_xgboost', 'v2'].map(m => { const s = summary(at.map(i => rows[m][i]), at.map(i => cases[i])); return [m, { payments: s.payments, top1: s.top1, identifiableTop1: s.identifiableTop1, recall20: s.recall[20], precision: s.precision, coverage: s.coverage }]; }))]; }));
  latency.sort((a, b) => a - b);
  report[name] = { exactRuleAllocations: set.cases.length - cases.length, models: Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, summary(r, cases)])),
    v2AgainstV1: { top1: paired(rows.v1_xgboost, rows.v2, cases, (r, c) => (c.truth ? Number(r.rank === 1) : null)), identifiableTop1: paired(rows.v1_xgboost, rows.v2, cases, (r, c) => (c.identifiable ? Number(r.rank === 1) : null)), correctlyAccepted: paired(rows.v1_xgboost, rows.v2, cases, r => Number(r.accepted && r.right)) },
    byKind: by(c => c.kind), byFamily: by(c => c.family), latencyMs: { p50: latency[Math.floor(latency.length / 2)], p95: latency[Math.floor(latency.length * 0.95)] },
    mistakes: cases.flatMap((c, i) => (rows.v2[i].accepted && !rows.v2[i].right ? [{ id: c.id, kind: c.kind, family: c.family, reference: c.payment.reference, truth: c.truth, confidence: rows.v2[i].confidence }] : [])).slice(0, 25) };
  const show = (k: string) => { const s = summary(rows[k], cases); return `${k.padEnd(26)} top1 ${(100 * s.top1!).toFixed(2)} clear ${(100 * s.identifiableTop1!).toFixed(2)} R@20 ${(100 * s.recall[20]!).toFixed(2)} (${(100 * s.identifiableRecall20!).toFixed(2)}) precision ${s.precision === null ? '-' : (100 * s.precision).toFixed(2)} coverage ${(100 * s.coverage!).toFixed(2)} wrong ${s.wrongAccepted}`; };
  console.log(`\n${name}: ${cases.length} reviewed payments`); for (const k of Object.keys(rows)) console.log(' ', show(k));
}
writeFileSync('artifacts/evaluation/matcher-v2.json', JSON.stringify({ version: '2.0.0', evaluatedAt: new Date().toISOString(), commit: execSync('git rev-parse HEAD').toString().trim(), command: 'npx tsx scripts/ml2-evaluate.ts', hardware: cpus()[0].model, modelId: matcher.modelId, modelSha256: sha(text), strictModelSha256: sha(strictText), baselineSha256: sha(oldText), evaluation: JSON.parse(readFileSync('evaluation/v2/manifest.json', 'utf8')),
  definitions: { top1: 'Right invoice ranked first, over every reviewed payment that has one invoice, including pools that miss it.', identifiable: 'The same, over payments whose evidence fits exactly one invoice under rules that use no model.', precision: 'Right recommendations over all recommendations made.', coverage: 'Recommendations over all reviewed payments.', retail: 'Real invoices, simulated payments.', withoutOcr: 'The same method trained with every OCR and transposition example removed.' }, results: report }, null, 2) + '\n');
