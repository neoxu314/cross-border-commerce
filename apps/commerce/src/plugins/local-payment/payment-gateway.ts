import {Injectable} from '@nestjs/common';
import {type RequestContext} from '@vendure/core';
import {MockIntentProvider,type readMockConfirmation} from './mock-intent';
import {MockRefundProvider} from './mock-refund';
import {type IntentFact,LocalPaymentAttempt,LocalPaymentOperation} from './payment-records';
import {mockEnabled,sandboxEnabled} from './payment-runtime';
import {LocalRefundRequest,type RefundFact} from './refund-records';
import {StripeSandboxGateway} from './stripe-sandbox';

@Injectable()
export class PaymentGateway {
    constructor(
        private readonly mock:MockIntentProvider,
        private readonly sandbox:StripeSandboxGateway,
    ) {}

    operation(attempt:LocalPaymentAttempt,key:string):Promise<IntentFact|undefined> {
        if(mockEnabled()) return this.mock.operation(key);
        if(sandboxEnabled()) return this.sandbox.observeIntent(attempt).then(obs=>obs.operations.get(key));
        throw Error('Payment executor disabled');
    }

    current(attempt:LocalPaymentAttempt):Promise<IntentFact|undefined> {
        if(mockEnabled()) return this.mock.current(attempt.id);
        if(sandboxEnabled()) return this.sandbox.currentIntent(attempt);
        throw Error('Payment executor disabled');
    }

    observe(attempt:LocalPaymentAttempt) {
        if(mockEnabled()) return this.mock.observe(attempt);
        if(sandboxEnabled()) return this.sandbox.observeIntent(attempt);
        throw Error('Payment executor disabled');
    }

    notSubmitted(ctx:RequestContext,attempt:LocalPaymentAttempt,_key:string):Promise<boolean> {
        if(mockEnabled()) return this.mock.notSubmitted(ctx,attempt.id,_key);
        if(sandboxEnabled()) return Promise.resolve(false);
        throw Error('Payment executor disabled');
    }

    execute(
        attempt:LocalPaymentAttempt,
        operation:LocalPaymentOperation,
        credential?:ReturnType<typeof readMockConfirmation>,
        rawToken?:string|null,
    ):Promise<IntentFact|undefined> {
        if(mockEnabled()) return this.mock.execute(attempt,operation,credential);
        if(sandboxEnabled()) return this.sandbox.executeIntent(attempt,operation,rawToken ?? undefined);
        throw Error('Payment executor disabled');
    }
}

@Injectable()
export class RefundGateway {
    constructor(
        private readonly mock:MockRefundProvider,
        private readonly sandbox:StripeSandboxGateway,
    ) {}

    observe(request:LocalRefundRequest):Promise<RefundFact|null|undefined> {
        if(mockEnabled()) return this.mock.observe(request);
        if(sandboxEnabled()) return this.sandbox.observeRefund(request);
        throw Error('Refund executor disabled');
    }

    execute(request:LocalRefundRequest):Promise<RefundFact> {
        if(mockEnabled()) return this.mock.execute(request);
        if(sandboxEnabled()) return this.sandbox.executeRefund(request);
        throw Error('Refund executor disabled');
    }
}
