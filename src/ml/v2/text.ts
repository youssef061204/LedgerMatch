/** Reference comparison that knows how references get damaged: misread characters, swapped neighbours, lost ends. */
export const compact = (s: string) => s.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Characters scanners and people confuse share one symbol. */
const LOOKALIKE: Record<string, string> = { O: '0', Q: '0', D: '0', I: '1', L: '1', Z: '2', S: '5', G: '6', T: '7', B: '8', A: '4' };
export const lookalike = (s: string) => { let out = ''; for (const c of s) out += LOOKALIKE[c] ?? c; return out; };

/**
 * Edit distance with neighbour swaps (optimal string alignment). Replacing a
 * character with its lookalike costs a quarter of an ordinary mistake.
 */
export function damage(a: string, b: string): number {
  if (a === b) return 0;
  const n = b.length;
  let before: number[] = [], previous = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= n; j++) {
      const x = a[i - 1], y = b[j - 1];
      const swap = x === y ? 0 : (LOOKALIKE[x] ?? x) === (LOOKALIKE[y] ?? y) ? 0.25 : 1;
      let cost = Math.min(previous[j - 1] + swap, previous[j] + 1, row[j - 1] + 1);
      if (i > 1 && j > 1 && x === b[j - 2] && a[i - 2] === y) cost = Math.min(cost, before[j - 2] + 1);
      row[j] = cost;
    }
    before = previous; previous = row;
  }
  return previous[n];
}

/** Lowest damage between an invoice id and any stretch of a longer reference. */
export function bestStretch(reference: string, id: string): number {
  if (!reference || !id) return id.length;
  // Same dynamic programme, but the match may start and end anywhere in the reference.
  const n = reference.length;
  let before: number[] = [], previous = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= id.length; i++) {
    const row = [i];
    for (let j = 1; j <= n; j++) {
      const x = id[i - 1], y = reference[j - 1];
      const swap = x === y ? 0 : (LOOKALIKE[x] ?? x) === (LOOKALIKE[y] ?? y) ? 0.25 : 1;
      let cost = Math.min(previous[j - 1] + swap, previous[j] + 1, row[j - 1] + 1);
      if (i > 1 && j > 1 && x === reference[j - 2] && id[i - 2] === y) cost = Math.min(cost, before[j - 2] + 1);
      row[j] = cost;
    }
    before = previous; previous = row;
  }
  return Math.min(...previous);
}

export const grams = (s: string, n = 3): string[] => {
  const out = new Set<string>();
  const padded = `^${s}$`;
  for (let i = 0; i + n <= padded.length; i++) out.add(padded.slice(i, i + n));
  return [...out];
};
export const similarity = (cost: number, length: number) => (length ? Math.max(0, 1 - cost / length) : 0);
