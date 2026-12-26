/** Imports and reconciles many full-size ledgers one after another, checking every cent after each.
 *  A workspace holds at most 100,000 payments, so one million payments are ten ledgers.
 *  npx tsx scripts/stream-benchmark.ts --ledgers=10 --size=100000 --model=matcher-v2.json|none --out=artifacts/performance/stream.json */
import { createHash, randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { RULE_VERSION } from '../src/domain/matching';
import { pool } from '../src/server/db';
import { createWorkspace, fixtureCsv, getState, importRecords, processRun, type RunTimings } from '../src/server/service';

const arg = (name: string, fallback: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback;
const ledgers = Number(arg('ledgers', '1')), size = Number(arg('size', '100000')), model = arg('model', 'matcher-v2.json'), out = arg('out', '');
process.env.QUIET_PROGRESS = 'true';
if (model !== 'none') process.env.ML_MODEL_FILE = model;
const quantile = (v: number[], p: number) => [...v].sort((a, b) => a - b)[Math.max(0, Math.ceil(p * v.length) - 1)];
let peak = 0; const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 50);
const rows: { ledger: number; importSeconds: number; matchSeconds: number; paymentsPerSecond: number; rssMiB: number; computeMs: number; rankMs: number; persistMs: number; automatic: number; correct: number; reviews: number }[] = [], batches: number[] = [];
const data = fixtureCsv(size), truth = new Map(data.fixture.truth.map(t => [t.paymentId, t.invoiceId]));
let modelId: string | null = null;
for (let ledger = 1; ledger <= ledgers; ledger++) {
  const ctx = await createWorkspace();
  let t = performance.now();
  await importRecords(ctx, { type: 'invoice', filename: 'stream-invoices.csv', text: data.invoices });
  await importRecords(ctx, { type: 'payment', filename: 'stream-payments.csv', text: data.payments });
  const importSeconds = (performance.now() - t) / 1000, id = randomUUID();
  await pool.query("INSERT INTO runs(id,workspace_id,principal_id,status,rule_version) VALUES($1,$2,$3,'queued',$4)", [id, ctx.workspaceId, ctx.principalId, RULE_VERSION]);
  let timings!: RunTimings; t = performance.now();
  await processRun(id, { mlEnabled: model !== 'none', onTimings: x => { timings = x; } });
  const matchSeconds = (performance.now() - t) / 1000;
  if (model !== 'none' && !timings.modelId) throw new Error('The model did not load');
  modelId = timings.modelId; batches.push(...timings.batchMs);
  const made = (await pool.query('SELECT payment_id,invoice_id FROM allocations WHERE workspace_id=$1 AND reversed_at IS NULL', [ctx.workspaceId])).rows;
  const correct = made.filter(a => truth.get(a.payment_id) === a.invoice_id).length;
  const unbalanced = (await pool.query('SELECT count(*)::int AS n FROM allocation_groups g WHERE workspace_id=$1 AND g.allocated<>(SELECT sum(amount) FROM allocations a WHERE a.group_id=g.id)', [ctx.workspaceId])).rows[0].n;
  const { totals } = await getState(ctx);
  if (correct !== truth.size || correct !== made.length || unbalanced || totals.paymentTotal !== totals.allocatedTotal + totals.unallocatedTotal || totals.exceptionCount !== data.fixture.reviewPaymentIds.length) throw new Error('The benchmark produced a wrong ledger');
  const row = { ledger, importSeconds, matchSeconds, paymentsPerSecond: size / matchSeconds, rssMiB: process.memoryUsage().rss / 2 ** 20, computeMs: timings.computeMs, rankMs: timings.mlMs, persistMs: timings.persistenceMs, automatic: made.length, correct, reviews: totals.exceptionCount };
  rows.push(row); console.log(JSON.stringify(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Math.round(v * 100) / 100]))));
}
clearInterval(sampler);
const match = rows.reduce((s, r) => s + r.matchSeconds, 0), load = rows.reduce((s, r) => s + r.importSeconds, 0);
const summary = { payments: ledgers * size, invoices: ledgers * data.fixture.invoices.length, matchSeconds: match, importSeconds: load, paymentsPerSecond: ledgers * size / match, slowestLedgerPerSecond: Math.min(...rows.map(r => r.paymentsPerSecond)), endToEndPaymentsPerSecond: ledgers * size / (match + load), batchP50Ms: quantile(batches, 0.5), batchP95Ms: quantile(batches, 0.95), peakRssMiB: peak / 2 ** 20 };
console.log(JSON.stringify(summary, null, 2));
if (out) writeFileSync(out, JSON.stringify({ version: '2.0.0', at: new Date().toISOString(), commit: execSync('git rev-parse HEAD').toString().trim(), command: `npx tsx scripts/stream-benchmark.ts --ledgers=${ledgers} --size=${size} --model=${model} --out=${out}`, modelId, serviceSha256: createHash('sha256').update(readFileSync('src/server/service.ts')).digest('hex'), hardware: { cpu: os.cpus()[0].model, threads: os.cpus().length, memoryGiB: Math.round(os.totalmem() / 2 ** 30), node: process.version }, note: 'Each ledger is the same seed-42 synthetic workload in its own workspace. 70% of payments have exact evidence and are allocated by the rules; the rest are ranked for review. Local PostgreSQL 17 in Docker, queue wait excluded, other work may be running on the machine.', summary, ledgers: rows }, null, 2) + '\n');
await pool.end();
