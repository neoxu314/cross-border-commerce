import type {LocalCheckoutQuoteQuery,LocalQuoteBlock} from '../../../../packages/contracts/shop/generated';

const instructions:Record<LocalQuoteBlock,string>={
    NO_CART:'Add an item to see a quote.',
    ADDRESS_REQUIRED:'Save a complete delivery address to see a quote.',
    MARKET_CLOSED:'This market is open for browsing only.',
    ITEM_UNAVAILABLE:'An item is unavailable for this quote.',
    NO_ROUTE:'No test delivery route covers this address.',
    SELECT_DELIVERY:'Select a delivery method to see a quote.',
    UNKNOWN_TAX:'Test tax is unavailable for this address.',
    PRICE_UNAVAILABLE:'Pricing is unavailable. Review your cart and try again.',
};

const usd=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
const money=(minor:string)=>usd.format(Number(minor)/100);
const deadline=new Intl.DateTimeFormat('en-US',{dateStyle:'medium',timeStyle:'long',timeZone:'UTC'});

export const localTerms='m1-synthetic-no-import-fees-v1';

export function QuoteDeadline({expiresAt}:{expiresAt:string}) {
    return <time dateTime={expiresAt}>{deadline.format(new Date(expiresAt))}</time>;
}

export function QuoteAmounts({itemsMinor,taxMinor,deliveryMinor,totalMinor}:{
    itemsMinor:string;taxMinor:string;deliveryMinor:string;totalMinor:string;
}) {
    return <dl>
        <div><dt>Items before tax</dt><dd>{money(itemsMinor)}</dd></div>
        <div><dt>Goods tax (test)</dt><dd>{money(taxMinor)}</dd></div>
        <div><dt>Delivery (test)</dt><dd>{money(deliveryMinor)}</dd></div>
        <div className="quote-total"><dt>Quote total</dt><dd>{money(totalMinor)} USD</dd></div>
    </dl>;
}

export function QuoteResponsibilities() {
    return <p>Local test rates apply. The store arranges standard delivery and collects the goods tax shown. No import fee is due for this test route.</p>;
}

export function QuoteBreakdown({quote,confirmAt='/cart'}:{
    quote:LocalCheckoutQuoteQuery['localCheckoutQuote'];confirmAt?:'/cart'|'/checkout';
}) {
    const {status,reason,itemsMinor,taxMinor,deliveryMinor,totalMinor,ticket,expiresAt,confirmedUntil,termsVersion}=quote;
    return <section className="cart-quote" aria-labelledby="checkout-quote">
        <h2 id="checkout-quote">Checkout quote</h2>
        {status==='READY' && itemsMinor && taxMinor && deliveryMinor && totalMinor && termsVersion===localTerms ?
            <>
                <QuoteAmounts {...{itemsMinor,taxMinor,deliveryMinor,totalMinor}}/>
                <QuoteResponsibilities/>
                {confirmedUntil ? <p role="status" className="quote-confirmed">
                    <strong>Quote confirmed.</strong>{' '}
                    Valid until <QuoteDeadline expiresAt={confirmedUntil}/>.
                </p> : ticket && expiresAt && <form action={confirmAt} method="post" className="quote-confirmation">
                    <input type="hidden" name="action" value="confirm-quote"/>
                    <input type="hidden" name="ticket" value={ticket}/>
                    <p>Valid until <QuoteDeadline expiresAt={expiresAt}/>.</p>
                    <button type="submit">Confirm quote</button>
                </form>}
            </> : <p role="status">{reason?instructions[reason]:instructions.PRICE_UNAVAILABLE}</p>}
    </section>;
}
