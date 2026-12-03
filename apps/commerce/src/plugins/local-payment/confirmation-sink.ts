import {Injectable,type OnApplicationBootstrap} from '@nestjs/common';
import {EventBus,Logger,OrderStateTransitionEvent,TransactionalConnection} from '@vendure/core';
import {mkdir,writeFile} from 'node:fs/promises';
import {localCatalog} from '../../fixtures/m1-catalog';
import {readGuestContact} from '../guest-cart/guest-checkout';
import {LocalPaymentAttempt} from './payment-records';
import {activePaymentAccount,paymentEnabled} from './payment-runtime';

const directory='/tmp/commerce-test-mail';

@Injectable()
export class TestOrderConfirmationSink implements OnApplicationBootstrap {
    constructor(private readonly events:EventBus,private readonly connection:TransactionalConnection) {}

    onApplicationBootstrap() {
        const port=process.env.LOCAL_TEST_MAIL_PORT;
        if(!port || !paymentEnabled()) return;
        this.events.ofType(OrderStateTransitionEvent).subscribe(event=>{
            if(event.toState==='PaymentSettled') {
                void this.record(event,port).catch(()=>Logger.warn('Could not record local order confirmation','TestOrderConfirmationSink'));
            }
        });
    }

    private async record({ctx,order}:OrderStateTransitionEvent,port:string) {
        const site=localCatalog(ctx.channel.code);
        if(!site || !/^[A-Z0-9]+$/.test(order.code)) return;
        const attempt=await this.connection.getRepository(ctx,LocalPaymentAttempt).findOneBy({
            orderId:order.id,channel:site.channel,environment:'local',account:activePaymentAccount(),state:'SETTLED',
        });
        if(!attempt || attempt.currency!==site.currency) return;
        const recipient=readGuestContact(order,site.channel,Buffer.from(process.env.GUEST_CONTACT_KEY??'','hex'));
        if(!/^[a-z0-9._+-]+@example\.invalid$/.test(recipient)) return;
        const returnUrl=new URL('/checkout/result/'+attempt.id,'http://'+site.host+':'+port);
        const amount=new Intl.NumberFormat('en-US',{style:'currency',currency:attempt.currency}).format(attempt.amountMinor/100);
        const message=[
            'From: '+site.brand+' <orders@example.invalid>', 'To: '+recipient,
            'Subject: Order confirmed at '+site.brand, 'Content-Type: text/plain; charset=UTF-8', '',
            'Order '+order.code, 'Total paid: '+amount+' '+attempt.currency, returnUrl.href, '',
        ].join('\r\n');
        await mkdir(directory,{recursive:true,mode:0o700});
        await writeFile(directory+'/'+attempt.id+'.eml',message,{flag:'wx',mode:0o600}).catch((error:NodeJS.ErrnoException)=>{
            if(error.code!=='EEXIST') throw error;
        });
    }
}
