import {Injectable} from '@nestjs/common';
import Stripe from 'stripe';
import {activePaymentAccount,parseStubUrl,sandboxEnabled} from './payment-runtime';
import {type IntentFact,type IntentStatus,LocalPaymentAttempt,LocalPaymentOperation,paymentOperationKey} from './payment-records';
import {type LocalRefundRequest,type ProviderRefundStatus,type RefundFact} from './refund-records';

const ctokenPattern=/^ctoken_[A-Za-z0-9]{1,120}$/;
// Use the request's durable creation time as the earliest possible dispatch. Leave
// headroom before Stripe may remove a v1 idempotency key at 24 hours.
export const stripeRefundRetryMs=23*60*60*1000;
const lookupPages=3;

async function findStripeObject<T extends {id:string}>(
    list:(cursor?:string)=>Promise<Stripe.ApiList<T>>,
    matches:(item:T)=>boolean,
):Promise<T|null|undefined> {
    let cursor:string|undefined;
    for(let page=0;page<lookupPages;page++) {
        const result=await list(cursor);
        const found=result.data.find(matches);
        if(found) return found;
        if(result.has_more===false) return undefined;
        const next=result.data.at(-1)?.id;
        if(!next || next===cursor) return null;
        cursor=next;
    }
    return null; // The lookup is inconclusive when more pages remain.
}
const validIntentStatuses=new Set<IntentStatus>([
    'requires_payment_method','requires_action','requires_confirmation','requires_capture',
    'processing','canceled','succeeded',
]);
const validRefundStatuses=new Set<ProviderRefundStatus>([
    'pending','requires_action','succeeded','failed','canceled',
]);
const round1DoneStatuses=new Set<IntentStatus>([
    'requires_action','requires_confirmation','requires_capture','processing','canceled','succeeded',
]);
const round2DoneStatuses=new Set<IntentStatus>([
    'requires_capture','processing','canceled','succeeded',
]);

@Injectable()
export class StripeSandboxGateway {
    private stripeClient:Stripe|null=null;
    private verifiedAccountId:string|null=null;

    private client():Stripe {
        if(!sandboxEnabled()) throw Error('Stripe sandbox mode is disabled');
        if(this.stripeClient) return this.stripeClient;
        const stub=parseStubUrl(process.env.STRIPE_API_BASE_URL);
        this.stripeClient=new Stripe(process.env.STRIPE_SECRET_KEY!,{
            apiVersion:Stripe.API_VERSION,
            maxNetworkRetries:0,
            timeout:15_000,
            telemetry:false,
            ...(stub?{host:stub.host,port:stub.port,protocol:stub.protocol}:{}),
        });
        return this.stripeClient;
    }

    async verifyAccount():Promise<string> {
        const expected=activePaymentAccount();
        if(!sandboxEnabled()) throw Error('Stripe sandbox mode is disabled');
        if(this.verifiedAccountId===expected) return expected;
        const account=await this.client().accounts.retrieve(null);
        if(!account || account.id!==expected) {
            this.verifiedAccountId=null;
            throw Error('Stripe sandbox account verification failed');
        }
        this.verifiedAccountId=expected;
        return expected;
    }

    private mapIntent(pi:Stripe.PaymentIntent):IntentFact {
        const status=validIntentStatuses.has(pi.status as IntentStatus)
            ? (pi.status as IntentStatus)
            : 'requires_payment_method';
        return {
            id:pi.id,
            attemptId:pi.metadata?.localPaymentAttemptId ?? '',
            quoteVersion:pi.metadata?.quoteVersion,
            amount:pi.amount,
            currency:pi.currency as 'usd',
            livemode:pi.livemode as false,
            account:activePaymentAccount(),
            confirmation_method:pi.confirmation_method,
            capture_method:pi.capture_method as 'manual',
            payment_method_types:pi.payment_method_types as ['card'],
            status,
            amount_capturable:pi.amount_capturable,
            amount_received:pi.amount_received,
            client_secret:status==='requires_action' ? pi.client_secret : null,
            last_payment_error:Boolean(pi.last_payment_error),
        };
    }

    private mapRefund(refund:Stripe.Refund):RefundFact {
        const paymentIntent=typeof refund.payment_intent==='string'
            ? refund.payment_intent
            : refund.payment_intent?.id ?? '';
        const status=validRefundStatuses.has(refund.status as ProviderRefundStatus)
            ? (refund.status as ProviderRefundStatus)
            : 'pending';
        return {
            id:refund.id,
            object:'refund',
            payment_intent:paymentIntent,
            amount:refund.amount,
            currency:refund.currency as 'usd',
            livemode:false,
            account:activePaymentAccount(),
            status,
            failure_reason:refund.failure_reason ?? null,
            metadata:{
                localRefundRequestId:refund.metadata?.localRefundRequestId ?? '',
                operationKey:refund.metadata?.operationKey ?? '',
            },
        };
    }

    async currentIntent(attempt:LocalPaymentAttempt):Promise<IntentFact|undefined> {
        await this.verifyAccount();
        const stripe=this.client();
        if(attempt.intentId) {
            const pi=await stripe.paymentIntents.retrieve(attempt.intentId);
            return this.mapIntent(pi);
        }
        const match=await findStripeObject(cursor=>stripe.paymentIntents.list({
            limit:50,starting_after:cursor,
            // The local attempt is saved before dispatch. Allow some clock skew.
            created:{gte:Math.floor(attempt.createdAt.getTime()/1000)-300},
        }),pi=>
            pi.metadata?.localPaymentAttemptId===attempt.id &&
            pi.metadata?.quoteVersion===attempt.quoteVersion);
        return match ? this.mapIntent(match) : undefined;
    }

    async observeIntent(attempt:LocalPaymentAttempt) {
        const fact=await this.currentIntent(attempt);
        const operations=new Map<string,IntentFact|undefined>();
        if(fact) {
            operations.set(paymentOperationKey(attempt.id,'CREATE',0),fact);
            if(round1DoneStatuses.has(fact.status) || (fact.status==='requires_payment_method' && fact.last_payment_error)) {
                operations.set(paymentOperationKey(attempt.id,'CONFIRM',1),fact);
            }
            if(round2DoneStatuses.has(fact.status) || (fact.status==='requires_payment_method' && fact.last_payment_error)) {
                operations.set(paymentOperationKey(attempt.id,'CONFIRM',2),fact);
            }
        }
        return {
            fact,
            operations,
            absentAfterExpiry:false,
        };
    }

    async executeIntent(
        attempt:LocalPaymentAttempt,
        operation:LocalPaymentOperation,
        confirmationToken?:string,
    ):Promise<IntentFact|undefined> {
        await this.verifyAccount();
        const stripe=this.client();
        const {kind,key,round}=operation;
        if(kind==='CREATE') {
            // The initial read can outlast the short checkout hold.
            if(attempt.expiresAt.getTime()<=Date.now()) return undefined;
            const pi=await stripe.paymentIntents.create({
                amount:attempt.amountMinor,
                currency:'usd',
                // Stripe Elements tokens require automatic confirmation. Capture remains server-only.
                confirmation_method:'automatic',
                capture_method:'manual',
                allowed_payment_method_types:['card'],
                metadata:{
                    localPaymentAttemptId:attempt.id,
                    quoteVersion:attempt.quoteVersion,
                    orderId:String(attempt.orderId),
                    channel:attempt.channel,
                },
            },{idempotencyKey:key});
            return this.mapIntent(pi);
        }
        if(!attempt.intentId) return undefined;
        if(kind==='CONFIRM') {
            if(round===1) {
                if(!confirmationToken || !ctokenPattern.test(confirmationToken)) return undefined;
                try {
                    const pi=await stripe.paymentIntents.confirm(
                        attempt.intentId,
                        {confirmation_token:confirmationToken,use_stripe_sdk:true},
                        {idempotencyKey:key},
                    );
                    return this.mapIntent(pi);
                } catch(error) {
                    if(error instanceof Stripe.errors.StripeCardError) {
                        const pi=await stripe.paymentIntents.retrieve(attempt.intentId);
                        return this.mapIntent(pi);
                    }
                    throw error;
                }
            }
            if(round===2) {
                try {
                    const pi=await stripe.paymentIntents.confirm(
                        attempt.intentId,
                        {},
                        {idempotencyKey:key},
                    );
                    return this.mapIntent(pi);
                } catch(error) {
                    if(error instanceof Stripe.errors.StripeCardError) {
                        const pi=await stripe.paymentIntents.retrieve(attempt.intentId);
                        return this.mapIntent(pi);
                    }
                    throw error;
                }
            }
            return undefined;
        }
        if(kind==='CAPTURE') {
            const pi=await stripe.paymentIntents.capture(
                attempt.intentId,
                {amount_to_capture:attempt.amountMinor},
                {idempotencyKey:key},
            );
            return this.mapIntent(pi);
        }
        if(kind==='CANCEL') {
            const pi=await stripe.paymentIntents.cancel(
                attempt.intentId,
                {cancellation_reason:'abandoned'},
                {idempotencyKey:key},
            );
            return this.mapIntent(pi);
        }
        return undefined;
    }

    async observeRefund(request:LocalRefundRequest):Promise<RefundFact|null|undefined> {
        await this.verifyAccount();
        const stripe=this.client();
        if(request.providerRefundId) {
            const refund=await stripe.refunds.retrieve(request.providerRefundId);
            return this.mapRefund(refund);
        }
        const match=await findStripeObject(cursor=>stripe.refunds.list({
            payment_intent:request.intentId,limit:100,starting_after:cursor,
        }),item=>
            item.metadata?.localRefundRequestId===request.id &&
            item.metadata?.operationKey===request.operationKey);
        return match ? this.mapRefund(match) : match;
    }

    async executeRefund(request:LocalRefundRequest):Promise<RefundFact> {
        await this.verifyAccount();
        if(Date.now()-request.createdAt.getTime()>=stripeRefundRetryMs) {
            throw Error('Stripe refund submission window expired');
        }
        const refund=await this.client().refunds.create({
            payment_intent:request.intentId,
            amount:request.amountMinor,
            metadata:{
                localRefundRequestId:request.id,
                operationKey:request.operationKey,
            },
        },{idempotencyKey:request.operationKey});
        return this.mapRefund(refund);
    }
}
