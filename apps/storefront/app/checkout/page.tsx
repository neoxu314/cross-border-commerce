import {headers} from 'next/headers';
import {notFound} from 'next/navigation';
import {CheckoutPaymentDocument,GuestCartDocument,LocalCheckoutQuoteDocument,
    type CheckoutPaymentQuery,type GuestCartQuery,type LocalCheckoutQuoteQuery} from '../../../../packages/contracts/shop/generated';
import {localTerms,QuoteAmounts,QuoteBreakdown,QuoteDeadline,QuoteResponsibilities} from '../cart/quote-breakdown';
import {currentSite} from '../site';
import {StoreHeader} from '../store-header';
import {shop} from '../../shop.mjs';
import {PaymentPanel} from './payment-panel';

export const dynamic='force-dynamic';

export async function generateMetadata() {
    const site=await currentSite();
    return {title:'Checkout | '+site.brand};
}

const messages:Record<string,string>={
    'quote-review':'This quote changed or expired. Review the current quote and confirm again.',
    expired:'Your cart session has expired.',
    unavailable:'Checkout is temporarily unavailable. Refresh the page to check the current quote.',
};

export default async function CheckoutPage({searchParams}:{searchParams:Promise<{status?:string|string[]}>}) {
    const site=await currentSite();
    if(!site.cartEnabled) notFound();
    const token=(await headers()).get('x-store-session');
    if(!token) throw Error('Cart session unavailable');
    const [{data:cart},{data:payment},{data:prices}]:[
        {data:GuestCartQuery},{data:CheckoutPaymentQuery},{data:LocalCheckoutQuoteQuery},
    ]=await Promise.all([shop(site,GuestCartDocument,token),shop(site,CheckoutPaymentDocument,token),
        shop(site,LocalCheckoutQuoteDocument,token)]);
    const checkout=payment.localCheckoutPayment;
    const attempt=checkout.attempt??null;
    const frozen=attempt && attempt.status!=='CANCELED'?attempt:null;
    const quote=prices.localCheckoutQuote;
    const quoteVersion=!frozen && quote.status==='READY' && quote.termsVersion===localTerms &&
        quote.confirmedUntil && Date.parse(quote.confirmedUntil)>Date.now()?quote.confirmedQuoteVersion??null:null;
    const sandboxKey=checkout.sandboxPublishableKey;
    const mode=checkout.enabled && process.env.PAYMENT_MODE==='sandbox' && sandboxKey && /^pk_test_[A-Za-z0-9]+$/.test(sandboxKey)
        ? {kind:'sandbox' as const,publicKey:sandboxKey}
        : {kind:checkout.enabled && process.env.PAYMENT_MODE==='mock'?'mock' as const:'off' as const};
    const status=(await searchParams).status;
    const notice=typeof status==='string' && Object.hasOwn(messages,status)?messages[status]:null;
    const order=cart.activeOrder;
    const address=order?.shippingAddress;

    return <main className={site.template}>
        <StoreHeader site={site}/>
        <section className="cart-page checkout-page">
            <nav className="product-breadcrumb" aria-label="Checkout navigation"><a href="/cart">← Back to cart</a></nav>
            <h1>Checkout</h1>
            {notice && <p className="cart-notice" role="status">{notice}</p>}
            {checkout.recentOrderAttemptId && <p className="cart-notice">
                <a href={'/checkout/result/'+checkout.recentOrderAttemptId}>View recent order</a>
            </p>}
            {!order?.lines.length ? <p>Your cart is empty. <a href="/products">Browse the collection</a>.</p> :
                <div className="cart-layout checkout-layout">
                    <section aria-labelledby="order-title" className="checkout-order">
                        <h2 id="order-title">Order summary</h2>
                        <ul className="cart-lines">{order.lines.map(line=><li key={line.id}>
                            <strong>{line.productVariant.name}</strong><span>Quantity {line.quantity}</span>
                        </li>)}</ul>
                        {address?.postalCode && <p className="checkout-destination">Delivery to {address.city}, {address.province} {address.postalCode}</p>}
                        {frozen ? <section className="cart-quote" aria-labelledby="checkout-quote">
                            <h2 id="checkout-quote">Confirmed quote</h2>
                            <QuoteAmounts {...frozen.quote}/>
                            {frozen.quote.termsVersion===localTerms && <QuoteResponsibilities/>}
                            <p>Quote valid until <QuoteDeadline expiresAt={frozen.quote.confirmedUntil}/>.</p>
                        </section> : <QuoteBreakdown quote={quote} confirmAt="/checkout"/>}
                    </section>
                    <PaymentPanel mode={mode} attempt={attempt} quoteVersion={quoteVersion} contactSaved={cart.guestContactSaved}/>
                </div>}
        </section>
    </main>;
}
