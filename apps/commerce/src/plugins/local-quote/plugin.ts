import {Args,Mutation,Query,Resolver} from '@nestjs/graphql';
import {Allow,Ctx,Permission,PluginCommonModule,RequestContext,Transaction,VendurePlugin} from '@vendure/core';
import gql from 'graphql-tag';
import {LocalQuoteService} from './quote-service';
import {LocalQuoteConfirmationService} from './confirmation-service';
import {OrderPriceSnapshot} from './order-price-snapshot';

@Resolver()
class LocalQuoteResolver {
    constructor(private readonly confirmations:LocalQuoteConfirmationService) {}

    @Query()
    @Allow(Permission.Owner)
    @Transaction()
    localCheckoutQuote(@Ctx() ctx:RequestContext) {
        return this.confirmations.preview(ctx);
    }

    @Mutation()
    @Allow(Permission.Owner)
    @Transaction()
    confirmLocalCheckoutQuote(@Ctx() ctx:RequestContext,@Args('ticket') ticket:string) {
        return this.confirmations.confirm(ctx,ticket);
    }
}

@VendurePlugin({
    imports:[PluginCommonModule],compatibility:'3.8.2',
    providers:[LocalQuoteService,LocalQuoteConfirmationService],entities:[OrderPriceSnapshot],
    exports:[LocalQuoteConfirmationService],
    shopApiExtensions:{resolvers:[LocalQuoteResolver],schema:gql`
        enum LocalQuoteStatus { READY BLOCKED }
        enum LocalQuoteBlock {
            NO_CART ADDRESS_REQUIRED MARKET_CLOSED ITEM_UNAVAILABLE NO_ROUTE
            SELECT_DELIVERY UNKNOWN_TAX PRICE_UNAVAILABLE
        }
        type LocalCheckoutQuote {
            status: LocalQuoteStatus!
            reason: LocalQuoteBlock
            policyVersion: String!
            currency: CurrencyCode!
            itemsMinor: String
            taxMinor: String
            deliveryMinor: String
            totalMinor: String
            ticket: String
            expiresAt: String
            confirmedUntil: String
            confirmedQuoteVersion: String
            termsVersion: String
        }
        enum LocalQuoteConfirmationStatus { CONFIRMED REVIEW_QUOTE }
        type LocalQuoteConfirmation { status: LocalQuoteConfirmationStatus!, confirmedQuoteVersion: String }
        extend type Query {localCheckoutQuote: LocalCheckoutQuote!}
        extend type Mutation {confirmLocalCheckoutQuote(ticket: String!): LocalQuoteConfirmation!}
    `},
})
export class LocalQuotePlugin {}
