import {Query,Resolver} from '@nestjs/graphql';
import {ActiveOrderService,Allow,Ctx,Permission,PluginCommonModule,VendurePlugin,type RequestContext} from '@vendure/core';
import gql from 'graphql-tag';
import {guestCartAllowed} from './cart-scope';
import type {ContactFields} from './guest-checkout';

@Resolver()
class GuestCartResolver {
    constructor(private readonly orders:ActiveOrderService) {}

    @Query()
    @Allow(Permission.Owner)
    async guestContactSaved(@Ctx() ctx:RequestContext) {
        if (!guestCartAllowed(ctx)) return false;
        const order=await this.orders.getActiveOrder(ctx,undefined);
        return !!order?.active && !!(order.customFields as ContactFields).guestcontact;
    }
}

@VendurePlugin({
    imports:[PluginCommonModule],compatibility:'3.8.2',
    shopApiExtensions:{resolvers:[GuestCartResolver],schema:gql`
        extend type Query {guestContactSaved: Boolean!}
    `},
})
export class GuestCartPlugin {}
