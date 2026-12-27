// Two tabs must not open one database file, so the first tab keeps it and any other tab works in memory.
let mode:Promise<boolean>|undefined;
export function persistent() {
  return mode??=(async()=>{
    if(!navigator.locks||!window.indexedDB) return false;
    // A page that was just reloaded can hold the lock for a moment longer.
    for(let attempt=0;attempt<10;attempt++) {
      const held=await new Promise<boolean>(resolve=>void navigator.locks.request('ledgermatch-database',{ifAvailable:true},lock=>{
        resolve(!!lock);return lock?new Promise(()=>{}):undefined;
      }));
      if(held) return true;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    return false;
  })();
}

const KEY='ledger_session';
let memory:string|undefined;
/** Replaces the signed session cookie. The visitor already owns the whole database, so there is nothing to sign. */
export async function getIronSession() {
  const saved=await persistent();
  const session={id:(saved?localStorage.getItem(KEY):memory)??undefined as string|undefined,async save(){if(saved) localStorage.setItem(KEY,session.id??'');else memory=session.id;}};
  return session;
}
export async function cookies() {return {};}
