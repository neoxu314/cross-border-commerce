import type {ID} from '@vendure/core';
import {Column,Entity,Index,JoinColumn,ManyToOne,PrimaryColumn} from 'typeorm';
import {OrderPriceSnapshot} from '../local-quote/order-price-snapshot';

export type ReleaseReason='CANCELLED'|'EXPIRED';

@Entity('inventory_hold')
@Index('IDX_inventory_hold_order', ['orderId'], {unique:true,where:'"releasedAt" IS NULL'})
@Index('IDX_inventory_hold_due', ['expiresAt'], {where:'"releasedAt" IS NULL'})
export class InventoryHold {
    @PrimaryColumn({type:'varchar',length:64,primaryKeyConstraintName:'PK_inventory_hold'})
    quoteVersion!:string;

    @ManyToOne(()=>OrderPriceSnapshot,{nullable:false})
    @JoinColumn({name:'quoteVersion',foreignKeyConstraintName:'FK_inventory_hold_snapshot'})
    snapshot!:OrderPriceSnapshot;

    @Column({type:'integer'})
    orderId!:ID;

    @Column({type:'integer'})
    sessionId!:ID;

    @Column({type:'integer'})
    allocationId!:ID;

    @Column({type:'timestamptz'})
    heldAt!:Date;

    @Column({type:'timestamptz'})
    expiresAt!:Date;

    @Column({type:'timestamptz',nullable:true})
    releasedAt!:Date|null;

    @Column({type:'varchar',length:12,nullable:true})
    releaseReason!:ReleaseReason|null;

    @Column({type:'integer',nullable:true})
    releaseId!:ID|null;
}
