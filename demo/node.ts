// The few Node functions the shared code uses.
export const performance=globalThis.performance;
export const join=(...parts:string[])=>parts.join('/');
export async function readFile(path:string) {
  const response=await fetch(path);
  if(!response.ok) throw new Error(`Could not load ${path}.`);
  return response.text();
}
export const Buffer={concat(chunks:Uint8Array[]) {
  const all=new Uint8Array(chunks.reduce((n,c)=>n+c.byteLength,0));let at=0;
  for(const chunk of chunks){all.set(chunk,at);at+=chunk.byteLength;}
  return {toString:()=>new TextDecoder().decode(all)};
}};
