/** Writes training pools as binary features. npx tsx scripts/ml2-data.ts [--without=ocr,transposed] [--out=.local/ml2] */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { InvoiceIndex } from '../src/ml/v2/retrieval';
import { FEATURES, FEATURE_VERSION, features } from '../src/ml/v2/features';
import { GENERATOR_VERSION, makeLedger, type Role } from '../src/ml/v2/dataset';

const args = new Map(process.argv.slice(2).map(a => a.replace(/^--/, '').split('=') as [string, string]));
const without = args.get('without')?.split(',').filter(Boolean) ?? [];
const out = args.get('out') ?? '.local/ml2', ledgers = Number(args.get('ledgers') ?? 500);
mkdirSync(out, { recursive: true });
const store: Record<Role, { x: Float32Array[]; y: number[]; groups: { n: number; valid: boolean; kind: string; size: number }[] }> = { train: { x: [], y: [], groups: [] }, selection: { x: [], y: [], groups: [] }, calibration: { x: [], y: [], groups: [] }, threshold: { x: [], y: [], groups: [] } };
let valid = 0, found = 0;
for (let i = 0; i < ledgers; i++) {
  const ledger = makeLedger(i, { without });
  const index = new InvoiceIndex(ledger.invoices), s = store[ledger.role];
  for (const c of ledger.cases) {
    const pool = index.find(c.payment);
    for (const row of features(c.payment, pool, index.around(c.payment))) s.x.push(Float32Array.from(row));
    for (const q of pool) s.y.push(Number(q.invoice.id === c.truth));
    s.groups.push({ n: pool.length, valid: c.truth !== null, kind: c.kind, size: ledger.invoices.length });
    if (c.truth) { valid++; found += Number(pool.some(q => q.invoice.id === c.truth)); }
  }
}
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const files: Record<string, string> = {}, counts: Record<string, unknown> = {};
for (const [role, s] of Object.entries(store)) {
  const flat = new Float32Array(s.x.length * FEATURES.length); s.x.forEach((r, i) => flat.set(r, i * FEATURES.length));
  const x = Buffer.from(flat.buffer), meta = JSON.stringify({ y: s.y, groups: s.groups });
  writeFileSync(`${out}/${role}.f32`, x); writeFileSync(`${out}/${role}.json`, meta);
  files[`${role}.f32`] = sha(x); files[`${role}.json`] = sha(meta); counts[role] = { payments: s.groups.length, pairs: s.y.length };
}
const sources = Object.fromEntries(['text', 'retrieval', 'features', 'dataset'].map(n => [`src/ml/v2/${n}.ts`, sha(readFileSync(`src/ml/v2/${n}.ts`, 'utf8').replace(/\r\n/g, '\n'))]));
writeFileSync(`${out}/manifest.json`, JSON.stringify({ generatorVersion: GENERATOR_VERSION, featureVersion: FEATURE_VERSION, features: FEATURES, ledgers, without, counts, retrievalRecall: found / valid, sources, files }, null, 2) + '\n');
console.log(JSON.stringify({ counts, retrievalRecall: found / valid }));
