import {headers} from 'next/headers';
import {notFound} from 'next/navigation';
import {GuestCartDocument,LocalCheckoutQuoteDocument,type GuestCartQuery,type LocalCheckoutQuoteQuery} from '../../../../packages/contracts/shop/generated';
import {QuoteBreakdown} from './quote-breakdown';
import {currentSite} from '../site';
import {StoreHeader} from '../store-header';
import {shop} from '../../shop.mjs';

export const dynamic='force-dynamic';
export async function generateMetadata() {
    const site=await currentSite();
    return {title:'Cart | '+site.brand};
}

const messages:Record<string,string>={
    invalid:'Check the fields and try again.',
    review:'Review your cart. The requested change could not be completed.',
    expired:'Your cart session has expired.',
    unavailable:'The cart is temporarily unavailable. Please try again.',
    saved:'Cart updated.',
    'quote-review':'This quote changed or expired. Review the current quote and confirm again.',
};

const usd=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
const price=(amount:number)=>usd.format(amount/100);

export default async function CartPage({searchParams}:{
    searchParams:Promise<{status?:string|string[]}>;
}) {
    const site=await currentSite();
    if(!site.cartEnabled) notFound();
    const token=(await headers()).get('x-store-session');
    if(!token) throw Error('Cart session unavailable');
    const {data}:{data:GuestCartQuery}=await shop(site,GuestCartDocument,token);
    const order=data.activeOrder;
    const quoteResponse:{data:LocalCheckoutQuoteQuery}|undefined=order?.lines.length
        ? await shop(site,LocalCheckoutQuoteDocument,token) : undefined;
    const quote=quoteResponse?.data.localCheckoutQuote;
    const address=order?.shippingAddress;
    const status=(await searchParams).status;
    const notice=typeof status==='string' && Object.hasOwn(messages,status) ? messages[status] : undefined;
    const selected=order?.shippingLines[0]?.shippingMethod.id;

    return <main className={site.template}>
        <StoreHeader site={site}/>
        <section className="cart-page">
            <div className="product-breadcrumb"><a href="/products">← Back to collection</a></div>
            <h1>Your cart</h1>
            {notice && <p role="status" className="cart-notice">{notice}</p>}
            {!order?.lines.length ? <p>Your cart is empty.</p> : <div className="cart-layout">
                <section aria-labelledby="cart-items">
                    <h2 id="cart-items">Items</h2>
                    <ul className="cart-lines">{order.lines.map(line=><li key={line.id}>
                        <div><strong>{line.productVariant.name}</strong><small>SKU {line.productVariant.sku}</small>
                            <div className="cart-line-actions">
                                <form action="/cart" method="post">
                                    <input type="hidden" name="action" value="quantity"/>
                                    <input type="hidden" name="line" value={line.id}/>
                                    <label>Quantity<input type="number" name="quantity" min="1" max="999" required defaultValue={line.quantity}/></label>
                                    <button type="submit">Update</button>
                                </form>
                                <form action="/cart" method="post">
                                    <input type="hidden" name="action" value="remove"/>
                                    <input type="hidden" name="line" value={line.id}/>
                                    <button className="text-button" type="submit">Remove</button>
                                </form>
                            </div>
                        </div><strong>{price(line.linePrice)}</strong>
                    </li>)}</ul>
                    {quote?.status!=='READY' &&
                        <p className="cart-subtotal"><span>Item subtotal</span><strong>{price(order.subTotal)} USD</strong></p>}
                    {quote && <QuoteBreakdown quote={quote}/>}
                    <a className="checkout-link" href="/checkout">Continue to checkout</a>
                </section>
                <section className="cart-delivery" aria-labelledby="guest-checkout">
                    <h2 id="guest-checkout">Guest checkout</h2>
                    <p>Use a test email and a synthetic US address.</p>
                    <form action="/cart" method="post" className="cart-form">
                        <input type="hidden" name="action" value="contact"/>
                        <label>Contact email<input name="email" type="email" required maxLength={254} autoComplete="email"/></label>
                        {data.guestContactSaved && <p>Contact email saved for this cart.</p>}
                        <button type="submit">Save contact email</button>
                    </form>
                    <form action="/cart" method="post" className="cart-form">
                        <input type="hidden" name="action" value="address"/>
                        <label>Full name<input name="fullName" required maxLength={140} defaultValue={address?.fullName??''}/></label>
                        <label>Street address<input name="streetLine1" required maxLength={140} defaultValue={address?.streetLine1??''}/></label>
                        <label>City<input name="city" required maxLength={140} defaultValue={address?.city??''}/></label>
                        <div className="address-pair">
                            <label>State<input name="province" required maxLength={140} defaultValue={address?.province??''}/></label>
                            <label>ZIP code<input name="postalCode" required pattern="[0-9]{5}(-[0-9]{4})?" defaultValue={address?.postalCode??''}/></label>
                        </div>
                        <p>Country · United States (test)</p>
                        <button type="submit">Save address</button>
                    </form>
                    <div className="cart-form">
                        <h3>Delivery</h3>
                        {data.eligibleShippingMethods.length ? <form action="/cart" method="post">
                            <input type="hidden" name="action" value="route"/>
                            <label>Delivery method<select name="method" defaultValue={selected}>
                                {data.eligibleShippingMethods.map(method=><option value={method.id} key={method.id}>{method.name}</option>)}
                            </select></label>
                            <button type="submit">Select delivery</button>
                        </form> : <p>Save your address to see available delivery.</p>}
                        {data.eligibleShippingMethods.some(method=>method.id===selected) && <p>Delivery selected.</p>}
                    </div>
                    <p className="checkout-note">Payment is closed in this local preview.</p>
                </section>
            </div>}
        </section>
    </main>;
}
