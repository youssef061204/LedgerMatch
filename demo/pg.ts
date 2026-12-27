// Stands in for the `pg` driver: the same calls, answered by PostgreSQL compiled to WebAssembly (PGlite).
import { PGlite } from '@electric-sql/pglite';
import { persistent } from './storage';
import { migrate } from './migrate';

const parsers:Record<number,(value:string)=>unknown>={};
export const types={setTypeParser:(oid:number,parser:(value:string)=>unknown)=>{parsers[oid]=parser;},getTypeParser:(oid:number)=>parsers[oid]??((value:string)=>value),builtins:{}};

let opened:Promise<PGlite>|undefined;
export function open() {
  return opened??=(async()=>{
    const db=await PGlite.create(await persistent()?'idb://ledgermatch':'memory://');
    await migrate(db);
    return db;
  })().catch(error=>{opened=undefined;throw error;});
}

// There is one connection, so a transaction keeps everyone else waiting until it ends.
let tail:Promise<void>=Promise.resolve();
function lock():Promise<()=>void> {
  let release!:()=>void;
  const previous=tail;
  tail=new Promise<void>(resolve=>{release=resolve;});
  return previous.then(()=>release);
}

type Query=string|{text:string;rowMode?:'array'};
export class PoolClient {
  private held?:()=>void;
  async query(query:Query,values?:unknown[]) {
    const {text,rowMode}=typeof query==='string'?{text:query,rowMode:undefined}:query;
    const db=await open();
    if(text==='ROLLBACK'&&!this.held) return {rows:[],rowCount:0};
    if(text==='BEGIN') this.held=await lock();
    const single=this.held?undefined:await lock();
    let done=text==='ROLLBACK';
    try {
      const {rows,affectedRows}=await db.query<any>(text,values as any[],{rowMode,parsers});
      if(text==='COMMIT') done=true;
      return {rows,rowCount:rows.length||affectedRows||0};
    } finally {
      single?.();
      // A failed COMMIT keeps the lock, because the caller rolls back next.
      if(done){this.held?.();this.held=undefined;}
    }
  }
  release() {}
}
export class Pool extends PoolClient {
  async connect() {return new PoolClient();}
  async end() {}
}
const pg={Pool,types};
export default pg;
