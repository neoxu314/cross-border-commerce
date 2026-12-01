import {createHmac,timingSafeEqual} from 'node:crypto';

const ticketPattern=/^v1\.([A-Z]{3})\.([0-9]{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/;
export const quoteLifetimeMs=15*60*1000;

export function quoteDigest(key:Buffer,purpose:string,value:unknown) {
    return createHmac('sha256',key).update(JSON.stringify(['m1-checkout-quote',purpose,value])).digest('hex');
}

export function issueQuoteTicket(key:Buffer,currency:string,expiresAt:number,fingerprint:string) {
    const payload=`v1.${currency}.${expiresAt}.${fingerprint}`;
    return payload+'.'+quoteDigest(key,'ticket',payload);
}

export function readQuoteTicket(key:Buffer,ticket:string) {
    const parts=ticket.match(ticketPattern);
    if(!parts) return;
    const [,currency,expiry,fingerprint,signature]=parts;
    const expected=quoteDigest(key,'ticket',ticket.slice(0,-65));
    if(!timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(expected,'hex'))) return;
    return {currency,expiresAt:Number(expiry),fingerprint};
}
