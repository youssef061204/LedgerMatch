/**
 * Training ledgers for the v2 matcher. Independent of evaluation/v2: other id
 * formats, other corruption code, other random numbers. Whole ledgers, never
 * single payments, are divided between training and validation.
 */
import type { Invoice, Payment } from '../../domain/matching';
import { seededRandom } from '../dataset';

export const GENERATOR_VERSION = '2.0.0';
export type Role = 'train' | 'selection' | 'calibration' | 'threshold';
export type TrainingCase = { payment: Payment; truth: string | null; kind: string };
export type Ledger = { id: string; role: Role; invoices: Invoice[]; cases: TrainingCase[] };
const LOOKS: Record<string, string> = { 0: 'OD', 1: 'IL', 2: 'Z', 5: 'S', 6: 'G', 8: 'B', O: '0', I: '1', S: '5', B: '8', Z: '2', G: '6', L: '1', D: '0' };
const iso = (day: number) => new Date(Date.UTC(2024, 5, 1) + day * 86_400_000).toISOString().slice(0, 10);

export function makeLedger(index: number, options: { payments?: number; without?: string[] } = {}): Ledger {
  const random = seededRandom(0x51ed ^ Math.imul(index + 1, 2654435761));
  const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const role: Role = index % 20 < 13 ? 'train' : index % 20 < 15 ? 'selection' : index % 20 < 18 ? 'calibration' : 'threshold';
  const letters = () => String.fromCharCode(65 + int(0, 25)) + String.fromCharCode(65 + int(0, 25));
  const prefix = letters(), step = int(1, 9), first = int(100, 90_000), width = int(5, 8), style = int(0, 6), site = `${pick(['store', 'branch', 'unit'])}-${int(1, 99)}`;
  const format = (n: number) => {
    const serial = String(first + n * step).padStart(width, '0');
    return [`${prefix}-${serial}`, serial, `${prefix}${serial}`, `INV${serial}/${24 + (n % 2)}`, `${prefix}-${serial}-${String.fromCharCode(65 + (n * 7) % 26)}`, `${serial.slice(0, 3)}-${serial.slice(3)}-${prefix}`, `${prefix}-${serial}-${site}-${n % 10}`][style];
  };
  const size = pick([60, 120, 300, 600, 1500, 6000]), accounts = Math.max(4, Math.floor(size / int(3, 14)));
  const currency = pick(['CAD', 'USD', 'GBP']);
  // Real invoice amounts bunch together, so an unrelated payment often equals some open balance by chance.
  const middle = int(6_000, 60_000), spread = 0.5 + random() * 0.8, bunched = random() < 0.7, whole = pick([1, 1, 5, 10, 100]);
  const price = () => { if (!bunched) return int(900, 1_200_000); const z = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()); return Math.min(5_000_000, Math.max(300, Math.round((middle * Math.exp(spread * z)) / whole) * whole)); };
  const flat = Array.from({ length: accounts }, () => (random() < 0.35 ? int(30, 1200) * 100 : 0));
  const invoices: Invoice[] = Array.from({ length: size }, (_, n) => {
    const account = Math.floor(accounts * random() ** 1.6), day = Math.floor((n * 200) / size);
    return { id: format(n), customerId: `L${index}-A${account}`, invoiceDate: iso(day), dueDate: iso(day + pick([14, 30, 45])), amount: flat[account] && random() < 0.75 ? flat[account] : price(), currency, paid: 0 };
  });

  const at = (s: string, test: RegExp) => [...s].flatMap((c, i) => (test.test(c) ? [i] : []));
  const damageWith: Record<string, (id: string) => string> = {
    ocr: id => { const spots = at(id, /[0125680OISBZGLD]/); let s = id; for (let k = int(1, 3); k > 0 && spots.length; k--) { const [i] = spots.splice(int(0, spots.length - 1), 1); s = s.slice(0, i) + pick([...LOOKS[id[i]]]) + s.slice(i + 1); } return s; },
    transposed: id => { const spots = at(id, /\d/).filter(i => i + 1 < id.length && /\d/.test(id[i + 1]) && id[i] !== id[i + 1]); if (!spots.length) return `${id}?`; const i = pick(spots); return id.slice(0, i) + id[i + 1] + id[i] + id.slice(i + 2); },
    lost: id => { const i = pick(at(id, /[A-Z0-9]/)); return id.slice(0, i) + id.slice(i + 1); },
    repeated: id => { const i = pick(at(id, /[A-Z0-9]/)); return id.slice(0, i) + id[i] + id.slice(i); },
    masked: id => { const i = pick(at(id, /\d/)); return `${id.slice(0, i)}X${id.slice(i + 1)}`; },
    head_cut: id => id.slice(int(1, 3)),
    tail_cut: id => id.slice(0, -int(1, 3)),
    numbers: id => id.replace(/\D/g, ''),
    spaced: id => id.split('').join(random() < 0.5 ? ' ' : '.'),
    sentence: id => pick([`Remittance ${id.replace(/\W/g, '')}`, `${id.replace(/\W/g, '')} april stmt`, `to settle ${id.replace(/\W/g, ' ')}`]),
  };
  damageWith.two = id => damageWith[pick(['ocr', 'transposed', 'lost'].filter(k => !options.without?.includes(k)))](damageWith[pick(['sentence', 'tail_cut', 'lost'])](id));
  const kinds = Object.keys(damageWith).filter(k => !options.without?.includes(k));

  // Half are paid close to the due date, most within weeks, some a year late, a few before they are issued.
  const wait = (terms: number) => { const q = random(); return q < 0.5 ? Math.max(0, terms + int(-9, 12)) : q < 0.84 ? int(0, 75) : q < 0.96 ? int(76, 600) : -int(1, 20); };
  const cases = Array.from({ length: options.payments ?? (role === 'threshold' ? 300 : role === 'calibration' ? 200 : 100) }, (_, n): TrainingCase => {
    const target = pick(invoices), roll = random();
    const payment: Payment = { id: `L${index}-P${n}`, customerId: random() < 0.55 ? target.customerId : null, paymentDate: iso(Math.round((Date.parse(target.invoiceDate) - Date.UTC(2024, 5, 1)) / 86_400_000) + wait((Date.parse(target.dueDate) - Date.parse(target.invoiceDate)) / 86_400_000)), amount: target.amount, currency, reference: null };
    const shorten = () => { const q = random(); if (q < 0.1) payment.amount -= Math.min(Math.floor(target.amount / 3), int(1, 3500)); else if (q < 0.24) payment.amount = Math.max(1, Math.round(target.amount * (0.15 + random() * 0.75))); };
    if (roll < 0.62) { const kind = pick(kinds); payment.reference = damageWith[kind](target.id); if (payment.reference === target.id) payment.reference += ' ?'; shorten(); return { payment, truth: target.id, kind }; }
    if (roll < 0.8) { payment.reference = random() < 0.6 ? null : pick(['WIRE', 'INVOICE PAYMENT', 'THANKS', 'Q3 RUN 12']); if (random() < 0.15) shorten(); return { payment, truth: target.id, kind: payment.reference ? 'vague' : 'blank' }; }
    if (roll < 0.87) { const other = pick(invoices.filter(i => i.customerId === target.customerId)); payment.reference = `see ${other.id.replace(/\W/g, '')}`; return { payment, truth: target.id, kind: 'names_another' }; }
    if (roll < 0.96) { payment.amount = price(); payment.reference = pick([null, `NR ${int(10_000, 9_999_999)}`, 'DEPOSIT']); return { payment, truth: null, kind: 'no_invoice' }; }
    payment.amount += int(100, 40_000); payment.reference = target.id.replace(/\W/g, ' '); return { payment, truth: null, kind: 'too_much' };
  });
  return { id: `L${index}`, role, invoices, cases };
}
