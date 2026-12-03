'use client';

import {useRef,useState,useTransition} from 'react';
import {useRouter} from 'next/navigation';
import type {CheckoutPaymentQuery} from '../../../../packages/contracts/shop/generated';
import {StripePaymentForm} from './stripe-payment-form';

type Attempt=NonNullable<CheckoutPaymentQuery['localCheckoutPayment']['attempt']>;
type Mode={kind:'off'|'mock'}|{kind:'sandbox';publicKey:string};
type Action={action:'begin';quoteVersion:string;acknowledged:true}|{action:'submit';attemptId:string;decision:string}|
    {action:'authenticate'|'resume';attemptId:string}|{action:'stripe-confirm';attemptId:string;round:1|2;confirmationToken?:string};

const statuses:Record<string,string>={
    PROCESSING:'Payment status is pending. Check its status before submitting again.',
    REQUIRES_ACTION:'Additional verification is required.',
    REQUIRES_CAPTURE:'Test authorization complete. Awaiting capture.',
    SETTLED:'Test payment captured.',
    DECLINED:'The test payment was declined. Check its status before trying again.',
    CANCELED:'The test payment was canceled. Review and confirm a new quote.',
    REVIEW_REQUIRED:'The payment needs review. Check its status before making another attempt.',
    REVIEW_QUOTE:'The quote changed or expired. Review the latest quote before continuing.',
};
const actionNotices:Record<string,string>={
    REVIEW_QUOTE:statuses.REVIEW_QUOTE,
    INVALID_REQUEST:'Payment details could not be accepted. Check the payment status and try again.',
    NOT_AVAILABLE:'The payment is unavailable for this cart.',
    DISABLED:'Payment is closed in this local preview.',
    NEW_CONFIRMATION_REQUIRED:'Your previous confirmation expired. Submit payment details again.',
};

async function request(input:Action) {
    const response=await fetch('/checkout/payment',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input),
        cache:'no-store',signal:AbortSignal.timeout(10000),
    });
    if(!response.ok) throw Error('Payment request interrupted');
    return await response.json() as {status:string;attemptId?:string;clientSecret?:string};
}

export function PaymentPanel({mode,attempt,quoteVersion,contactSaved}:{
    mode:Mode;attempt:Attempt|null;quoteVersion:string|null;contactSaved:boolean;
}) {
    const router=useRouter();
    const busy=useRef(false);
    const [sending,setSending]=useState(false);
    const [refreshing,startRefresh]=useTransition();
    const [notice,setNotice]=useState('');
    const [interrupted,setInterrupted]=useState(false);
    const [newConfirmation,setNewConfirmation]=useState(false);
    const [decision,setDecision]=useState('authorize');
    const [acknowledged,setAcknowledged]=useState(false);
    const active=attempt?.status!=='CANCELED'?attempt:null;
    const disabled=sending||refreshing;
    const status=active?.status??(quoteVersion?undefined:attempt?.status);
    const canSend=active && (active.status==='READY'||(active.status==='PROCESSING'&&newConfirmation));

    function refresh() {
        startRefresh(()=>router.refresh());
    }
    function showResult(status:string,attemptId:string) {
        if(status!=='REQUIRES_CAPTURE' && status!=='SETTLED') return false;
        window.location.assign('/checkout/result/'+attemptId);
        return true;
    }

    async function send(input:Action) {
        if(busy.current) return;
        busy.current=true;
        setSending(true);
        setNotice('');
        try {
            const result=await request(input);
            setNotice(actionNotices[result.status]??'');
            setNewConfirmation(result.status==='NEW_CONFIRMATION_REQUIRED');
            setInterrupted(false);
            if(!result.attemptId || !showResult(result.status,result.attemptId)) refresh();
        } catch {
            setInterrupted(true);
            setNotice('The connection was interrupted. Check payment status before submitting again.');
        } finally {
            busy.current=false;
            setSending(false);
        }
    }

    return <section className="checkout-payment" aria-labelledby="payment-title">
        <h2 id="payment-title">Payment</h2>
        {mode.kind==='off' ? <p>Payment is closed in this local preview.</p> : <>
            {mode.kind==='mock' && <p className="checkout-mode">Simulation only. Use the test responses below.</p>}
            {status && statuses[status] && <p role="status" className="checkout-status">{statuses[status]}</p>}
            {notice && <p role="alert" className="checkout-status">{notice}</p>}
            {!active && !quoteVersion && <p>Confirm the current quote to continue.</p>}
            {!active && quoteVersion && !contactSaved && <p>Save a contact email in <a href="/cart">your cart</a> to continue.</p>}
            {!active && quoteVersion && contactSaved && <form onSubmit={event=>{
                event.preventDefault();
                if(acknowledged) void send({action:'begin',quoteVersion,acknowledged:true});
            }}>
                <label className="checkout-acknowledgement">
                    <input type="checkbox" required checked={acknowledged} onChange={event=>setAcknowledged(event.target.checked)}/>
                    <span>I accept the quote total and the delivery responsibilities shown.</span>
                </label>
                <button type="submit" disabled={!acknowledged||disabled||interrupted}>Continue to payment</button>
            </form>}
            {canSend && mode.kind==='mock' && <form onSubmit={event=>{
                event.preventDefault();
                if(active) void send({action:'submit',attemptId:active.attemptId,decision});
            }}>
                <label>Test card response
                    <select value={decision} onChange={event=>setDecision(event.target.value)}>
                        <option value="authorize">Authorize</option>
                        <option value="action">Require additional verification</option>
                        <option value="decline">Decline</option>
                        <option value="cancel">Cancel</option>
                    </select>
                </label>
                <button type="submit" disabled={disabled||interrupted}>Submit test payment</button>
            </form>}
            {canSend && mode.kind==='sandbox' && !interrupted && <StripePaymentForm publicKey={mode.publicKey}
                amount={Number(active!.amountMinor)}
                onConfirm={input=>request({...input,action:'stripe-confirm',attemptId:active!.attemptId})}
                onResult={result=>{
                    setNotice(actionNotices[result]??'');
                    if(result==='REQUIRES_ACTION') {
                        // Stripe.js finished the challenge. The result page reads the server-owned state.
                        window.location.assign('/checkout/result/'+active!.attemptId);
                    } else if(!showResult(result,active!.attemptId)) refresh();
                }}/>}
            {active?.status==='REQUIRES_ACTION' && mode.kind==='mock' && <button type="button" disabled={disabled||interrupted}
                onClick={()=>void send({action:'authenticate',attemptId:active.attemptId})}>Complete test verification</button>}
            {active?.status==='PROCESSING' && active.pendingAction && !newConfirmation && <button type="button"
                disabled={disabled||interrupted} onClick={()=>void send({action:'resume',attemptId:active.attemptId})}>Resume payment</button>}
            {active && (interrupted || ['PROCESSING','REQUIRES_CAPTURE','REVIEW_REQUIRED'].includes(active.status)) &&
                <p className="checkout-note"><a href={'/checkout/result/'+active.attemptId}>View order status</a></p>}
            {(active || interrupted) && <button className="text-button checkout-status-link" type="button" disabled={disabled}
                onClick={()=>{setInterrupted(false);setNotice('');refresh();}}>Check payment status</button>}
        </>}
    </section>;
}
