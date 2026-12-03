import {currentSite} from '../site';
import {shop} from '../../shop.mjs';
import {MarketPreviewDocument, type MarketPreviewQuery} from '../../../../packages/contracts/shop/generated';
export const dynamic='force-dynamic';
type Params=Promise<Record<string,string|string[]|undefined>>;
export default async function Market({searchParams}:{searchParams:Params}) {
    const site=await currentSite();
    const params=await searchParams;
    const market=typeof params.market==='string'?params.market:site.id==='a'?'sample-west':'sample-desk-west';
    const currency=typeof params.currency==='string'?params.currency:'USD';
    const {data}:{data:MarketPreviewQuery}=await shop(site,MarketPreviewDocument,undefined,{market,currency});
    const result=data.marketPreview;
    return <main className={site.template}><header><b>{site.brand}</b><nav><a href="/">Collection</a></nav></header>
      <section className="markets"><h1>Market preview</h1>
      <p>Check which currencies this sample market can quote and which qualify for the local card fixture.</p>
      <form action="/market" method="get"><label>Market<select name="market" defaultValue={market}>
      {site.id==='a'?<option value="sample-west">West sample market</option>:<option value="sample-desk-west">Desk west sample market</option>}<option value="sample-east">East sample market</option></select></label>
      <label>Currency<select name="currency" defaultValue={currency}><option>USD</option><option>EUR</option></select></label>
      <button type="submit">Check eligibility</button></form>
      <h2>{result.market}</h2><dl>
      <div><dt>Market mode</dt><dd>{result.mode==='sandboxEnabled'?'Sandbox fixture':result.mode==='browseOnly'?'Browse only':'Unavailable'}</dd></div>
      <div><dt>Quote currency</dt><dd>{result.quoteAllowed?'Allowed':'Closed'}</dd></div>
      <div><dt>Sandbox card configuration</dt><dd>{result.sandboxEligible?'Eligible':'Ineligible'}</dd></div>
      <div><dt>Checkout</dt><dd>{result.paymentEnabled?'Open':'Closed'}</dd></div>
      <div><dt>Policy version</dt><dd>{result.policyVersion}</dd></div></dl>
      </section></main>;
}

