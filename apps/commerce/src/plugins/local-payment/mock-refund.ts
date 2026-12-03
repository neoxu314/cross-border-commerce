import {Injectable} from '@nestjs/common';
import {TransactionalConnection,type RequestContext} from '@vendure/core';
import {Column,Entity,Index,MoreThanOrEqual,PrimaryColumn} from 'typeorm';
import {mockAccount,mockEnabled} from './mock-intent';
import {LocalRefundRequest,type ProviderRefundStatus,type RefundFact,refundOperationKey} from './refund-records';

export interface MockRefundDirective {
    mode:'pending'|'requires_action'|'failed'|'canceled'|'fail_after_create'|'wrong_amount'|'wrong_currency';
    failureReason?:string;
}

@Entity('local_mock_refund_event')
@Index('IDX_local_mock_refund_sequence',['requestId','sequence'],{unique:true})
export class MockRefundEvent {
    @PrimaryColumn({type:'varchar',length:80,primaryKeyConstraintName:'PK_local_mock_refund_event'})
    key!:string;

    @Column({type:'uuid'})
    requestId!:string;

    @Column({type:'integer'})
    sequence!:number;

    @Column({type:'jsonb'})
    result!:RefundFact|MockRefundDirective;
}

@Injectable()
export class MockRefundProvider {
    constructor(private readonly connection:TransactionalConnection) {}

    async observe(request:LocalRefundRequest):Promise<RefundFact|undefined> {
        return this.connection.withTransaction(async ctx=>{
            const events=await this.lock(ctx,request.id);
            const latest=await events.findOne({
                where:{requestId:request.id,sequence:MoreThanOrEqual(0)},
                order:{sequence:'DESC'},
            });
            return latest?.result as RefundFact|undefined;
        });
    }

    async execute(request:LocalRefundRequest):Promise<RefundFact> {
        if(!mockEnabled()) throw Error('Local refund fixture disabled');
        if(request.environment!=='local' || request.account!==mockAccount ||
            request.currency!=='USD' || request.operationKey!==refundOperationKey(request.id)) {
            throw Error('Invalid local refund request scope');
        }
        const outcome=await this.connection.withTransaction(async ctx=>{
            const events=await this.lock(ctx,request.id);
            const replay=await events.findOneBy({key:request.operationKey});
            if(replay) return {fact:replay.result as RefundFact,failAfter:false};

            const directiveRow=await events.findOneBy({requestId:request.id,sequence:-1});
            const directive=directiveRow?.result as MockRefundDirective|undefined;
            const providerRefundId='re_mock'+request.id.replace(/-/g,'');
            let status:ProviderRefundStatus='succeeded';
            let failureReason:string|null=null;
            let amount=request.amountMinor;
            let currency:RefundFact['currency']='usd';

            if(directive?.mode==='pending') status='pending';
            else if(directive?.mode==='requires_action') status='requires_action';
            else if(directive?.mode==='failed') {
                status='failed';
                failureReason=directive.failureReason ?? 'insufficient_funds';
            } else if(directive?.mode==='canceled') {
                status='canceled';
                failureReason=directive.failureReason ?? 'canceled';
            } else if(directive?.mode==='wrong_amount') {
                amount=request.amountMinor+1;
            } else if(directive?.mode==='wrong_currency') {
                currency='eur' as unknown as 'usd';
            }

            const fact:RefundFact={
                id:providerRefundId,
                object:'refund',
                payment_intent:request.intentId,
                amount,
                currency,
                livemode:false,
                account:mockAccount,
                status,
                failure_reason:failureReason,
                metadata:{
                    localRefundRequestId:request.id,
                    operationKey:request.operationKey,
                },
            };
            await events.insert({key:request.operationKey,requestId:request.id,sequence:0,result:fact});
            return {fact,failAfter:directive?.mode==='fail_after_create'};
        });
        if(outcome.failAfter) {
            throw Error('Simulated timeout after provider refund creation');
        }
        return outcome.fact;
    }

    // Test harness seam for asynchronous provider status transitions. No GraphQL resolver calls it.
    async advance(requestId:string,status:ProviderRefundStatus,failureReason:string|null=null):Promise<RefundFact|undefined> {
        if(!mockEnabled()) throw Error('Local refund fixture disabled');
        return this.connection.withTransaction(async ctx=>{
            const events=await this.lock(ctx,requestId);
            const latest=await events.findOne({
                where:{requestId,sequence:MoreThanOrEqual(0)},
                order:{sequence:'DESC'},
            });
            if(!latest) return undefined;
            const nextSequence=latest.sequence+1;
            const nextFact:RefundFact={
                ...(latest.result as RefundFact),
                status,
                failure_reason:failureReason,
            };
            await events.insert({
                key:'mock-refund-advance-'+requestId+'-'+nextSequence,
                requestId,
                sequence:nextSequence,
                result:nextFact,
            });
            return nextFact;
        });
    }

    private async lock(ctx:RequestContext,requestId:string) {
        const events=this.connection.getRepository(ctx,MockRefundEvent);
        await events.query('SELECT pg_advisory_xact_lock(hashtext($1))',['local-mock-refund:'+requestId]);
        return events;
    }
}
