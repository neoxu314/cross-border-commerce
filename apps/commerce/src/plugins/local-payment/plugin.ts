import {Args,Mutation,Query,Resolver} from '@nestjs/graphql';
import {Allow,Ctx,Permission,PluginCommonModule,VendurePlugin,type RequestContext} from '@vendure/core';
import gql from 'graphql-tag';
import {LocalInventoryPlugin} from '../local-inventory/plugin';
import {MockIntentProvider} from './mock-intent';
import {LocalPaymentAttempt,LocalPaymentOperation,MockIntentEvent} from './payment-records';
import {LocalPaymentService} from './payment-service';
import {StripeWebhookController} from './stripe-webhook';
import {StripeWebhookReceipt} from './webhook-receipt';
import {NativePaymentProjection} from './native-payment';
import {LocalPaymentWorker} from './payment-worker';

type PaymentInput={action:'BEGIN'|'CONFIRM';quoteVersion?:string|null;attemptId?:string|null;
    round?:number|null;confirmationToken?:string|null};

@Resolver()
class LocalPaymentResolver {
    constructor(private readonly payment:LocalPaymentService) {}

    @Mutation()
    @Allow(Permission.Owner)
    localPayment(@Ctx() ctx:RequestContext,@Args('input') input:PaymentInput) {
        const {action,quoteVersion,attemptId,round,confirmationToken}=input;
        if(action==='BEGIN' && quoteVersion!=null && attemptId==null && round==null && confirmationToken==null) {
            return this.payment.begin(ctx,quoteVersion);
        }
        if(action==='CONFIRM' && quoteVersion==null && attemptId!=null && round!=null) {
            return this.payment.confirm(ctx,attemptId,round,confirmationToken);
        }
        return {status:'INVALID_REQUEST'};
    }

    @Query()
    @Allow(Permission.Owner)
    localPaymentStatus(@Ctx() ctx:RequestContext,@Args('attemptId') attemptId:string) {
        return this.payment.status(ctx,attemptId);
    }

    @Query()
    @Allow(Permission.Owner)
    localCheckoutPayment(@Ctx() ctx:RequestContext) {
        return this.payment.checkout(ctx);
    }

    @Mutation()
    @Allow(Permission.Owner)
    localCheckoutFixture(@Ctx() ctx:RequestContext,@Args('attemptId') attemptId:string,
        @Args('decision') decision:'authorize'|'action'|'decline'|'cancel'|'authenticate') {
        return this.payment.fixture(ctx,attemptId,decision);
    }
}

@VendurePlugin({
    imports:[PluginCommonModule,LocalInventoryPlugin],compatibility:'3.8.2',
    entities:[LocalPaymentAttempt,LocalPaymentOperation,MockIntentEvent,StripeWebhookReceipt],
    providers:[LocalPaymentService,MockIntentProvider,NativePaymentProjection,LocalPaymentWorker],
    controllers:[StripeWebhookController],
    shopApiExtensions:{resolvers:[LocalPaymentResolver],schema:gql`
        enum LocalPaymentAction { BEGIN CONFIRM }
        enum LocalPaymentStatus {
            PROCESSING READY REQUIRES_ACTION REQUIRES_CAPTURE DECLINED CANCELED REVIEW_REQUIRED SETTLED
            DISABLED NOT_AVAILABLE INVALID_REQUEST REVIEW_QUOTE NEW_CONFIRMATION_REQUIRED
        }
        input LocalPaymentInput {
            action: LocalPaymentAction!
            quoteVersion: String
            attemptId: String
            round: Int
            confirmationToken: String
        }
        type LocalPaymentResult {
            status: LocalPaymentStatus!
            attemptId: String
            quoteVersion: String
            amountMinor: String
            currency: CurrencyCode
            expiresAt: String
            nextRound: Int
            orderCode: String
            clientSecret: String
        }
        type LocalPaymentCheckoutQuote {
            itemsMinor: String!
            taxMinor: String!
            deliveryMinor: String!
            totalMinor: String!
            termsVersion: String!
            confirmedUntil: String!
        }
        type LocalPaymentCheckoutAttempt {
            status: LocalPaymentStatus!
            attemptId: String!
            quoteVersion: String!
            amountMinor: String!
            currency: CurrencyCode!
            expiresAt: String!
            nextRound: Int
            pendingAction: LocalPaymentAction
            pendingRound: Int
            quote: LocalPaymentCheckoutQuote!
        }
        type LocalCheckoutPayment {
            enabled: Boolean!
            attempt: LocalPaymentCheckoutAttempt
            recentOrderAttemptId: String
            sandboxPublishableKey: String
        }
        enum LocalCheckoutFixtureDecision { authorize action decline cancel authenticate }
        type LocalCheckoutFixtureResult { accepted: Boolean!, credential: String }
        extend type Mutation {localPayment(input: LocalPaymentInput!): LocalPaymentResult!}
        extend type Mutation {
            localCheckoutFixture(attemptId: String!, decision: LocalCheckoutFixtureDecision!): LocalCheckoutFixtureResult!
        }
        extend type Query {localPaymentStatus(attemptId: String!): LocalPaymentResult!}
        extend type Query {localCheckoutPayment: LocalCheckoutPayment!}
    `},
})
export class LocalPaymentPlugin {}
