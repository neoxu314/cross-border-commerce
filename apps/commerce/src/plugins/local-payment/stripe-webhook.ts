import {BadRequestException,Controller,HttpCode,NotFoundException,Post,Req,ServiceUnavailableException} from '@nestjs/common';
import {Logger,TransactionalConnection} from '@vendure/core';
import {raw,type Request,type RequestHandler} from 'express';
import {isUtf8} from 'node:buffer';
import Stripe from 'stripe';
import {mockAccount,mockEnabled} from './mock-intent';
import {StripeWebhookReceipt} from './webhook-receipt';

export const stripeWebhookPath='payments/stripe';
const rawJson=raw({type:'application/json',limit:'256kb',inflate:false});
const invalidMessage='Invalid webhook delivery';
const utf8Bom=Buffer.from([0xef,0xbb,0xbf]);

function endpointSecret() {
    const secret=process.env.LOCAL_WEBHOOK_SECRET;
    return mockEnabled() && secret ? secret : undefined;
}

export const readStripeWebhookBody:RequestHandler=(req,res,next)=>{
    if(req.method!=='POST') return next();
    if(!endpointSecret()) {
        res.sendStatus(404);
        return;
    }
    rawJson(req,res,(error?:{status?:number})=>{
        if(error) {
            const status=error.status===413 || error.status===415 ? error.status : 400;
            res.status(status).send(invalidMessage);
            return;
        }
        next();
    });
};

const intentTypes=new Set([
    'payment_intent.amount_capturable_updated','payment_intent.canceled','payment_intent.payment_failed',
    'payment_intent.processing','payment_intent.requires_action','payment_intent.succeeded',
]);
const refundTypes=new Set(['refund.created','refund.updated','refund.failed']);

const intentIdPattern=/^(?:pi_[A-Za-z0-9]{1,125}|mock_pi_[a-f0-9-]{36})$/;
const refundIdPattern=/^re_[A-Za-z0-9]{1,125}$/;
function matchingId(value:unknown,pattern:RegExp) {
    return typeof value==='string' && pattern.test(value) ? value : null;
}

function makeReceipt(event:Stripe.Event):Omit<StripeWebhookReceipt,'receivedAt'> {
    if(event?.object!=='event' || typeof event.id!=='string' || !/^evt_[A-Za-z0-9_]{1,124}$/.test(event.id) ||
        typeof event.type!=='string' || event.type.length>80 || !/^[a-z][a-z0-9_.]*$/.test(event.type)) {
        throw new BadRequestException(invalidMessage);
    }
    const base={environment:'local' as const,account:mockAccount,eventId:event.id,eventType:event.type,
        intentId:null,refundId:null};
    const quarantine=(reason:NonNullable<StripeWebhookReceipt['reason']>)=>({...base,state:'QUARANTINED' as const,reason});

    if(event.livemode!==false) return quarantine('MODE_MISMATCH');
    if((event.account!==undefined && event.account!==mockAccount) || event.context!==undefined) {
        return quarantine('ACCOUNT_MISMATCH');
    }
    if(event.api_version!==Stripe.API_VERSION) return quarantine('API_VERSION_MISMATCH');

    if(!intentTypes.has(event.type) && !refundTypes.has(event.type)) {
        return {...base,state:'IGNORED',reason:null};
    }
    const object=event.data?.object as {object?:string;id?:unknown;payment_intent?:unknown;livemode?:unknown}|undefined;
    if(object?.livemode!==undefined && object.livemode!==false) return quarantine('MODE_MISMATCH');
    if(intentTypes.has(event.type) && object?.object==='payment_intent') {
        const intentId=matchingId(object.id,intentIdPattern);
        if(intentId) return {...base,intentId,state:'PENDING',reason:null};
    }
    if(refundTypes.has(event.type) && object?.object==='refund') {
        const refundId=matchingId(object.id,refundIdPattern);
        const intentId=matchingId(object.payment_intent,intentIdPattern);
        if(refundId && intentId) return {...base,intentId,refundId,state:'PENDING',reason:null};
    }
    return quarantine('OBJECT_MISMATCH');
}

@Controller(stripeWebhookPath)
export class StripeWebhookController {
    constructor(private readonly connection:TransactionalConnection) {}

    @Post()
    @HttpCode(200)
    async receive(@Req() req:Request) {
        const secret=endpointSecret();
        if(!secret) throw new NotFoundException();
        const signature=req.headers['stripe-signature'];
        // The SDK decodes the Buffer for signing. Reject variants its decoder would silently normalize.
        if(typeof signature!=='string' || !Buffer.isBuffer(req.body) || !isUtf8(req.body) ||
            req.body.subarray(0,utf8Bom.length).equals(utf8Bom)) {
            throw new BadRequestException(invalidMessage);
        }
        let event:Stripe.Event;
        try {
            event=Stripe.webhooks.constructEvent(req.body,signature,secret);
        } catch {
            throw new BadRequestException(invalidMessage);
        }
        const receipt=makeReceipt(event);
        try {
            // The unique key is also the concurrency guard. This statement commits before acknowledgement.
            await this.connection.getRepository(StripeWebhookReceipt).createQueryBuilder()
                .insert().values(receipt).orIgnore().execute();
        } catch {
            Logger.warn('Verified delivery could not be persisted','StripeWebhook');
            throw new ServiceUnavailableException('Webhook receipt temporarily unavailable');
        }
        return {received:true};
    }
}
