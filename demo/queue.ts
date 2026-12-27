// Stands in for the pg-boss queue and the worker process: jobs run in this tab, with the worker's retry rules.
import { randomUUID } from './crypto';
import { pool } from '../src/server/db';
import { logError } from '../src/server/hosting';
import { markRunFailed, processRun } from '../src/server/service';

export const QUEUE='reconcile';
const RETRIES=3,DELAY=3000;
async function work(runId:string,attempt=0):Promise<void> {
  try {await processRun(runId);}
  catch(error) {
    logError('job_failed',error,{runId,attempt:attempt+1});
    if(attempt>=RETRIES) return void await markRunFailed(runId,error instanceof Error?error.message:'Worker failed.');
    setTimeout(()=>void work(runId,attempt+1),DELAY);
  }
}
export async function getBoss() {
  return {async send(_queue:string,data:{runId:string}) {
    // The job's first query waits for the transaction that queued it to end.
    setTimeout(()=>void work(data.runId),0);
    return randomUUID();
  }};
}
/** Picks up a run that was cut off when the tab closed. */
export async function resume() {
  for(const {id} of (await pool.query("SELECT id FROM runs WHERE status IN ('queued','running')")).rows) void work(id);
}
