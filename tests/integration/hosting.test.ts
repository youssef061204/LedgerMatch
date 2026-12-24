import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { pool } from '../../src/server/db';
import { cleanUp, heartbeat, limitRequests, stopHeartbeat, workerHealth } from '../../src/server/hosting';
import { allocate, createWorkspace, getState, importRecords } from '../../src/server/service';

type Context=Awaited<ReturnType<typeof createWorkspace>>;
async function decided() {
  const ctx=await createWorkspace();
  await importRecords(ctx,{type:'invoice',filename:'i.csv',text:'invoice_id,customer_id,invoice_date,due_date,amount,currency\nINV-A,C,2026-09-01,2026-10-01,60.00,CAD\n'});
  await importRecords(ctx,{type:'payment',filename:'p.csv',text:'payment_id,customer_id,payment_date,amount,currency,reference\nPAY-A,C,2026-09-10,60.00,CAD,\n'});
  await allocate(ctx,'PAY-A','INV-A','Checked by hand.');
  return ctx;
}
const expire=(ctx:Context,hours:number)=>pool.query('UPDATE sessions SET expires_at=now()-make_interval(hours=>$2) WHERE workspace_id=$1',[ctx.workspaceId,hours]);
const exists=async(ctx:Context)=>(await pool.query('SELECT 1 FROM workspaces WHERE id=$1',[ctx.workspaceId])).rowCount===1;
afterEach(()=>vi.unstubAllEnvs());
afterAll(async()=>{await pool.end();});

test('nothing is deleted unless retention is configured',async()=>{
  vi.stubEnv('DEMO_RETENTION_HOURS','');
  const ctx=await decided();await expire(ctx,1000);
  expect(await cleanUp()).toBe(0);expect(await exists(ctx)).toBe(true);
});
test('expired demos are removed whole while live and recent ones stay',async()=>{
  vi.stubEnv('DEMO_RETENTION_HOURS','24');
  const [old,recent,live]=[await decided(),await decided(),await decided()];
  await expire(old,25);await expire(recent,1);
  await cleanUp();
  expect([await exists(old),await exists(recent),await exists(live)]).toEqual([false,true,true]);
  expect((await pool.query('SELECT 1 FROM principals WHERE id=$1',[old.principalId])).rowCount).toBe(0);
  for(const table of ['audit_events','allocations','decisions','payments','invoices','imports','runs','sessions','memberships'])
    expect((await pool.query(`SELECT 1 FROM ${table} WHERE workspace_id=$1`,[old.workspaceId])).rowCount,table).toBe(0);
  expect((await getState(live)).totals.allocatedTotal).toBe(6000);
});
test('evidence stays immutable, even when asking to purge a live workspace',async()=>{
  const ctx=await decided();
  expect((await pool.query('SELECT purge_workspace($1) AS removed',[ctx.workspaceId])).rows[0].removed).toBe(false);
  await expect(pool.query('DELETE FROM audit_events WHERE workspace_id=$1',[ctx.workspaceId])).rejects.toThrow('Historical evidence');
  await expire(ctx,1000);
  await expect(pool.query('DELETE FROM decisions WHERE workspace_id=$1',[ctx.workspaceId])).rejects.toThrow('Historical evidence');
  const client=await pool.connect();
  try{
    await client.query('BEGIN');await client.query("SELECT set_config('ledgermatch.purging',$1,true)",[ctx.workspaceId]);
    await expect(client.query("UPDATE audit_events SET action='x' WHERE workspace_id=$1",[ctx.workspaceId])).rejects.toThrow('Historical evidence');
  }finally{await client.query('ROLLBACK');client.release();}
});
test('each visitor has their own limit and no address is stored',async()=>{
  vi.stubEnv('CLIENT_IP_HEADER','x-real-ip');
  const address=`test-${Math.random()}`;const visitor=(ip:string)=>new Headers({'x-real-ip':ip});
  for(let i=0;i<30;i++) await limitRequests(visitor(address),'demo');
  await expect(limitRequests(visitor(address),'demo')).rejects.toMatchObject({status:429});
  await limitRequests(visitor(address+'b'),'demo');
  expect((await pool.query('SELECT 1 FROM request_counts WHERE client LIKE $1',['test-%'])).rowCount).toBe(0);
});
test('worker health fails without a recent heartbeat',async()=>{
  await pool.query('DELETE FROM worker_heartbeats');
  expect((await workerHealth()).status).toBe('failing');
  await pool.query("UPDATE runs SET status='failed' WHERE status='queued' AND created_at<now()-interval '2 minutes'");
  await heartbeat();expect((await workerHealth()).status).toBe('ok');
  await pool.query("UPDATE worker_heartbeats SET seen_at=now()-interval '2 minutes'");
  expect((await workerHealth()).status).toBe('failing');await stopHeartbeat();
});
