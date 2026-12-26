import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, test } from 'vitest';
import { pool, transaction } from '../../src/server/db';
import { allocate, createWorkspace, exportRecords, getPayment, getState, importRecords, processRun, reverse, type Context } from '../../src/server/service';
import { RULE_VERSION } from '../../src/domain/matching';

afterAll(async () => { await pool.end(); });
async function ledger(invoices: [string, string, string][], payments: [string, string, string, string][]) {
  const ctx = await createWorkspace();
  await importRecords(ctx, { type: 'invoice', filename: 'i.csv', text: 'invoice_id,customer_id,invoice_date,due_date,amount,currency\n' + invoices.map(([id, c, a]) => `${id},${c},2026-09-01,2026-10-01,${a},CAD`).join('\n') + '\n' });
  await importRecords(ctx, { type: 'payment', filename: 'p.csv', text: 'payment_id,customer_id,payment_date,amount,currency,reference\n' + payments.map(([id, c, a, r]) => `${id},${c},2026-09-20,${a},CAD,${r}`).join('\n') + '\n' });
  return ctx;
}
const example = () => ledger([['INV-A', 'C1', '7200.00'], ['INV-B', 'C1', '3750.00'], ['INV-C', 'C1', '1500.00'], ['INV-D', 'C2', '1500.00']], [['P1', 'C1', '12450.00', 'September invoices'], ['P2', 'C1', '1500.00', ''], ['P3', 'C1', '1600.00', 'INV-C']]);
const three = [{ invoiceId: 'INV-A', amount: 720000 }, { invoiceId: 'INV-B', amount: 375000 }, { invoiceId: 'INV-C', amount: 150000 }];
const outstanding = async (ctx: Context) => Object.fromEntries((await pool.query('SELECT id,outstanding FROM invoice_balances WHERE workspace_id=$1', [ctx.workspaceId])).rows.map(r => [r.id, r.outstanding]));
async function conserved(ctx: Context) {
  const bad = await pool.query(`SELECT g.id FROM allocation_groups g LEFT JOIN allocations a ON a.group_id=g.id WHERE g.workspace_id=$1 GROUP BY g.id HAVING coalesce(sum(a.amount),0)+g.credit<>g.payment_amount OR bool_or((a.reversed_at IS NULL)<>(g.reversed_at IS NULL)) UNION ALL SELECT import_id FROM invoice_balances WHERE workspace_id=$1 AND (outstanding<0 OR paid<0)`, [ctx.workspaceId]);
  expect(bad.rows).toEqual([]);
  const { totals } = await getState(ctx);
  expect(totals.paymentTotal).toBe(totals.allocatedTotal + totals.unallocatedTotal);
}

describe('allocation groups', () => {
  test('one payment settles three invoices, then a reversal restores all of them', async () => {
    const ctx = await example();
    const before = await getPayment(ctx, 'P1');
    expect(before.splits[0]).toMatchObject({ lines: three, credit: 0, kind: 'exact' });
    await allocate(ctx, 'P1', three, 'Confirmed with the customer');
    expect(await outstanding(ctx)).toMatchObject({ 'INV-A': 0, 'INV-B': 0, 'INV-C': 0, 'INV-D': 150000 });
    const after = (await getPayment(ctx, 'P1')).payment;
    expect(after.allocation).toMatchObject({ amount: 1245000, credit: 0, lines: three });
    await expect(allocate(ctx, 'P2', 'INV-C', 'Conflicts with the group')).rejects.toMatchObject({ status: 409 });
    await reverse(ctx, 'P1', 'Customer meant something else');
    expect(await outstanding(ctx)).toMatchObject({ 'INV-A': 720000, 'INV-B': 375000, 'INV-C': 150000 });
    await allocate(ctx, 'P2', 'INV-C', 'Now free');
    await conserved(ctx);
    expect(await exportRecords(ctx, 'payments')).toContain('INV-C');
  });
  test('an overpayment leaves credit that a reversal removes', async () => {
    const ctx = await example();
    expect((await getPayment(ctx, 'P3')).splits[0]).toMatchObject({ credit: 10000, kind: 'credit' });
    await allocate(ctx, 'P3', [{ invoiceId: 'INV-C', amount: 150000 }], 'Keep the rest on account', 10000);
    expect((await getState(ctx)).totals).toMatchObject({ creditTotal: 10000 });
    await conserved(ctx);
    await reverse(ctx, 'P3', 'Refunded instead');
    expect((await getState(ctx)).totals).toMatchObject({ creditTotal: 0, allocatedTotal: 0 });
  });
  test('refuses wrong totals, other customers, repeats and other workspaces', async () => {
    const ctx = await example(), other = await example();
    const attempt = (lines: typeof three, credit = 0) => allocate(ctx, 'P1', lines, 'Should be refused', credit);
    await expect(attempt(three.slice(0, 2))).rejects.toThrow(/add up/);
    await expect(attempt([three[0], three[0]])).rejects.toThrow(/once/);
    await expect(attempt([...three.slice(0, 2), { invoiceId: 'INV-D', amount: 150000 }])).rejects.toThrow(/another customer/);
    await expect(attempt(three, -1)).rejects.toThrow(/whole cents/);
    await expect(allocate({ ...other, principalId: ctx.principalId }, 'P1', three, 'Wrong workspace')).rejects.toMatchObject({ status: 403 });
    expect((await getState(ctx)).totals.allocatedTotal).toBe(0);
  });
  test('the database itself refuses unbalanced, late and partial changes', async () => {
    const ctx = await example();
    const line = (group: string, invoice: string, amount: number) => ['INSERT INTO allocations(id,group_id,workspace_id,payment_id,invoice_id,amount,source,explanation,evidence) VALUES($1,$2,$3,$4,$5,$6,\'manual\',\'direct\',\'{}\')', [randomUUID(), group, ctx.workspaceId, 'P1', invoice, amount]] as const;
    const group = (id: string, allocated: number, credit: number, n: number) => ['INSERT INTO allocation_groups(id,workspace_id,payment_id,payment_amount,allocated,credit,line_count,source,explanation) VALUES($1,$2,\'P1\',1245000,$3,$4,$5,\'manual\',\'direct\')', [id, ctx.workspaceId, allocated, credit, n]] as const;
    const run = (statements: (readonly [string, readonly unknown[]])[]) => transaction(async c => { for (const [sql, values] of statements) await c.query(sql, [...values]); });
    const g = randomUUID();
    await expect(run([line(g, 'INV-A', 720000)])).rejects.toThrow(/allocations_group_fk/);
    await expect(run([line(g, 'INV-A', 720000), group(g, 1245000, 0, 1)])).rejects.toThrow(/every cent/);
    await expect(run([line(g, 'INV-A', 720000), group(g, 720000, 0, 1)])).rejects.toThrow(/group_conserves_cents/);
    await expect(run([line(g, 'INV-D', 150000)])).rejects.toThrow(/customer/);
    await run([line(g, 'INV-A', 720000), line(g, 'INV-B', 375000), line(g, 'INV-C', 150000), group(g, 1245000, 0, 3)]);
    await expect(run([line(g, 'INV-D', 1)])).rejects.toThrow(/already complete/);
    await expect(pool.query("UPDATE allocations SET reversed_at=now(),reversal_note='one line' WHERE group_id=$1 AND invoice_id='INV-A'", [g])).rejects.toThrow(/whole allocation/);
    await expect(pool.query('UPDATE allocation_groups SET credit=1 WHERE id=$1', [g])).rejects.toThrow(/immutable/);
    await expect(pool.query('DELETE FROM allocation_groups WHERE id=$1', [g])).rejects.toThrow(/cannot be changed/);
    await conserved(ctx);
  });
  test('eight reviewers at once: one wins each payment and nothing is paid twice', async () => {
    const ctx = await example();
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => i % 2 ? allocate(ctx, 'P1', three, 'Reviewer on the group') : allocate(ctx, 'P2', 'INV-C', 'Reviewer on one invoice')));
    expect(results.filter(r => r.status === 'fulfilled').length).toBe(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason.status).toBe(409);
    await conserved(ctx);
  });
  test('200 random allocations and reversals, several at a time, conserve every cent', async () => {
    const ctx = await ledger(Array.from({ length: 12 }, (_, i) => [`I-${i}`, 'C1', `${10 + i * 7}.00`]), Array.from({ length: 10 }, (_, i) => [`P-${i}`, 'C1', `${24 + i * 14}.00`, '']));
    let seed = 11; const r = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let done = 0;
    for (let round = 0; round < 50; round++) {
      await Promise.all(Array.from({ length: 4 }, async () => {
        const id = `P-${Math.floor(r() * 10)}`;
        try {
          const d = await getPayment(ctx, id);
          if (d.payment.allocation) await reverse(ctx, id, 'Random reversal');
          else if (d.splits.length) { const s = d.splits[Math.floor(r() * d.splits.length)]; await allocate(ctx, id, s.lines, 'Random split', s.credit); }
          else return;
          done++;
        } catch (e) { if (![404, 409].includes((e as { status?: number }).status ?? 0)) throw e; }
      }));
    }
    expect(done).toBeGreaterThan(60);
    await conserved(ctx);
  }, 60_000);
  test('an interrupted worker resumes around a group made by hand', async () => {
    const ctx = await ledger([['INV-1', 'C1', '10.00'], ['INV-2', 'C1', '20.00'], ['INV-3', 'C2', '50.00'], ['INV-4', 'C3', '60.00']], [['P1', 'C1', '30.00', ''], ['P2', 'C2', '50.00', 'INV-3'], ['P3', 'C3', '60.00', 'INV-4']]);
    await allocate(ctx, 'P1', [{ invoiceId: 'INV-2', amount: 2000 }, { invoiceId: 'INV-1', amount: 1000 }], 'Both invoices');
    const id = randomUUID();
    await pool.query("INSERT INTO runs(id,workspace_id,principal_id,status,rule_version) VALUES($1,$2,$3,'queued',$4)", [id, ctx.workspaceId, ctx.principalId, RULE_VERSION]);
    await expect(processRun(id, { failAfter: 1 })).rejects.toThrow(/Injected/);
    await conserved(ctx);
    await processRun(id); await processRun(id);
    expect((await getState(ctx)).totals).toMatchObject({ allocatedTotal: 14000, unallocatedTotal: 0 });
    await conserved(ctx);
  });
});
