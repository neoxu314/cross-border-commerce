import {Args,Mutation,Resolver} from '@nestjs/graphql';
import {Allow,Ctx,Permission,PluginCommonModule,ScheduledTask,Transaction,VendurePlugin,type ID,type RequestContext} from '@vendure/core';
import gql from 'graphql-tag';
import {LocalQuotePlugin} from '../local-quote/plugin';
import {InventoryHold} from './inventory-hold';
import {InventoryHoldService} from './inventory-hold-service';
import {CartLineRemoval,PreserveStockHistory} from './cart-line-removal';

@Resolver()
class CartLineRemovalResolver {
    constructor(private readonly lines:CartLineRemoval) {}

    @Mutation()
    @Allow(Permission.Owner)
    @Transaction()
    removeLocalCartLine(@Ctx() ctx:RequestContext,@Args('orderLineId') lineId:ID) {
        return this.lines.remove(ctx,lineId);
    }
}

export const releaseExpiredInventory=new ScheduledTask({
    id:'release-expired-local-inventory',
    description:'Release expired unpaid inventory holds',
    schedule:'*/15 * * * * *',
    async execute({injector}) {
        return injector.get(InventoryHoldService).releaseExpired();
    },
});

@VendurePlugin({
    imports:[PluginCommonModule,LocalQuotePlugin],
    compatibility:'3.8.2',entities:[InventoryHold],providers:[InventoryHoldService,CartLineRemoval],
    exports:[InventoryHoldService],
    configuration:config=>{
        config.orderOptions.orderInterceptors.push(new PreserveStockHistory());
        return config;
    },
    shopApiExtensions:{resolvers:[CartLineRemovalResolver],schema:gql`
        extend type Mutation {removeLocalCartLine(orderLineId: ID!): RemoveOrderItemsResult!}
    `},
})
export class LocalInventoryPlugin {}
