import {Column,Entity,Index,PrimaryColumn} from 'typeorm';

@Entity('stripe_webhook_receipt')
@Index('IDX_stripe_webhook_pending',['state','receivedAt'])
export class StripeWebhookReceipt {
    @PrimaryColumn({type:'varchar',length:12,primaryKeyConstraintName:'PK_stripe_webhook_receipt'})
    environment!:'local';

    @PrimaryColumn({type:'varchar',length:40,primaryKeyConstraintName:'PK_stripe_webhook_receipt'})
    account!:string;

    @PrimaryColumn({type:'varchar',length:128,primaryKeyConstraintName:'PK_stripe_webhook_receipt'})
    eventId!:string;

    @Column({type:'varchar',length:80})
    eventType!:string;

    @Column({type:'varchar',length:16})
    state!:'PENDING'|'QUARANTINED'|'IGNORED'|'PROCESSED';

    @Column({type:'varchar',length:32,nullable:true})
    reason!:'MODE_MISMATCH'|'ACCOUNT_MISMATCH'|'API_VERSION_MISMATCH'|'OBJECT_MISMATCH'|'PAYMENT_REVIEW'|'UNKNOWN_INTENT'|'REFUND_REVIEW'|'UNKNOWN_REFUND'|null;

    @Column({type:'varchar',length:128,nullable:true})
    intentId!:string|null;

    @Column({type:'varchar',length:128,nullable:true})
    refundId!:string|null;

    @Column({type:'timestamptz',default:()=> 'now()'})
    receivedAt!:Date;
}
