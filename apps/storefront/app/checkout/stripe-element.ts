import type {Stripe} from '@stripe/stripe-js';

export type StripeConfirmation={round:1;confirmationToken:string}|{round:2};
export type StripeConfirmationResult={status:string;clientSecret?:string|null};

export function attachPaymentElement(stripe:Stripe,target:HTMLElement,amount:number,onReady:()=>void) {
    if(!Number.isSafeInteger(amount) || amount<=0) throw Error('The quote is unavailable.');
    const elements=stripe.elements({
        mode:'payment',amount,currency:'usd',captureMethod:'manual',allowedPaymentMethodTypes:['card'],
    });
    const element=elements.create('payment');
    element.on('ready',onReady);
    element.mount(target);
    return {
        destroy:()=>element.destroy(),
        async submit(confirm:(input:StripeConfirmation)=>Promise<StripeConfirmationResult>) {
            const validation=await elements.submit();
            if(validation.error) throw Error('Review the payment details and try again.');
            const token=await stripe.createConfirmationToken({elements});
            if(token.error || !token.confirmationToken?.id) throw Error('Payment details could not be confirmed.');
            const first=await confirm({round:1,confirmationToken:token.confirmationToken.id});
            if(first.status!=='REQUIRES_ACTION') return first;
            if(!first.clientSecret) throw Error('Payment verification is unavailable.');
            const action=await stripe.handleNextAction({clientSecret:first.clientSecret});
            if(action.error) throw Error('Payment verification was interrupted. Check the payment status.');
            if(action.paymentIntent?.status!=='requires_confirmation') return first;
            return confirm({round:2});
        },
    };
}

export async function loadSandboxPaymentElement(publicKey:string,target:HTMLElement,amount:number,onReady:()=>void) {
    if(!/^pk_test_[A-Za-z0-9]+$/.test(publicKey)) throw Error('Test payment setup is unavailable.');
    const {loadStripe}=await import('@stripe/stripe-js/pure');
    const stripe=await loadStripe(publicKey);
    if(!stripe) throw Error('Payment details could not be loaded.');
    return attachPaymentElement(stripe,target,amount,onReady);
}
