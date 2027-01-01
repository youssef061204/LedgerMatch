/** What a reviewer waits for, in a new database: first a run watched from the app, then a second ledger whose pages are opened as soon as its run ends.
 *  npx tsx --env-file=.env scripts/page-benchmark.ts [size]. The database keeps the ledgers, so use an empty, disposable one. */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { RULE_VERSION } from '../src/domain/matching';
import { pool } from '../src/server/db';
import { createWorkspace, fixtureCsv, getPayment, getState, importRecords, processRun } from '../src/server/service';

process.env.QUIET_PROGRESS = 'true';
const size = Number(process.argv[2] ?? 10000), POLL = 1500, GIVE_UP = 60_000;
if (!Number.isInteger(size) || size < 12 || size > 100000) throw new Error('Size must be an integer from 12 to 100000.');
pool.on('connect', client => void client.query(`SET statement_timeout=${GIVE_UP}`));
const data = fixtureCsv(size), result: Record<string, number | string> = { size };
async function ledger() {
  const ctx = await createWorkspace(), id = randomUUID();
  await importRecords(ctx, { type: 'invoice', filename: 'invoices.csv', text: data.invoices });
  await importRecords(ctx, { type: 'payment', filename: 'payments.csv', text: data.payments });
  await pool.query("INSERT INTO runs(id,workspace_id,principal_id,status,rule_version) VALUES($1,$2,$3,'queued',$4)", [id, ctx.workspaceId, ctx.principalId, RULE_VERSION]);
  return { ctx, id };
}
async function time(name: string, work: () => Promise<unknown>) {
  const from = performance.now();
  result[name] = await work().then(() => Math.round((performance.now() - from) * 10) / 10, () => `gave up after ${GIVE_UP / 1000} s`);
}

const watched = await ledger(), start = performance.now(), since = () => Math.round(performance.now() - start);
const run = processRun(watched.id).then(() => { result.watchedRunMs = since(); });
// The app asks every 1.5 seconds and ignores an answer once it has asked again.
let latest = 0, timer: NodeJS.Timeout | undefined;
const pending: Promise<unknown>[] = [];
await new Promise<void>(done => {
  timer = setInterval(() => {
    const request = ++latest;
    pending.push(getState(watched.ctx).then(state => {
      if (request === latest && state.run?.status === 'completed') { result.appShowsResultMs ??= since(); done(); }
    }, () => {}));
    if (since() > 100_000) { result.appShowsResultMs = 'not within 100 s'; done(); }
  }, POLL);
});
clearInterval(timer); await run; await Promise.all(pending);

const { ctx, id } = await ledger();
await time('runMs', () => processRun(id));
for (const view of ['dashboard', 'invoices', 'payments', 'exceptions', 'audit']) await time(`${view}Ms`, () => getState(ctx, { view }));
await time('paymentMs', () => getPayment(ctx, 'PAY-1001'));
console.log(JSON.stringify(result));
await pool.end();
