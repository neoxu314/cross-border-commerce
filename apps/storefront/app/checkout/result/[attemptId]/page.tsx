import {headers} from 'next/headers';
import {notFound} from 'next/navigation';
import {LocalPaymentStatusDocument,OrderSummaryDocument,
    type LocalPaymentStatusQuery,type OrderSummaryQuery} from '../../../../../../packages/contracts/shop/generated';
import {QuoteDeadline} from '../../../cart/quote-breakdown';
import {currentSite} from '../../../site';
import {StoreHeader} from '../../../store-header';
import {shop} from '../../../../shop.mjs';

export const dynamic='force-dynamic';
export const metadata={title:'Order status',referrer:'no-referrer'};
const usd=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});

export default async function ResultPage({params}:{params:Promise<{attemptId:string}>}) {
    const site=await currentSite();
    const token=(await headers()).get('x-store-session');
    if(!site.cartEnabled || !token) notFound();
    const {attemptId}=await params;
    const {data}:{data:LocalPaymentStatusQuery}=await shop(site,LocalPaymentStatusDocument,token,{attemptId});
    const result=data.localPaymentStatus;
    if(result.attemptId!==attemptId || result.currency!=='USD' || !result.amountMinor) notFound();

    let order:OrderSummaryQuery['orderByCode']=null;
    if(result.orderCode) {
        const {data:summary}:{data:OrderSummaryQuery}=await shop(site,OrderSummaryDocument,token,{code:result.orderCode});
        order=summary.orderByCode??null;
        if(!order || order.currencyCode!==result.currency || String(order.totalWithTax)!==result.amountMinor) notFound();
    }
    const confirmed=result.status==='SETTLED' && order?.state==='PaymentSettled';
    const canceled=result.status==='CANCELED';
    const declined=result.status==='DECLINED';
    const action=result.status==='REQUIRES_ACTION' || result.status==='READY' || result.status==='REVIEW_QUOTE';
    const title=confirmed?'Order confirmed':canceled?'Payment canceled':declined?'Payment declined':
        action?'Payment needs your attention':result.status==='REVIEW_REQUIRED'?'Payment under review':'Payment processing';
    const detail=confirmed?'Your test payment is complete.':
        canceled?'This payment was canceled. Return to checkout to review your options.':
        declined?'The test payment was declined. Return to checkout to review your options.':
        action?'Return to checkout to review the next step.':
        result.status==='REVIEW_REQUIRED'?'Refresh to check for updates before making another payment.':
        'Refresh to check for updates. You can reopen this page in the browser you used to pay.';
    return <main className={site.template}>
        <StoreHeader site={site}/>
        <section className="cart-page order-result">
            <h1>{title}</h1>
            <p role="status">{detail}</p>
            <section className="cart-quote" aria-label="Order details">
                <dl>
                    {order && <div><dt>Order number</dt><dd>{order.code}</dd></div>}
                    {order?.orderPlacedAt && <div><dt>Order placed</dt><dd><QuoteDeadline expiresAt={order.orderPlacedAt}/></dd></div>}
                    <div className="quote-total"><dt>{confirmed?'Total paid':'Order total'}</dt>
                        <dd>{usd.format(Number(result.amountMinor)/100)} USD</dd></div>
                </dl>
            </section>
            <nav className="order-result-links" aria-label="Order status actions">
                {!confirmed && <a href={'/checkout/result/'+attemptId}>Refresh status</a>}
                <a href={confirmed?'/products':'/checkout'}>{confirmed?'Continue shopping':'Back to checkout'}</a>
            </nav>
        </section>
    </main>;
}
