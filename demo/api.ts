// Sends the app's /api requests to the real route handler, which runs in this tab instead of on a server.
import { GET, POST } from '../src/app/api/[...path]/route';
import { cleanUp, logError } from '../src/server/hosting';
import { open } from './pg';
import { resume } from './queue';

let ready:Promise<unknown>|undefined;
export function start() {
  return ready??=open().then(async()=>{await cleanUp();await resume();}).catch(error=>{ready=undefined;logError('database_error',error);});
}
async function call(url:URL,init:RequestInit={}) {
  const method=init.method??'GET',headers=new Headers(init.headers);
  headers.set('origin',location.origin);
  const request={method,headers,nextUrl:url,body:init.body==null?null:new Response(init.body).body};
  const path=url.pathname.slice('/api/'.length).split('/').map(decodeURIComponent);
  return (method==='POST'?POST:GET)(request as never,{params:Promise.resolve({path})});
}
export function install() {
  const network=window.fetch.bind(window);
  window.fetch=(input,init)=>{
    const url=new URL(input instanceof Request?input.url:String(input),location.href);
    return url.origin===location.origin&&url.pathname.startsWith('/api/')?call(url,init):network(input,init);
  };
  // Export and template links are ordinary links, so their files are made here too.
  document.addEventListener('click',event=>{
    const link=(event.target as Element).closest?.('a');
    if(!link||link.origin!==location.origin||!link.pathname.startsWith('/api/')) return;
    event.preventDefault();
    void call(new URL(link.href)).then(async response=>{
      if(!response.ok) throw new Error(`Download failed (${response.status}).`);
      const file=document.createElement('a');
      file.href=URL.createObjectURL(await response.blob());
      file.download=/filename="([^"]+)"/.exec(response.headers.get('content-disposition')??'')?.[1]??'ledgermatch.csv';
      file.click();setTimeout(()=>URL.revokeObjectURL(file.href),10000);
    }).catch(error=>logError('download_error',error));
  });
}
