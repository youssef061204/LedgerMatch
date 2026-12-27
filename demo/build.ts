// Builds the online demo into dist/: the real app, route handler, SQL and matcher, with only the server parts replaced.
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';

const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'..'),out=join(root,'dist'),assets=join(out,'assets');
const replace:Record<string,string>={
  pg:'pg.ts','node:crypto':'crypto.ts','node:perf_hooks':'node.ts','node:fs/promises':'node.ts','node:path':'node.ts',
  'next/server':'next.tsx','next/link':'next.tsx','next/headers':'storage.ts','iron-session':'storage.ts',
};
const browser:Plugin={name:'browser',setup(b) {
  b.onResolve({filter:/^(pg|node:.+|next\/.+|iron-session)$/},({path,importer})=>{
    if(replace[path]) return {path:join(here,replace[path])};
    // PGlite names Node modules it only loads when it runs in Node.
    if(importer.includes('pglite')) return {path,external:true};
    return {errors:[{text:`${path} has no browser version (used by ${importer})`}]};
  });
  b.onResolve({filter:/^\.\/queue$/},({importer})=>/[\\/]src[\\/]server[\\/]/.test(importer)?{path:join(here,'queue.ts')}:undefined);
  b.onResolve({filter:/^csv-parse\/sync$/},()=>({path:join(root,'node_modules/csv-parse/dist/esm/sync.js')}));
}};

await mkdir(join(out,'evaluation'),{recursive:true});
await build({
  entryPoints:[join(here,'main.tsx')],outdir:assets,bundle:true,format:'esm',platform:'browser',target:'es2022',minify:true,
  jsx:'automatic',loader:{'.sql':'text'},plugins:[browser],inject:[join(here,'buffer.ts')],logLevel:'info',
  define:{'process.env.NODE_ENV':'"production"'},
  banner:{js:"globalThis.process={cwd:()=>'',env:{APP_ORIGIN:location.origin,SESSION_PASSWORD:'not-a-secret-this-demo-has-no-server',QUIET_PROGRESS:'true',DEMO_RETENTION_HOURS:'1'}};"},
});
const engine=join(root,'node_modules/@electric-sql/pglite/dist');
const page=await readFile(join(here,'index.html'),'utf8');
await Promise.all([
  ...['pglite.wasm','pglite.data','initdb.wasm'].map(file=>cp(join(engine,file),join(assets,file))),
  cp(join(here,'icon.svg'),join(assets,'icon.svg')),
  cp(join(root,'models/matcher-v2.json'),join(out,'models/matcher-v2.json')),
  cp(join(root,'public'),out,{recursive:true}),
  writeFile(join(out,'index.html'),page),
  writeFile(join(out,'evaluation/index.html'),page.replace('<title>LedgerMatch — A clearer close','<title>LedgerMatch | Model evaluation')),
]);
