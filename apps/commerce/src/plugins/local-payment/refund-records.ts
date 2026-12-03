import {Payment,PermissionDefinition,Refund,type ID} from '@vendure/core';
import {createHash,createHmac} from 'node:crypto';
import {Column,Entity,Index,JoinColumn,ManyToOne,PrimaryColumn} from 'typeorm';
import {LocalPaymentAttempt} from './payment-records';

export const requestLocalRefund=new PermissionDefinition({
    name:'RequestLocalRefund',
    description:'Create and view controlled local refund requests in assigned channels',
});

export function refundOperatorPassword(site:'A'|'B'):string {
    const name='OPERATOR_'+site;
    const value=process.env[name];
    if(!value || !/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid local setting '+name);
    return createHmac('sha256',value).update('local-refund-operator-'+site).digest('hex');
}

export type LocalRefundState='PENDING'|'SUBMITTED'|'SETTLED'|'FAILED'|'REVIEW_REQUIRED';
export type LocalRefundLine={orderLineId:string; quantity:number};
export type ProviderRefundStatus='pending'|'requires_action'|'succeeded'|'failed'|'canceled';
export interface RefundFact {
    id:string;
    object:'refund';
    payment_intent:string;
    amount:number;
    currency:'usd';
    livemode:false;
    account:string;
    status:ProviderRefundStatus;
    failure_reason:string|null;
    metadata:{localRefundRequestId:string; operationKey:string};
}

const refundIdPattern=/^re_[A-Za-z0-9]{1,125}$/;
const validProviderRefundStatuses=new Set<ProviderRefundStatus>([
    'pending','requires_action','succeeded','failed','canceled',
]);

@Entity('local_refund_request')
@Index('IDX_local_refund_client',['paymentId','clientRequestId'],{unique:true})
@Index('IDX_local_refund_operation',['operationKey'],{unique:true})
@Index('IDX_local_refund_native',['refundId'],{unique:true})
@Index('IDX_local_refund_provider',['environment','account','providerRefundId'],{unique:true,where:'"providerRefundId" IS NOT NULL'})
@Index('IDX_local_refund_reconcile',['reconcileAfter'],{where:'"closedAt" IS NULL AND "reconcileAfter" IS NOT NULL'})
export class LocalRefundRequest {
    @PrimaryColumn({type:'uuid',primaryKeyConstraintName:'PK_local_refund_request'})
    id!:string;

    @Column({type:'varchar',length:64})
    clientRequestId!:string;

    @Column({type:'varchar',length:80})
    operationKey!:string;

    @Column({type:'uuid'})
    attemptId!:string;

    @ManyToOne(()=>LocalPaymentAttempt,{nullable:false})
    @JoinColumn({name:'attemptId',foreignKeyConstraintName:'FK_local_refund_attempt'})
    attempt!:LocalPaymentAttempt;

    @Column({type:'integer'})
    orderId!:ID;

    @Column({type:'integer'})
    paymentId!:ID;

    @ManyToOne(()=>Payment,{nullable:false})
    @JoinColumn({name:'paymentId',foreignKeyConstraintName:'FK_local_refund_payment'})
    payment!:Payment;

    @Column({type:'integer'})
    refundId!:ID;

    @ManyToOne(()=>Refund,{nullable:false})
    @JoinColumn({name:'refundId',foreignKeyConstraintName:'FK_local_refund_native'})
    refund!:Refund;

    @Column({type:'varchar',length:32})
    channel!:string;

    @Column({type:'varchar',length:12})
    environment!:'local';

    @Column({type:'varchar',length:40})
    account!:string;

    @Column({type:'varchar',length:3})
    currency!:'USD';

    @Column({type:'varchar',length:64})
    intentId!:string;

    @Column({type:'integer'})
    amountMinor!:number;

    @Column({type:'integer'})
    shippingMinor!:number;

    @Column({type:'varchar',length:200})
    reason!:string;

    @Column({type:'jsonb'})
    lines!:LocalRefundLine[];

    @Column({type:'varchar',length:64})
    requestDigest!:string;

    @Column({type:'varchar',length:20})
    state!:LocalRefundState;

    @Column({type:'varchar',length:128,nullable:true})
    providerRefundId!:string|null;

    @Column({type:'varchar',length:32,nullable:true})
    providerStatus!:string|null;

    @Column({type:'varchar',length:200,nullable:true})
    failureReason!:string|null;

    @Column({type:'integer'})
    requestedByUserId!:ID;

    @Column({type:'timestamptz'})
    createdAt!:Date;

    @Column({type:'timestamptz'})
    updatedAt!:Date;

    @Column({type:'timestamptz',nullable:true})
    reconcileAfter!:Date|null;

    @Column({type:'timestamptz',nullable:true})
    closedAt!:Date|null;
}

export function refundOperationKey(requestId:string):string {
    return 'm1-refund-'+requestId;
}

export function normalizeRefundLines(
    lines?:ReadonlyArray<{orderLineId:ID; quantity:number}>|null,
):LocalRefundLine[] {
    if(!lines || !lines.length) return [];
    const seen=new Set<string>();
    const normalized:LocalRefundLine[]=[];
    for(const line of lines) {
        const orderLineId=String(line.orderLineId ?? '').trim();
        if(!orderLineId) throw Error('Order line id is required');
        if(seen.has(orderLineId)) throw Error('Duplicate order line in refund request');
        if(!Number.isSafeInteger(line.quantity) || line.quantity<=0) throw Error('Refund line quantity must be a positive integer');
        seen.add(orderLineId);
        normalized.push({orderLineId,quantity:line.quantity});
    }
    normalized.sort((a,b)=>a.orderLineId.localeCompare(b.orderLineId));
    return normalized;
}

export function buildRefundRequestDigest(params:{
    orderId:ID;
    paymentId:ID;
    amountMinor:number;
    currency:'USD';
    shippingMinor:number;
    reason:string;
    lines:ReadonlyArray<LocalRefundLine>;
}):string {
    return createHash('sha256').update(JSON.stringify([
        'local-refund-v1',
        String(params.orderId),
        String(params.paymentId),
        params.amountMinor,
        params.currency,
        params.shippingMinor,
        params.reason,
        params.lines,
    ])).digest('hex');
}

export function computeRefundCapacity(
    capturedMinor:number,
    nativeRefunds:ReadonlyArray<{id:ID; state:string; total:number}>,
    requests:ReadonlyArray<{id:string; refundId:ID; amountMinor:number; state:LocalRefundState}>,
) {
    if(!Number.isSafeInteger(capturedMinor) || capturedMinor<=0) {
        throw Error('Captured amount must be a positive safe integer');
    }
    let settledMinor=0;
    let pendingMinor=0;
    const countedNative=new Map<string,number>();
    for(const refund of nativeRefunds) {
        if(!Number.isSafeInteger(refund.total) || refund.total<0) {
            throw Error('Invalid native refund amount');
        }
        if(refund.state==='Settled') {
            settledMinor+=refund.total;
            countedNative.set(String(refund.id),refund.total);
        } else if(refund.state!=='Failed') {
            pendingMinor+=refund.total;
            countedNative.set(String(refund.id),refund.total);
        }
    }
    for(const req of requests) {
        if(!Number.isSafeInteger(req.amountMinor) || req.amountMinor<=0) {
            throw Error('Invalid refund request amount');
        }
        const nativeAmount=countedNative.get(String(req.refundId));
        if(nativeAmount!==undefined) {
            if(nativeAmount!==req.amountMinor) {
                throw Error('Linked native refund amount mismatch for request '+req.id);
            }
            continue;
        }
        if(req.state==='PENDING' || req.state==='SUBMITTED' || req.state==='REVIEW_REQUIRED') {
            pendingMinor+=req.amountMinor;
        }
    }
    const refundableMinor=capturedMinor-settledMinor-pendingMinor;
    if(refundableMinor<0) {
        throw Error('Refund capacity over-allocated');
    }
    return {capturedMinor,settledMinor,pendingMinor,refundableMinor};
}

export function parseUsdMinor(value:string):number|null {
    const trimmed=value.trim();
    const match=/^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
    if(!match) return null;
    const whole=Number(match[1]);
    const cents=Number((match[2] ?? '').padEnd(2,'0'));
    const total=whole*100+cents;
    if(!Number.isSafeInteger(total) || total<0 || total>2147483647) return null;
    return total;
}

export function matchesRefundFact(
    request:Pick<LocalRefundRequest,'id'|'operationKey'|'intentId'|'amountMinor'|'account'|'providerRefundId'>,
    fact:RefundFact,
):boolean {
    return fact.object==='refund' &&
        refundIdPattern.test(fact.id) &&
        (request.providerRefundId==null || fact.id===request.providerRefundId) &&
        fact.payment_intent===request.intentId &&
        fact.amount===request.amountMinor &&
        fact.currency==='usd' &&
        fact.livemode===false &&
        fact.account===request.account &&
        fact.metadata?.localRefundRequestId===request.id &&
        fact.metadata?.operationKey===request.operationKey &&
        validProviderRefundStatuses.has(fact.status);
}

@Entity('local_refund_correction')
@Index('IDX_local_refund_correction_event',['requestId','providerRefundId','observedStatus'],{unique:true})
export class LocalRefundCorrection {
    @PrimaryColumn({type:'uuid',primaryKeyConstraintName:'PK_local_refund_correction'})
    id!:string;

    @Column({type:'uuid'})
    requestId!:string;

    @ManyToOne(()=>LocalRefundRequest,{nullable:false})
    @JoinColumn({name:'requestId',foreignKeyConstraintName:'FK_local_refund_correction_request'})
    request!:LocalRefundRequest;

    @Column({type:'integer'})
    refundId!:ID;

    @ManyToOne(()=>Refund,{nullable:false})
    @JoinColumn({name:'refundId',foreignKeyConstraintName:'FK_local_refund_correction_native'})
    refund!:Refund;

    @Column({type:'integer'})
    paymentId!:ID;

    @Column({type:'integer'})
    orderId!:ID;

    @Column({type:'varchar',length:128})
    providerRefundId!:string;

    @Column({type:'varchar',length:32})
    previousStatus!:string;

    @Column({type:'varchar',length:32})
    observedStatus!:string;

    @Column({type:'varchar',length:200})
    reason!:string;

    @Column({type:'timestamptz'})
    detectedAt!:Date;
}
