import {Order,type ID} from '@vendure/core';
import {Column,Entity,Index,JoinColumn,ManyToOne,PrimaryColumn} from 'typeorm';
import type {LocalQuoteService} from './quote-service';

export type ReadyQuote=Extract<Awaited<ReturnType<LocalQuoteService['preview']>>,{status:'READY'}>;

@Entity('order_price_snapshot')
@Index('IDX_price_snapshot_cart', ['orderId','fingerprint','expiresAt'])
export class OrderPriceSnapshot {
    @PrimaryColumn({type:'varchar',length:64,primaryKeyConstraintName:'PK_order_price_snapshot'})
    quoteVersion!:string;

    @Column({type:'integer'})
    orderId!:ID;

    @ManyToOne(()=>Order,{nullable:false})
    @JoinColumn({name:'orderId',foreignKeyConstraintName:'FK_price_snapshot_order'})
    order!:Order;

    @Column({type:'varchar',length:32})
    revision!:string;

    @Column({type:'varchar',length:64})
    fingerprint!:string;

    @Column({type:'varchar',length:64})
    addressDigest!:string;

    @Column({type:'jsonb'})
    basis!:ReadyQuote['basis'];

    @Column({type:'timestamptz'})
    confirmedAt!:Date;

    @Column({type:'timestamptz'})
    expiresAt!:Date;
}
