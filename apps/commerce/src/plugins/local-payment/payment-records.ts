import {Payment,type ID} from '@vendure/core';
import {Column,Entity,Index,JoinColumn,ManyToOne,PrimaryColumn} from 'typeorm';
import {InventoryHold} from '../local-inventory/inventory-hold';

export type AttemptState='PROCESSING'|'READY'|'REQUIRES_ACTION'|'REQUIRES_CAPTURE'|'DECLINED'|'CANCELED'|'REVIEW_REQUIRED'|'SETTLED';
export type OperationKind='CREATE'|'CONFIRM'|'CAPTURE'|'CANCEL';
export type IntentStatus='requires_payment_method'|'requires_action'|'requires_confirmation'|'requires_capture'|'processing'|'canceled'|'succeeded';
export interface IntentFact {
    id:string;
    attemptId:string;
    amount:number;
    currency:'usd';
    livemode:false;
    account:string;
    confirmation_method:'manual';
    capture_method:'manual';
    payment_method_types:['card'];
    status:IntentStatus;
    amount_capturable?:number;
    amount_received?:number;
}

@Entity('local_payment_attempt')
@Index('IDX_local_payment_active',['orderId'],{unique:true,where:'"closedAt" IS NULL'})
@Index('IDX_local_payment_quote',['quoteVersion'],{unique:true})
@Index('IDX_local_payment_intent',['environment','account','intentId'],{unique:true})
@Index('IDX_local_payment_native',['paymentId'],{unique:true})
@Index('IDX_local_payment_reconcile',['reconcileAfter'],{where:'"closedAt" IS NULL AND "reconcileAfter" IS NOT NULL'})
export class LocalPaymentAttempt {
    @PrimaryColumn({type:'uuid',primaryKeyConstraintName:'PK_local_payment_attempt'})
    id!:string;

    @Column({type:'varchar',length:64})
    quoteVersion!:string;

    @ManyToOne(()=>InventoryHold,{nullable:false})
    @JoinColumn({name:'quoteVersion',foreignKeyConstraintName:'FK_local_payment_hold'})
    hold!:InventoryHold;

    @Column({type:'integer'})
    orderId!:ID;

    @Column({type:'integer'})
    sessionId!:ID;

    @Column({type:'varchar',length:32})
    channel!:string;

    @Column({type:'varchar',length:12})
    environment!:'local';

    @Column({type:'varchar',length:40})
    account!:string;

    @Column({type:'varchar',length:3})
    currency!:'USD';

    @Column({type:'integer'})
    amountMinor!:number;

    @Column({type:'varchar',length:20})
    state!:AttemptState;

    @Column({type:'varchar',length:64,nullable:true})
    intentId!:string|null;

    @Column({type:'integer',nullable:true})
    paymentId!:ID|null;

    @ManyToOne(()=>Payment,{nullable:true})
    @JoinColumn({name:'paymentId',foreignKeyConstraintName:'FK_local_payment_native'})
    payment!:Payment|null;

    @Column({type:'timestamptz',nullable:true,default:()=> 'now()'})
    reconcileAfter!:Date|null;

    @Column({type:'timestamptz'})
    createdAt!:Date;

    @Column({type:'timestamptz'})
    expiresAt!:Date;

    @Column({type:'timestamptz',nullable:true})
    closedAt!:Date|null;
}

export function matchesIntent(attempt:LocalPaymentAttempt,fact:IntentFact) {
    return fact.attemptId===attempt.id && fact.id===(attempt.intentId??'mock_pi_'+attempt.id) &&
        fact.amount===attempt.amountMinor && fact.currency==='usd' && fact.account===attempt.account &&
        fact.livemode===false && fact.confirmation_method==='manual' && fact.capture_method==='manual' &&
        Array.isArray(fact.payment_method_types) && fact.payment_method_types.length===1 && fact.payment_method_types[0]==='card';
}

export function paymentOperationKey(attemptId:string,kind:OperationKind,round:number) {
    return `m1-${attemptId}-${kind}-${round}`;
}

@Entity('local_payment_operation')
@Index('IDX_local_payment_round',['attemptId','kind','round'],{unique:true})
export class LocalPaymentOperation {
    @PrimaryColumn({type:'varchar',length:64,primaryKeyConstraintName:'PK_local_payment_operation'})
    key!:string;

    @Column({type:'uuid'})
    attemptId!:string;

    @ManyToOne(()=>LocalPaymentAttempt,{nullable:false})
    @JoinColumn({name:'attemptId',foreignKeyConstraintName:'FK_local_payment_operation_attempt'})
    attempt!:LocalPaymentAttempt;

    @Column({type:'varchar',length:8})
    kind!:OperationKind;

    @Column({type:'integer'})
    round!:number;

    @Column({type:'varchar',length:64,nullable:true})
    credentialDigest!:string|null;

    @Column({type:'timestamptz',nullable:true})
    credentialExpiresAt!:Date|null;

    @Column({type:'timestamptz'})
    createdAt!:Date;

    @Column({type:'timestamptz',nullable:true})
    completedAt!:Date|null;
}

@Entity('local_mock_intent_event')
@Index('IDX_local_mock_intent_sequence',['attemptId','sequence'],{unique:true})
export class MockIntentEvent {
    @PrimaryColumn({type:'varchar',length:64,primaryKeyConstraintName:'PK_local_mock_intent_event'})
    key!:string;

    @Column({type:'uuid'})
    attemptId!:string;

    @Column({type:'integer'})
    sequence!:number;

    @Column({type:'jsonb'})
    result!:IntentFact;
}
