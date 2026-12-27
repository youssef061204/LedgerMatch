import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

const get=(page:Page,path:string)=>page.evaluate(async p=>{const r=await fetch(p);return {status:r.status,body:await r.json()};},path);
const state=async(page:Page)=>(await get(page,'/api/state')).body;
const nav=(page:Page,name:string|RegExp)=>page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name}).click();
/** Records script errors and any request that isn't a plain download from the site itself. */
function watch(page:Page) {
  const problems:string[]=[];
  page.on('pageerror',e=>problems.push(e.message));
  page.on('console',m=>{if(m.type()==='error') problems.push(m.text());});
  page.on('request',r=>{const u=new URL(r.url());if(u.protocol!=='blob:'&&(r.method()!=='GET'||u.origin!==new URL(page.url()).origin&&page.url()!=='about:blank'||u.pathname.startsWith('/api/'))) problems.push(`${r.method()} ${r.url()}`);});
  return problems;
}
async function enter(page:Page) {
  await page.goto('/');
  await page.getByRole('button',{name:'Try demo'}).click();
  await expect(page.getByRole('heading',{name:'A clearer picture. A cleaner close.'})).toBeVisible();
}
async function reconcile(page:Page) {
  await page.getByRole('button',{name:'Load sample data',exact:true}).first().click();
  await page.getByRole('button',{name:'Run reconciliation',exact:true}).click();
  await expect.poll(async()=>(await state(page)).run?.status).toBe('completed');
}

test('reconcile, review, audit, export and reverse, and keep it all after a reload',async({page},info)=>{
  const problems=watch(page);
  await enter(page);await reconcile(page);
  const before=await state(page);
  expect(before.totals.allocatedTotal).toBeGreaterThan(0);expect(before.totals.exceptionCount).toBeGreaterThan(0);
  await nav(page,/^Exceptions/);
  await page.getByRole('textbox',{name:'Search records'}).fill('PAY-1001');
  await page.getByRole('button',{name:'Review payment PAY-1001',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'PAY-1001',exact:true});
  await expect(dialog.getByRole('button',{name:/^INV-1001 /})).toBeVisible();
  await dialog.getByLabel('Invoice to allocate').selectOption('INV-1001');
  await dialog.getByLabel('Review note').fill('Remittance checked: INV-1001.');
  await dialog.getByRole('button',{name:'Allocate payment',exact:true}).click();
  await expect(dialog.getByText('Allocated to INV-1001',{exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath('resolved.png')});
  await dialog.getByRole('button',{name:'Close dialog'}).click();
  const after=await state(page);
  expect(after.totals.allocatedTotal).toBe(before.totals.allocatedTotal+125_000);
  expect(after.totals.invoiceTotal).toBe(after.totals.allocatedTotal+after.totals.outstandingTotal);
  expect(after.totals.paymentTotal).toBe(after.totals.allocatedTotal+after.totals.unallocatedTotal);

  await page.reload();
  await expect(page.getByRole('heading',{name:'A clearer picture. A cleaner close.'})).toBeVisible();
  expect((await state(page)).totals).toEqual(after.totals);
  await page.screenshot({path:info.outputPath('dashboard.png')});
  await nav(page,'Audit trail');
  await page.getByRole('textbox',{name:'Search audit history'}).fill('PAY-1001');
  await expect(page.getByRole('table')).toContainText('Remittance checked: INV-1001.');

  await nav(page,'Reconciliation');
  const downloading=page.waitForEvent('download');
  await page.getByRole('link',{name:'Export results',exact:true}).click();
  const file=await downloading;expect(file.suggestedFilename()).toBe('ledgermatch-payments.csv');
  expect(await readFile(await file.path(),'utf8')).toMatch(/PAY-1001.*INV-1001/);

  await page.getByRole('textbox',{name:'Search records'}).fill('PAY-1003');
  await page.getByRole('button',{name:'Review payment PAY-1003',exact:true}).click();
  const second=page.getByRole('dialog',{name:'PAY-1003',exact:true});
  await second.getByLabel('Reason for reversal').fill('Reviewer correction.');
  await second.getByRole('button',{name:'Reverse allocation',exact:true}).click();
  await expect(second.getByRole('button',{name:'Allocate payment',exact:true})).toBeVisible();
  expect((await state(page)).totals.allocatedTotal).toBe(after.totals.allocatedTotal-48_000);
  expect(problems.filter(p=>!p.includes('401'))).toEqual([]);
});

test('a second tab works on its own copy and leaves the first alone',async({page,context})=>{
  await enter(page);await reconcile(page);
  const other=await context.newPage();await enter(other);
  expect((await state(other)).totals.invoiceCount).toBe(0);
  expect((await get(other,'/api/payments/PAY-1001')).status).toBe(404);
  expect((await state(page)).totals.invoiceCount).toBeGreaterThan(0);
});

test('a run cut off by closing the tab finishes on return',async({page})=>{
  await enter(page);
  await page.getByRole('button',{name:'Load sample data',exact:true}).first().click();
  await expect(page.getByRole('button',{name:'Run reconciliation',exact:true})).toBeEnabled();
  await page.evaluate(()=>fetch('/api/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}));
  await page.reload();
  await expect.poll(async()=>(await state(page)).run?.status).toBe('completed');
  const {totals}=await state(page);
  expect(totals.paymentTotal).toBe(totals.allocatedTotal+totals.unallocatedTotal);
});

test('CSV files are checked, then imported',async({page})=>{
  await enter(page);await nav(page,'Imports');
  const header='Bill,Client,Issued,Due,Total,Currency\n',mapping={invoice_id:'Bill',customer_id:'Client',invoice_date:'Issued',due_date:'Due',amount:'Total',currency:'Currency'};
  const load=async(name:string,row:string)=>{
    await page.getByLabel('Choose CSV file').setInputFiles({name,mimeType:'text/csv',buffer:Buffer.from(header+row)});
    for(const [field,column] of Object.entries(mapping)) await page.getByLabel(`Map ${field}`,{exact:true}).selectOption(column);
    await page.getByRole('button',{name:'Validate mapping'}).click();
  };
  await load('bad.csv','INV-X,CUST-X,2026-02-30,2026-10-01,-10.00,CAD\n');
  await expect(page.getByRole('alert').filter({hasText:'No records will be imported'})).toContainText('Row 2');
  await load('good.csv','INV-X,CUST-X,2026-09-01,2026-10-01,10.25,CAD\n');
  await page.getByRole('button',{name:'Import 1 records',exact:true}).click();
  await expect(page.getByRole('table')).toContainText('good.csv');
  expect((await state(page)).totals.invoiceTotal).toBe(1025);
});

test('phone layout and the evaluation page fit',async({page},info)=>{
  const fits=()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth);
  await page.setViewportSize({width:390,height:844});
  await enter(page);expect(await fits()).toBe(true);
  await page.screenshot({path:info.outputPath('phone.png')});
  await page.getByRole('button',{name:'Open navigation'}).click();
  await page.getByRole('link',{name:'Model evaluation'}).click();
  await expect(page.getByText('EVIDENCE BEHIND THE RECOMMENDATIONS')).toBeVisible();expect(await fits()).toBe(true);
});
