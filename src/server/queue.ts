import { PgBoss } from 'pg-boss';
import { logError } from './hosting';
export const QUEUE='reconcile';
const state=globalThis as unknown as {ledgerBoss?:Promise<PgBoss>};
export function getBoss() {
  if(!state.ledgerBoss) state.ledgerBoss=(async()=>{
    const boss=new PgBoss({connectionString:process.env.DATABASE_URL,supervise:true});
    boss.on('error',error=>logError('queue_error',error));
    await boss.start();await boss.createQueue(QUEUE,{retryLimit:3,retryDelay:3,retryBackoff:true,expireInSeconds:3600,heartbeatSeconds:30});return boss;
  })().catch(error=>{state.ledgerBoss=undefined;throw error;});
  return state.ledgerBoss;
}
