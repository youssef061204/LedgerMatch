import { createHmac, randomUUID } from 'node:crypto';
import { pool } from './db';
import { AppError } from './service';

const setting=(name:string)=>{const value=Number(process.env[name]);return Number.isFinite(value)&&value>0?value:undefined;};
export function log(event:string,fields:Record<string,unknown>={}) {
  console.log(JSON.stringify({time:new Date().toISOString(),level:'info',event,...fields}));
}
export function logError(event:string,error:unknown,fields:Record<string,unknown>={}) {
  const cause=error instanceof Error?{message:error.message,stack:error.stack}:{message:String(error)};
  console.error(JSON.stringify({time:new Date().toISOString(),level:'error',event,...cause,...fields}));
}

// Requests allowed per visitor in each window.
const LIMITS={demo:{max:30,seconds:3600},write:{max:60,seconds:60},read:{max:300,seconds:60}};
export async function limitRequests(headers:Headers,bucket:keyof typeof LIMITS) {
  // Only a header the hosting proxy always overwrites can be trusted, so its name must be configured.
  const header=process.env.CLIENT_IP_HEADER;if(!header) return;
  const address=headers.get(header)?.split(',')[0].trim()||'unknown';
  // Store a keyed hash, not the visitor's address.
  const client=createHmac('sha256',process.env.SESSION_PASSWORD??'').update(address).digest('base64url').slice(0,22);
  const {max,seconds}=LIMITS[bucket];
  const {rows}=await pool.query("INSERT INTO request_counts VALUES($1,$2,to_timestamp(floor(extract(epoch FROM now())/$3)*$3),1) ON CONFLICT(bucket,client,window_start) DO UPDATE SET count=request_counts.count+1 RETURNING count,ceil(extract(epoch FROM window_start)+$3-extract(epoch FROM now()))::int AS wait",[bucket,client,seconds]);
  if(rows[0].count>max) throw new AppError('Too many requests. Please wait and try again.',429,undefined,Math.max(1,rows[0].wait));
}

export function maxCsvBytes() {return (setting('MAX_CSV_MB')??20)*1024*1024;}

const workerId=randomUUID();
export async function heartbeat() {
  await pool.query('INSERT INTO worker_heartbeats(id) VALUES($1) ON CONFLICT(id) DO UPDATE SET seen_at=now()',[workerId]);
}
export async function stopHeartbeat() {await pool.query('DELETE FROM worker_heartbeats WHERE id=$1',[workerId]);}
export async function workerHealth() {
  const {rows}=await pool.query("SELECT extract(epoch FROM now()-max(seen_at))::int AS age,(SELECT count(*)::int FROM runs WHERE status='queued' AND created_at<now()-interval '2 minutes') AS stuck FROM worker_heartbeats");
  const {age,stuck}=rows[0];
  return {status:age!==null&&age<=60&&stuck===0?'ok':'failing',secondsSinceHeartbeat:age,runsWaitingOver2Minutes:stuck};
}

/** Removes expired demos. Does nothing unless DEMO_RETENTION_HOURS is set, so a local ledger is never deleted. */
export async function cleanUp() {
  await pool.query("DELETE FROM request_counts WHERE window_start<now()-interval '2 hours'");
  await pool.query("DELETE FROM worker_heartbeats WHERE seen_at<now()-interval '1 day'");
  const hours=setting('DEMO_RETENTION_HOURS');if(!hours) return 0;
  const {rows}=await pool.query("SELECT w.id FROM workspaces w WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.workspace_id=w.id AND s.expires_at>now()-make_interval(secs=>$1*3600)) LIMIT 200",[hours]);
  let removed=0;
  for(const {id} of rows) if((await pool.query('SELECT purge_workspace($1) AS removed',[id])).rows[0].removed) removed++;
  if(removed) log('demos_removed',{removed});
  return removed;
}
