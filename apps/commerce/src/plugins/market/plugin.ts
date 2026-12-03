import {localCatalog} from '../../fixtures/m1-catalog';
import {Args,Query,Resolver} from '@nestjs/graphql';
import {Allow,Ctx,Permission,PluginCommonModule,RequestContext,VendurePlugin} from '@vendure/core';
import gql from 'graphql-tag';
import {evaluate,fixtureAccount,fixtureRoute,policyVersion} from './policy';

@Resolver()
class MarketResolver {
    @Query()
    @Allow(Permission.Public)
    marketPreview(@Ctx() ctx:RequestContext,@Args('market') market:string,@Args('currency') currency:string) {
        return evaluate({channel:ctx.channel.code,market,currency,sku:localCatalog(ctx.channel.code)?.sku??'',route:fixtureRoute,
            environment:process.env.APP_ENV ?? '',account:fixtureAccount,method:'card',version:policyVersion});
    }
}
@VendurePlugin({
    imports:[PluginCommonModule],compatibility:'3.8.2',
    shopApiExtensions:{resolvers:[MarketResolver],schema:gql`
        type MarketPreview {
            policyVersion: String!
            market: String!
            mode: String!
            quoteAllowed: Boolean!
            sandboxEligible: Boolean!
            paymentEnabled: Boolean!
            reason: String!
        }
        extend type Query { marketPreview(market: String!, currency: String!): MarketPreview! }
    `},
})
export class LocalMarketPlugin {}

