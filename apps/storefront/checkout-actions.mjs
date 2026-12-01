import {CheckoutFixtureDocument,CheckoutPaymentDocument,ConfirmLocalCheckoutQuoteDocument,
    LocalPaymentDocument} from '../../packages/contracts/shop/generated.ts';
import {readBody} from './body.mjs';
import {shop} from './shop.mjs';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const decisions=new Set(['authorize','decline','action','cancel']);

export async function postCheckoutQuote(site,req,token) {
    if(!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type']??'')) return {status:'quote-review',token};
    const body=await readBody(req);
    const params=new URLSearchParams(body);
    const ticket=params.get('ticket');
    if(!ticket || ticket.length>160 || params.getAll('ticket').length!==1) return {status:'quote-review',token};
    const response=await shop(site,ConfirmLocalCheckoutQuoteDocument,token,{ticket});
    const status=response.data.confirmLocalCheckoutQuote.status==='CONFIRMED'?'quote-confirmed':'quote-review';
    return {status,token:response.token??token};
}

export async function postCheckoutPayment(site,req,token) {
    const fail=(status='INVALID_REQUEST')=>({result:{status},token});
    const mode=process.env.PAYMENT_MODE;
    if(mode!=='mock' && mode!=='sandbox') return fail('DISABLED');
    if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']??'')) return fail();
    const body=await readBody(req);
    let input;
    try {input=JSON.parse(body??'');} catch {return fail();}
    if(!input || typeof input!=='object' || Array.isArray(input)) return fail();
    const {action,quoteVersion,attemptId,decision,acknowledged}=input;
    const only=keys=>Object.keys(input).every(key=>keys.includes(key));
    const hasAttempt=typeof attemptId==='string' && uuid.test(attemptId);
    let paymentInput;
    if(action==='begin' && acknowledged===true && only(['action','quoteVersion','acknowledged']) &&
        typeof quoteVersion==='string' && /^[0-9a-f]{64}$/.test(quoteVersion)) {
        paymentInput={action:'BEGIN',quoteVersion};
    } else if(mode==='sandbox' && hasAttempt && action==='stripe-confirm' &&
        only(['action','attemptId','round','confirmationToken'])) {
        const {round,confirmationToken}=input;
        if((round!==1 && round!==2) || (round===1 && (typeof confirmationToken!=='string' ||
            !/^ctoken_[A-Za-z0-9]{1,120}$/.test(confirmationToken))) || (round===2 && confirmationToken!=null)) return fail();
        const {data}=await shop(site,CheckoutPaymentDocument,token);
        const checkout=data.localCheckoutPayment;
        if(!checkout.enabled || checkout.attempt?.attemptId!==attemptId ||
            !/^pk_test_[A-Za-z0-9]+$/.test(checkout.sandboxPublishableKey??'')) return fail('NOT_AVAILABLE');
        paymentInput={action:'CONFIRM',attemptId,round,...(round===1?{confirmationToken}:{})};
    } else {
        if(!hasAttempt) return fail();
        if(action==='resume' && only(['action','attemptId'])) {
            const result=await shop(site,CheckoutPaymentDocument,token);
            const saved=result.data.localCheckoutPayment.attempt;
            if(saved?.attemptId!==attemptId) return fail('NOT_AVAILABLE');
            if(saved.pendingAction==='BEGIN') paymentInput={action:'BEGIN',quoteVersion:saved.quoteVersion};
            else if(saved.pendingAction==='CONFIRM') paymentInput={action:'CONFIRM',attemptId,round:saved.pendingRound};
            else return {result:{status:saved.status,attemptId:saved.attemptId},token:result.token??token};
            token=result.token??token;
        } else {
            if(mode!=='mock') return fail();
            const auth=action==='authenticate' && only(['action','attemptId']);
            if(!auth && (action!=='submit' || !only(['action','attemptId','decision']) || !decisions.has(decision))) return fail();
            const fixture=await shop(site,CheckoutFixtureDocument,token,{attemptId,decision:auth?'authenticate':decision});
            const {accepted,credential}=fixture.data.localCheckoutFixture;
            token=fixture.token??token;
            if(!accepted || (!auth && !credential)) {
                const {data}=await shop(site,CheckoutPaymentDocument,token);
                const attempt=data.localCheckoutPayment.attempt;
                if(attempt?.attemptId!==attemptId) return fail('NOT_AVAILABLE');
                return {result:{status:attempt.status,attemptId},token};
            }
            paymentInput={action:'CONFIRM',attemptId,round:auth?2:1,...(!auth?{confirmationToken:credential}:{})};
        }
    }
    const response=await shop(site,LocalPaymentDocument,token,{input:paymentInput});
    const {status,attemptId:confirmedId,clientSecret}=response.data.localPayment;
    const actionSecret=mode==='sandbox' && status==='REQUIRES_ACTION' &&
        /^pi_[A-Za-z0-9]+_secret_[A-Za-z0-9]+$/.test(clientSecret??'') ? clientSecret:undefined;
    return {result:{status,attemptId:confirmedId,...(actionSecret?{clientSecret:actionSecret}:{})},token:response.token??token};
}
