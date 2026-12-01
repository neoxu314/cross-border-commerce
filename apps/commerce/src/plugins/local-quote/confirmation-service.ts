import {Injectable} from '@nestjs/common';
import {isDeepStrictEqual} from 'node:util';
import {TransactionalConnection,type RequestContext} from '@vendure/core';
import {Between} from 'typeorm';
import {OrderPriceSnapshot,type ReadyQuote} from './order-price-snapshot';
import {issueQuoteTicket,quoteDigest,quoteLifetimeMs,readQuoteTicket} from './quote-proof';
import {LocalQuoteService} from './quote-service';

const addressKeys=['fullName','company','streetLine1','streetLine2','city','province','postalCode','countryCode','phoneNumber'] as const;
const refresh={status:'REVIEW_QUOTE'};

@Injectable()
export class LocalQuoteConfirmationService {
    private readonly key=Buffer.from(process.env.GUEST_CONTACT_KEY??'','hex');

    constructor(private readonly quotes:LocalQuoteService,private readonly connection:TransactionalConnection) {
        if(this.key.length!==32) throw Error('Missing local quote signing key');
    }

    async preview(ctx:RequestContext) {
        const quote=await this.quotes.preview(ctx);
        const {status,reason,currency,policyVersion,itemsMinor,taxMinor,deliveryMinor,totalMinor}=quote;
        const publicQuote={status,reason,currency,policyVersion,itemsMinor,taxMinor,deliveryMinor,totalMinor};
        if(quote.status!=='READY') return publicQuote;

        const fingerprint=this.identity(ctx,quote).fingerprint;
        const now=Date.now();
        if(now>=quote.validUntil) return {...publicQuote,status:'BLOCKED',reason:'MARKET_CLOSED',
            itemsMinor:null,taxMinor:null,deliveryMinor:null,totalMinor:null};
        const saved=await this.current(ctx,quote,fingerprint,now);
        if(saved) return {...publicQuote,termsVersion:quote.basis.termsVersion,
            confirmedUntil:saved.expiresAt.toISOString(),confirmedQuoteVersion:saved.quoteVersion};

        const expiresAt=Math.min(now+quoteLifetimeMs,quote.validUntil);
        return {...publicQuote,termsVersion:quote.basis.termsVersion,expiresAt:new Date(expiresAt).toISOString(),
            ticket:issueQuoteTicket(this.key,currency,expiresAt,fingerprint)};
    }

    async confirm(ctx:RequestContext,ticket:string) {
        const submitted=readQuoteTicket(this.key,ticket);
        if(!submitted || submitted.currency!=='USD' || submitted.expiresAt<=Date.now()) return refresh;

        const quote=await this.quotes.preview(ctx);
        const now=Date.now();
        if(quote.status!=='READY' || submitted.currency!==quote.currency ||
            submitted.expiresAt<=now || submitted.expiresAt>Math.min(now+quoteLifetimeMs,quote.validUntil)) return refresh;
        const {addressDigest,fingerprint}=this.identity(ctx,quote);
        if(submitted.fingerprint!==fingerprint) return refresh;

        const saved=await this.current(ctx,quote,fingerprint,now);
        const confirmedQuoteVersion=saved?.quoteVersion??quoteDigest(this.key,'stored-version',ticket);
        if(!saved) {
            await this.connection.getRepository(ctx,OrderPriceSnapshot).insert({
                quoteVersion:confirmedQuoteVersion,
                orderId:quote.orderId,revision:quote.revision,addressDigest,fingerprint,basis:quote.basis,
                confirmedAt:new Date(now),expiresAt:new Date(submitted.expiresAt),
            });
        }
        return {status:'CONFIRMED',confirmedQuoteVersion};
    }

    async revalidate(ctx:RequestContext,version:string) {
        const quote=await this.quotes.preview(ctx);
        if(quote.status!=='READY') return {snapshot:null,unavailable:quote.reason==='ITEM_UNAVAILABLE'};
        const {fingerprint}=this.identity(ctx,quote);
        const saved=await this.current(ctx,quote,fingerprint,Date.now());
        return {snapshot:saved?.quoteVersion===version?saved:null,unavailable:false};
    }

    async matchesAllocation(ctx:RequestContext,snapshot:OrderPriceSnapshot,authorized=false) {
        const quote=await this.quotes.afterAllocation(ctx,snapshot.orderId,authorized);
        return quote.status==='READY' && snapshot.expiresAt.getTime()>Date.now() &&
            snapshot.expiresAt.getTime()<=quote.validUntil &&
            snapshot.addressDigest===this.identity(ctx,quote).addressDigest && isDeepStrictEqual(snapshot.basis,quote.basis);
    }

    private identity(ctx:RequestContext,quote:ReadyQuote) {
        const scope=[quote.basis.environment,quote.basis.channel,String(quote.orderId)];
        const address=addressKeys.map(key=>quote.address[key]?.normalize('NFC').trim()??'');
        const addressDigest=quoteDigest(this.key,'address',[scope,address]);
        const fingerprint=quoteDigest(this.key,'revision',[
            scope,String(ctx.session?.id),quote.revision,addressDigest,quote.basis,
        ]);
        return {addressDigest,fingerprint};
    }

    private current(ctx:RequestContext,quote:ReadyQuote,fingerprint:string,now:number) {
        return this.connection.getRepository(ctx,OrderPriceSnapshot).findOneBy({
            orderId:quote.orderId,fingerprint,expiresAt:Between(new Date(now+1),new Date(quote.validUntil)),
        });
    }
}
