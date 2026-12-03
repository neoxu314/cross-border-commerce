import {Args,Mutation,Query,Resolver} from '@nestjs/graphql';
import {Allow,Ctx,Permission,PluginCommonModule,VendurePlugin,type ID,type RequestContext} from '@vendure/core';
import gql from 'graphql-tag';
import {LocalInventoryPlugin} from '../local-inventory/plugin';
import {MockIntentProvider} from './mock-intent';
import {MockRefundEvent,MockRefundProvider} from './mock-refund';
import {PaymentGateway,RefundGateway} from './payment-gateway';
import {LocalPaymentAttempt,LocalPaymentOperation,MockIntentEvent} from './payment-records';
import {LocalPaymentService} from './payment-service';
import {LocalRefundCorrection,LocalRefundRequest,requestLocalRefund} from './refund-records';
import {LocalRefundService,type RequestLocalRefundInput} from './refund-service';
import {LocalRefundWorker} from './refund-worker';
import {StripeSandboxGateway} from './stripe-sandbox';
import {StripeWebhookController} from './stripe-webhook';
import {StripeWebhookReceipt} from './webhook-receipt';
import {NativePaymentProjection} from './native-payment';
import {LocalPaymentWorker} from './payment-worker';
import {TestOrderConfirmationSink} from './confirmation-sink';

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

@Resolver()
class LocalRefundResolver {
    constructor(private readonly refunds:LocalRefundService) {}

    @Query()
    @Allow(requestLocalRefund.Permission)
    localOrderRefunds(@Ctx() ctx:RequestContext,@Args('orderId') orderId:ID) {
        return this.refunds.orderSummary(ctx,orderId);
    }

    @Mutation()
    @Allow(requestLocalRefund.Permission)
    requestLocalRefund(@Ctx() ctx:RequestContext,@Args('input') input:RequestLocalRefundInput) {
        return this.refunds.requestRefund(ctx,input);
    }
}

@VendurePlugin({
    imports:[PluginCommonModule,LocalInventoryPlugin],compatibility:'3.8.2',
    entities:[
        LocalPaymentAttempt,LocalPaymentOperation,MockIntentEvent,StripeWebhookReceipt,
        LocalRefundRequest,LocalRefundCorrection,MockRefundEvent,
    ],
    providers:[
        LocalPaymentService,LocalRefundService,MockIntentProvider,MockRefundProvider,
        StripeSandboxGateway,PaymentGateway,RefundGateway,
        NativePaymentProjection,LocalPaymentWorker,LocalRefundWorker,TestOrderConfirmationSink,
    ],
    controllers:[StripeWebhookController],
    dashboard:'./dashboard/index.tsx',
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
    adminApiExtensions:{resolvers:[LocalRefundResolver],schema:gql`
        enum LocalRefundRequestState {
            PENDING SUBMITTED SETTLED FAILED REVIEW_REQUIRED
        }
        enum RequestLocalRefundStatus {
            CREATED EXISTING EXCEEDS_REFUNDABLE CONFLICT INVALID_REQUEST NOT_AVAILABLE DISABLED
        }
        type LocalRefundLineItem {
            orderLineId: ID!
            quantity: Int!
        }
        input LocalRefundLineInput {
            orderLineId: ID!
            quantity: Int!
        }
        input RequestLocalRefundInput {
            paymentId: ID!
            clientRequestId: String!
            amountMinor: Int!
            reason: String!
            shippingMinor: Int
            lines: [LocalRefundLineInput!]
        }
        type LocalRefundOrderLine {
            orderLineId: ID!
            sku: String!
            name: String!
            unitPriceWithTaxMinor: Int!
            placedQuantity: Int!
            refundedQuantity: Int!
            remainingQuantity: Int!
        }
        type LocalRefundCorrectionRecord {
            id: String!
            providerRefundId: String!
            previousStatus: String!
            observedStatus: String!
            reason: String!
            detectedAt: String!
        }
        type LocalRefundRequestRecord {
            id: String!
            clientRequestId: String!
            operationKey: String!
            refundId: ID!
            nativeState: String!
            state: LocalRefundRequestState!
            amountMinor: Int!
            shippingMinor: Int!
            reason: String!
            lines: [LocalRefundLineItem!]!
            providerRefundId: String
            providerStatus: String
            failureReason: String
            createdAt: String!
            corrections: [LocalRefundCorrectionRecord!]!
        }
        type LocalPaymentRefundSummary {
            paymentId: ID!
            intentId: String!
            currency: CurrencyCode!
            capturedMinor: Int!
            settledMinor: Int!
            pendingMinor: Int!
            refundableMinor: Int!
            requests: [LocalRefundRequestRecord!]!
        }
        type LocalOrderRefundSummary {
            enabled: Boolean!
            orderId: ID!
            orderCode: String!
            orderState: String!
            currency: CurrencyCode!
            shippingWithTaxMinor: Int!
            lines: [LocalRefundOrderLine!]!
            payments: [LocalPaymentRefundSummary!]!
        }
        type RequestLocalRefundResult {
            status: RequestLocalRefundStatus!
            message: String
            request: LocalRefundRequestRecord
            payment: LocalPaymentRefundSummary
        }
        extend type Query {
            localOrderRefunds(orderId: ID!): LocalOrderRefundSummary
        }
        extend type Mutation {
            requestLocalRefund(input: RequestLocalRefundInput!): RequestLocalRefundResult!
        }
    `},
})
export class LocalPaymentPlugin {}
