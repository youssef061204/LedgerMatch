import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseModel, rankCandidates, HOLD_STATUSES, type ModelBundle, type Recommendation } from '../ml/model';
import { match, parseMatcher, type Matcher } from '../ml/v2/model';
import { InvoiceIndex } from '../ml/v2/retrieval';
import type { Candidate, Invoice, Payment, ReconciliationResult } from '../domain/matching';

export type Ranker={kind:'v1';modelId:string;bundle:ModelBundle}|{kind:'v2';modelId:string;bundle:Matcher};

const cache = new Map<string, Promise<Ranker | null>>();
export async function loadRanker(enabled = process.env.ML_ENABLED !== 'false'): Promise<Ranker | null> {
  if (!enabled) return null;
  const filename=process.env.ML_MODEL_FILE??'matcher-v2.json';
  if(!/^[a-zA-Z0-9_-]+\.json$/.test(filename)) { console.warn('Invalid ML_MODEL_FILE; using heuristic fallback.');return null; }
  const path = join(process.cwd(), 'models', filename);
  let loaded = cache.get(path);
  if (!loaded) {
    loaded = readFile(path, 'utf8').then(text => {
      if (text.length > 10 * 1024 * 1024) throw new Error('Model exceeds size limit');
      const value=JSON.parse(text);
      if (value?.version==='2.0.0') { const bundle=parseMatcher(value); return {kind:'v2' as const,modelId:bundle.modelId,bundle}; }
      const bundle=parseModel(value); return {kind:'v1' as const,modelId:bundle.modelId,bundle};
    }).catch(error => { console.warn(JSON.stringify({ event: 'ml_unavailable', message: error instanceof Error ? error.message : 'Invalid model', fallback: 'heuristic' })); return null; });
    cache.set(path, loaded);
  }
  return loaded;
}

/** Ranks what the exact rules left for review, against the balances those rules leave behind. */
export function rankReviews(ranker:Ranker,invoices:Invoice[],payments:Payment[],result:ReconciliationResult):void {
  if(!result.reviews.length) return;
  const balances=new Map(invoices.map(i=>[i.id,i.amount-i.paid])),byPayment=new Map(payments.map(p=>[p.id,p]));
  for(const a of result.allocations) balances.set(a.invoiceId,balances.get(a.invoiceId)!-a.amount);
  if(ranker.kind==='v1') {
    const byId=new Map(invoices.map(i=>[i.id,{...i,paid:i.amount-balances.get(i.id)!}]));
    for(const review of result.reviews) Object.assign(review,rankCandidates(ranker.bundle,byPayment.get(review.paymentId)!,review.candidates.map(c=>byId.get(c.invoiceId)!),review.candidates,review.status));
    return;
  }
  // The database returns rows in any order; sorting keeps ties, and so results, the same on every run.
  const index=new InvoiceIndex([...invoices].sort((a,b)=>a.id<b.id?-1:1),balances),model=ranker.bundle.models[ranker.bundle.selected];
  for(const review of result.reviews) {
    const payment=byPayment.get(review.paymentId)!,d=match(model,index,payment),held=HOLD_STATUSES.has(review.status),accept=d.accept&&!held;
    const candidates:Candidate[]=d.ranked.slice(0,5).map((r,i)=>({invoiceId:r.invoiceId,score:Math.max(0,100-i),mlScore:r.score,reasons:[
      ...(payment.reference?[`Reference matches ${Math.round(r.evidence.reference*100)}%`]:['No reference given']),
      r.evidence.exactAmount?'Equals the open balance':`${((r.remaining-payment.amount)/100).toFixed(2)} less than the open balance`,
      payment.customerId?'Same customer':'Customer not given',
      `Issued ${Math.abs(Math.round(r.evidence.daysAfterInvoice))} days ${r.evidence.daysAfterInvoice<0?'after':'before'} the payment`]}));
    const recommendation:Recommendation={state:accept?'recommended':'abstained',invoiceId:accept?d.ranked[0].invoiceId:null,confidence:d.confidence,threshold:model.threshold,modelId:ranker.modelId,
      reason:held?'A rule put this payment on hold, so it needs its own evidence.':!d.ranked.length?'No open invoice fits this payment.':accept?'Clear enough to recommend. A person still confirms it.':d.noInvoice>0.5?'Its invoice is probably not in this ledger.':'More than one invoice is plausible.'};
    Object.assign(review,{candidates,recommendation});
  }
}
