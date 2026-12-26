import { compact } from '../ml/v2/text';

/** Splitting one payment over several invoices. Pure, bounded, integer cents only. */
export const MAX_INVOICES = 20;
export const MAX_LINES = 5;
export const SEARCH_BUDGET = 50_000;
export type OpenInvoice = { id: string; customerId: string; currency: string; invoiceDate: string; outstanding: number };
export type Line = { invoiceId: string; amount: number };
export type Split = { lines: Line[]; credit: number; kind: 'exact' | 'credit' | 'partial'; named: number; reasons: string[] };
export type SplitResult = { splits: Split[]; searched: number; complete: boolean; considered: number };
type SplitPayment = { amount: number; currency: string; customerId: string | null; reference: string | null; paymentDate: string };

/** An invoice counts as named only when its whole id appears; a longer number that merely contains it does not. */
export function namesInvoice(reference: string | null, id: string): boolean {
  if (!reference) return false;
  const words = reference.toUpperCase().split(/[\s,;:()[\]{}"'<>&+]+/).map(compact), wanted = compact(id);
  return wanted.length >= 3 && (words.includes(wanted) || (/[A-Z]/.test(wanted) && compact(reference).includes(wanted) && !new RegExp(`${wanted}\\d`).test(compact(reference))));
}

export function splitPayment(payment: SplitPayment, open: OpenInvoice[], options: { budget?: number; limit?: number } = {}): SplitResult {
  if (!Number.isSafeInteger(payment.amount) || payment.amount <= 0) throw new Error('Payment amount must be positive integer cents.');
  const budget = options.budget ?? SEARCH_BUDGET;
  const usable = open.filter(i => i.currency === payment.currency && i.outstanding > 0 && Number.isSafeInteger(i.outstanding) && (!payment.customerId || i.customerId === payment.customerId))
    .map(i => ({ ...i, named: namesInvoice(payment.reference, i.id) }));
  // Without a customer, only invoices the payer wrote down are considered, and they must share one customer.
  const pool = payment.customerId ? usable : usable.filter(i => i.named);
  const wait = (i: OpenInvoice) => { const d = (Date.parse(payment.paymentDate) - Date.parse(i.invoiceDate)) / 86_400_000; return d < 0 ? 10_000 - d : d; };
  const items = pool.sort((a, b) => Number(b.named) - Number(a.named) || wait(a) - wait(b) || (a.id < b.id ? -1 : 1)).slice(0, MAX_INVOICES)
    .sort((a, b) => b.outstanding - a.outstanding || (a.id < b.id ? -1 : 1));
  const oneCustomer = (chosen: OpenInvoice[]) => chosen.every(i => i.customerId === chosen[0].customerId);

  // Largest first, with the most the rest could still add, prunes nearly everything.
  const most: number[][] = items.map((_, i) => { const row = [0]; for (let k = 1; k <= MAX_LINES; k++) row.push(row[k - 1] + (items[i + k - 1]?.outstanding ?? 0)); return row; });
  const found: (typeof items)[] = [];
  let searched = 0;
  const walk = (from: number, left: number, chosen: typeof items): void => {
    if (left === 0) { if (oneCustomer(chosen)) found.push([...chosen]); return; }
    if (chosen.length === MAX_LINES) return;
    for (let i = from; i < items.length; i++) {
      if (++searched > budget) return;
      if (most[i][MAX_LINES - chosen.length] < left) return;
      if (items[i].outstanding > left) continue;
      chosen.push(items[i]); walk(i + 1, left - items[i].outstanding, chosen); chosen.pop();
    }
  };
  walk(0, payment.amount, []);

  const named = items.filter(i => i.named);
  const describe = (chosen: typeof items, credit: number, kind: Split['kind'], lines?: Line[]): Split => ({
    lines: lines ?? chosen.map(i => ({ invoiceId: i.id, amount: i.outstanding })), credit, kind, named: chosen.filter(i => i.named).length,
    reasons: [kind === 'exact' ? 'Adds up to the payment to the cent' : kind === 'credit' ? 'Settles every invoice named and leaves the rest as credit' : 'Pays the oldest invoices first',
      ...(chosen.some(i => i.named) ? [`${chosen.filter(i => i.named).length} of ${chosen.length} named in the reference`] : []), ...(payment.customerId ? ['Same customer'] : [])],
  });
  const splits = found.map(chosen => describe(chosen, 0, 'exact'));
  const namedTotal = named.reduce((s, i) => s + i.outstanding, 0);
  if (named.length && named.length <= MAX_LINES && oneCustomer(named) && namedTotal < payment.amount) splits.push(describe(named, payment.amount - namedTotal, 'credit'));
  if (!splits.length && payment.customerId && items.length) {
    const chosen: typeof items = [], lines: Line[] = []; let left = payment.amount;
    for (const i of [...items].sort((a, b) => Number(b.named) - Number(a.named) || (a.invoiceDate < b.invoiceDate ? -1 : a.invoiceDate > b.invoiceDate ? 1 : a.id < b.id ? -1 : 1))) {
      if (!left || lines.length === MAX_LINES) break;
      const amount = Math.min(left, i.outstanding); lines.push({ invoiceId: i.id, amount }); chosen.push(i); left -= amount;
    }
    if (!left) splits.push(describe(chosen, 0, 'partial', lines));
  }
  const age = (s: Split) => s.lines.reduce((t, l) => t + wait(items.find(i => i.id === l.invoiceId)!), 0) / s.lines.length;
  splits.sort((a, b) => b.named - a.named || Number(a.credit > 0) - Number(b.credit > 0) || a.lines.length - b.lines.length || age(a) - age(b) || (JSON.stringify(a.lines) < JSON.stringify(b.lines) ? -1 : 1));
  return { splits: splits.slice(0, options.limit ?? 3), searched, complete: searched <= budget, considered: items.length };
}

/** The same rules the database enforces, as readable messages. */
export function checkSplit(payment: { amount: number; currency: string; customerId: string | null }, lines: Line[], credit: number, balances: Map<string, OpenInvoice>): string | null {
  if (!lines.length || lines.length > MAX_INVOICES) return `Choose between 1 and ${MAX_INVOICES} invoices.`;
  if (new Set(lines.map(l => l.invoiceId)).size !== lines.length) return 'Each invoice can appear once.';
  if (!Number.isSafeInteger(credit) || credit < 0 || lines.some(l => !Number.isSafeInteger(l.amount) || l.amount <= 0)) return 'Amounts must be whole cents above zero.';
  const customers = new Set<string>();
  let total = 0;
  for (const l of lines) {
    const i = balances.get(l.invoiceId);
    if (!i) return `Invoice ${l.invoiceId} was not found in your workspace.`;
    if (i.currency !== payment.currency || (payment.customerId && i.customerId !== payment.customerId)) return `${l.invoiceId} belongs to another customer or currency.`;
    if (l.amount > i.outstanding) return `${l.invoiceId} has less outstanding than that. Refresh to see its balance.`;
    customers.add(i.customerId); total += l.amount;
    if (credit > 0 && l.amount !== i.outstanding) return 'Settle every chosen invoice in full before leaving credit.';
  }
  if (customers.size > 1) return 'All invoices in one payment must belong to the same customer.';
  return total + credit === payment.amount ? null : 'The invoice amounts and credit must add up to the payment exactly.';
}
