/**
 * Independent matching evaluation, written and frozen before the v2 matcher.
 *
 *   node evaluation/v2/generate.mjs          writes .local/eval-v2/*.jsonl
 *   node evaluation/v2/generate.mjs --check  only checks them against manifest.json
 *   node evaluation/v2/generate.mjs --confirm  the second draw, used once after the
 *                                             first one had been looked at
 *
 * It shares no code with src/ and no id formats, corruption routines or random
 * generator with the training data. Two sets:
 *   synthetic  40 ledgers of 250 invoices, 125 payments each
 *   retail     real invoices (UCI Online Retail II) with SIMULATED payments;
 *              the source has no payment records, so these are not real payments
 *
 * Every case says whether the evidence singles out one invoice ("identifiable").
 * That label uses only the plain edit distance below, never a model.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const CONFIRM = process.argv.includes("--confirm");
function xorshift(base) {
  const seed = base + (CONFIRM ? 5_000_011 : 0);
  let s = BigInt(seed) * 0x9e3779b97f4a7c15n & 0xffffffffffffffffn || 1n;
  return () => { s ^= s << 13n & 0xffffffffffffffffn; s ^= s >> 7n; s ^= s << 17n & 0xffffffffffffffffn; return Number(s >> 11n) / 2 ** 53; };
}
const pick = (r, a) => a[Math.floor(r() * a.length)];
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const weighted = (r, table) => { let x = r() * table.reduce((s, [, w]) => s + w, 0); for (const [v, w] of table) if ((x -= w) < 0) return v; return table.at(-1)[0]; };
const date = (n) => new Date(Date.UTC(2026, 0, 1) + n * 86400000).toISOString().slice(0, 10);
const bare = (s) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Plain Levenshtein distance. */
export function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) { const next = [i]; for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); row = next; }
  return row[b.length];
}

const OCR = { 0: "OQD", 1: "IL", 2: "Z", 5: "S", 6: "G", 8: "B", 4: "A", 7: "T", O: "0", I: "1", S: "5", B: "8", Z: "2", G: "6" };
const NEIGHBOUR = { 0: "9", 1: "2", 2: "13", 3: "24", 4: "35", 5: "46", 6: "57", 7: "68", 8: "79", 9: "80" };
const NAMES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const digitsAt = (id) => [...id].flatMap((c, i) => (/\d/.test(c) ? [i] : []));
const replaceAt = (s, i, t, n = 1) => s.slice(0, i) + t + s.slice(i + n);
/** family -> corrupted reference. The last five are withheld: no training data has them. */
const CORRUPT = {
  ocr: (id, r) => { const at = [...id].flatMap((c, i) => (OCR[c] ? [i] : [])); let s = id; for (let k = 0, n = Math.min(at.length, int(r, 1, 3)); k < n; k++) { const i = at.splice(int(r, 0, at.length - 1), 1)[0]; s = replaceAt(s, i, pick(r, [...OCR[id[i]]])); } return s; },
  transposed: (id, r) => { const d = digitsAt(id).filter((i) => /\d/.test(id[i + 1] ?? "") && id[i] !== id[i + 1]); if (!d.length) return id + "?"; const i = pick(r, d); return id.slice(0, i) + id[i + 1] + id[i] + id.slice(i + 2); },
  ocr_transposed: (id, r) => CORRUPT.ocr(CORRUPT.transposed(id, r), r),
  dropped: (id, r) => { const i = pick(r, digitsAt(id)); return id.slice(0, i) + id.slice(i + 1); },
  doubled: (id, r) => { const i = pick(r, digitsAt(id)); return id.slice(0, i) + id[i] + id.slice(i); },
  cut_end: (id, r) => id.slice(0, id.length - int(r, 1, 2)),
  digits_only: (id) => id.replace(/\D/g, ""),
  spaced: (id, r) => { const s = bare(id); const k = int(r, 3, 4); return s.match(new RegExp(`.{1,${k}}`, "g")).join(" "); },
  prose: (id, r) => pick(r, [`PAYMENT ${bare(id)} THANK YOU`, `INV NO ${bare(id)} FROM ACCOUNTS`, `RE ${bare(id)}/AP RUN`]),
  // withheld
  neighbour_key: (id, r) => { const i = pick(r, digitsAt(id)); return replaceAt(id, i, pick(r, [...NEIGHBOUR[id[i]]])); },
  swapped_parts: (id) => { const p = id.split(/[-/]/); return p.length > 1 ? p.slice(1).concat(p[0]).join("-") : id.slice(3) + " " + id.slice(0, 3); },
  spoken_digits: (id, r) => { const d = digitsAt(id); const k = pick(r, d.slice(-3)); return `${id.slice(0, k)} ${NAMES[id[k]]} ${id.slice(k + 1)}`.trim(); },
  with_other_number: (id, r) => `PO ${int(r, 10000, 99999)} ${CORRUPT.transposed(id, r)} ACC ${int(r, 100, 999)}`,
  joined_date: (id, r) => `${bare(id)}${String(int(r, 1, 28)).padStart(2, "0")}${String(int(r, 1, 12)).padStart(2, "0")}26`,
};
export const WITHHELD = ["neighbour_key", "swapped_parts", "spoken_digits", "with_other_number", "joined_date"];
const FAMILIES = Object.keys(CORRUPT);

/** One simulated payment against one of the open invoices. */
function payment(r, id, ledger, open) {
  const kind = weighted(r, [["corrupted", 62], ["missing", 12], ["foreign_reference", 6], ["decoy_reference", 5], ["no_invoice", 10], ["overpaid", 5]]);
  const target = pick(r, open);
  const amountKind = kind === "corrupted" ? weighted(r, [["full", 72], ["bank_fee", 10], ["partial", 14], ["rounding", 4]]) : kind === "missing" || kind === "foreign_reference" ? weighted(r, [["full", 85], ["bank_fee", 10], ["partial", 5]]) : "full";
  let amount = target.amount;
  if (amountKind === "bank_fee") amount -= Math.min(int(r, 3, 60) * 50, Math.floor(amount / 4));
  if (amountKind === "partial") amount = Math.max(1, Math.round(amount * pick(r, [0.25, 0.3, 0.5, 0.6, 0.75])));
  if (amountKind === "rounding") amount = Math.max(1, amount - int(r, 1, 9));
  const p = { id, customerId: r() < 0.58 ? target.customerId : null, amount, currency: target.currency, paymentDate: null, reference: null };
  p.day = target.day + int(r, 2, 65);
  let family = "none", truth = target.id;
  if (kind === "corrupted") { family = pick(r, FAMILIES); p.reference = CORRUPT[family](target.id, r); if (bare(p.reference) === bare(target.id) && p.reference.toUpperCase() === target.id.toUpperCase()) p.reference += "?"; }
  if (kind === "foreign_reference") p.reference = pick(r, ["BACS TRANSFER", "SETTLEMENT", "AS AGREED", "MONTHLY RUN 7"]);
  if (kind === "decoy_reference") { const same = ledger.filter((q) => q.customerId === target.customerId && q !== target); p.reference = same.length ? `${bare(pick(r, same).id)} QUERY` : "ACCOUNT QUERY"; }
  if (kind === "no_invoice") { truth = null; amount = p.amount = target.amount + int(r, 1, 5000) * 7 + 3; p.reference = pick(r, [`REF ${int(r, 100000, 999999)}`, "DEPOSIT", CORRUPT.digits_only(target.id).split("").reverse().join("")]); }
  if (kind === "overpaid") { truth = null; p.amount = target.amount + int(r, 200, 20000); p.reference = `${bare(target.id)}`; }
  return { payment: p, kind, family, amountKind, truth };
}

/** Does the evidence point at the truth and at nothing else? */
function identifiable(c, open) {
  if (!c.truth) return null;
  const p = c.payment;
  const fits = open.filter((q) => q.currency === p.currency && q.amount >= p.amount && (!p.customerId || q.customerId === p.customerId));
  const same = fits.filter((q) => q.amount === p.amount);
  const target = fits.find((q) => q.id === c.truth);
  if (!target) return false;
  if (c.kind === "corrupted") {
    const ref = bare(p.reference);
    const gap = (q) => { const id = bare(q.id); if (ref.includes(id)) return 0; let best = distance(ref, id); for (let i = 0; i + id.length <= ref.length; i++) best = Math.min(best, distance(ref.slice(i, i + id.length), id)); return best; };
    const mine = gap(target);
    const rivals = fits.filter((q) => q !== target && gap(q) <= mine);
    return !rivals.length || (target.amount === p.amount && !rivals.some((q) => q.amount === p.amount));
  }
  if (c.kind === "decoy_reference") return false; // the text names another invoice; only a person can tell
  return target.amount === p.amount && same.length === 1;
}

const FORMATS = [
  (n) => `INV-2026-${String(n).padStart(5, "0")}`, (n) => `SI/${100000 + n * 3}`, (n) => `F${String(70000 + n)}-A`, (n) => `${4400000 + n * 7}`,
  (n) => `BL-${String(n * 11 + 20013)}`, (n) => `2026/${String(n).padStart(4, "0")}/GB`, (n) => `TX${String(n * 13 + 5021).padStart(6, "0")}`, (n) => `AR-${String.fromCharCode(65 + (n % 26))}${10000 + n}`,
];
function synthetic() {
  const cases = [], ledgers = [];
  for (let w = 0; w < 40; w++) {
    const r = xorshift(880_001 + w * 977);
    const format = FORMATS[w % FORMATS.length], start = int(r, 20, 700), currency = pick(r, ["CAD", "USD", "EUR"]);
    const customers = Array.from({ length: int(r, 18, 70) }, (_, i) => `C${w}-${1000 + i * int(r, 1, 3) + i}`);
    // A few customers have most of the invoices, and some bill the same amount every month.
    const regular = customers.map(() => (r() < 0.3 ? int(r, 40, 900) * 100 : 0));
    const invoices = Array.from({ length: 250 }, (_, i) => {
      const c = Math.floor(customers.length * r() ** 1.8), day = Math.floor(i / 2);
      return { id: format(start + i), customerId: customers[c], day, amount: regular[c] && r() < 0.8 ? regular[c] : int(r, 1500, 900000), currency };
    });
    const ledger = `s${w}`;
    ledgers.push({ ledger, invoices });
    for (let k = 0; k < 125; k++) cases.push({ ledger, ...payment(r, `${ledger}-p${k}`, invoices, invoices) });
  }
  return { ledgers, cases };
}
function retail() {
  const rows = readFileSync(new URL("./retail-invoices.csv", import.meta.url), "utf8").trim().split("\n").slice(1).map((l) => l.split(","));
  const origin = Date.UTC(2026, 0, 1);
  const invoices = rows.map(([id, customerId, d, cents]) => ({ id, customerId, day: Math.round((Date.parse(d) - origin) / 86400000), amount: Number(cents), currency: "GBP" }));
  const r = xorshift(424_243);
  return { ledgers: [{ ledger: "retail", invoices }], cases: Array.from({ length: 3000 }, (_, k) => ({ ledger: "retail", ...payment(r, `retail-p${k}`, invoices, invoices) })) };
}

const out = new URL(CONFIRM ? "../../.local/eval-v2-confirm/" : "../../.local/eval-v2/", import.meta.url), manifestPath = new URL(CONFIRM ? "./manifest-confirm.json" : "./manifest.json", import.meta.url);
const sha = (t) => createHash("sha256").update(t).digest("hex");
const files = {};
const counts = {};
for (const [name, set] of Object.entries({ synthetic: synthetic(), retail: retail() })) {
  const open = new Map(set.ledgers.map((l) => [l.ledger, l.invoices]));
  const cases = set.cases.map((c, i) => ({ id: `${name}-${i}`, ...c, withheld: WITHHELD.includes(c.family), identifiable: identifiable(c, open.get(c.ledger)) }));
  const clean = (o) => { const { day, ...rest } = o; return { ...rest, ...("paymentDate" in rest ? { paymentDate: date(day) } : { invoiceDate: date(day), dueDate: date(day + 30), paid: 0 }) }; };
  files[`${name}-ledgers.jsonl`] = set.ledgers.map((l) => JSON.stringify({ ledger: l.ledger, invoices: l.invoices.map(clean) })).join("\n") + "\n";
  files[`${name}-cases.jsonl`] = cases.map((c) => JSON.stringify({ ...c, payment: clean(c.payment) })).join("\n") + "\n";
  const valid = cases.filter((c) => c.truth);
  counts[name] = { ledgers: set.ledgers.length, invoices: set.ledgers.reduce((s, l) => s + l.invoices.length, 0), payments: cases.length, withInvoice: valid.length, identifiable: valid.filter((c) => c.identifiable).length, kinds: Object.fromEntries([...new Set(cases.map((c) => c.kind))].sort().map((k) => [k, cases.filter((c) => c.kind === k).length])), families: Object.fromEntries(FAMILIES.map((f) => [f, cases.filter((c) => c.family === f).length])) };
}
const hashes = Object.fromEntries(Object.entries(files).map(([n, t]) => [n, sha(t)]));
if (existsSync(manifestPath)) {
  const m = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (JSON.stringify(m.sha256) !== JSON.stringify(hashes)) throw new Error("The generated evaluation differs from the frozen one. Record an erratum instead of changing it.");
} else writeFileSync(manifestPath, JSON.stringify({ frozenAt: new Date().toISOString(), note: (CONFIRM ? "Second draw, frozen after run 1 on the first draw and before any change it prompted. " : "") + "Frozen before the v2 matcher was written. The retail payments are simulated on real invoices. Written by the same author as the matcher.", withheldFamilies: WITHHELD, source: { retail: "Daqing Chen, Online Retail II, UCI Machine Learning Repository, DOI 10.24432/C5CG6D, CC BY 4.0. Invoices with a customer and a positive total from 1 September 2011, grouped to one row per invoice; dates shifted to 2026." }, counts, sha256: hashes }, null, 2) + "\n");
if (!process.argv.includes("--check")) { mkdirSync(out, { recursive: true }); for (const [n, t] of Object.entries(files)) writeFileSync(new URL(n, out), t); }
console.log(JSON.stringify(counts, null, 1));
