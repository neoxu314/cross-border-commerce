import {CartAddDocument,CartAddressDocument,CartQuantityDocument,CartRemoveDocument,CartRouteDocument,
    ConfirmLocalCheckoutQuoteDocument,GuestContactDocument} from '../../packages/contracts/shop/generated.ts';
import {shop} from './shop.mjs';
import {readBody} from './body.mjs';

const invalid='invalid';
const id=value=>/^[0-9]{1,15}$/.test(value??'');
const qty=value=>/^[1-9][0-9]{0,2}$/.test(value??'');
const field=(form,key)=>form.get(key)?.trim()??'';

export async function postCart(site,req,token) {
    const contentType=req.headers['content-type']??'';
    if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(contentType)) return {status:invalid,token};
    const body=await readBody(req);
    if(body===undefined) return {status:invalid,token};
    const form=new URLSearchParams(body);
    const action=field(form,'action');
    const variant=field(form,'variant');
    const line=field(form,'line');
    const method=field(form,'method');
    const quantity=field(form,'quantity');

    let query,variables;
    switch(action) {
    case 'add':
        if(!id(variant)||!qty(quantity)) return {status:invalid,token};
        query=CartAddDocument;
        variables={variant,quantity:Number(quantity)};
        break;
    case 'quantity':
        if(!id(line)||!qty(quantity)) return {status:invalid,token};
        query=CartQuantityDocument;
        variables={line,quantity:Number(quantity)};
        break;
    case 'remove':
        if(!id(line)) return {status:invalid,token};
        query=CartRemoveDocument;
        variables={line};
        break;
    case 'contact': {
        const email=field(form,'email').toLowerCase();
        if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return {status:invalid,token};
        query=GuestContactDocument;
        variables={input:{firstName:'Guest',lastName:'Checkout',emailAddress:email}};
        break;
    }
    case 'address': {
        const input=Object.fromEntries(['fullName','streetLine1','city','province','postalCode'].map(key=>[key,field(form,key)]));
        if(Object.values(input).some(value=>!value||value.length>140)||!/^\d{5}(?:-\d{4})?$/.test(input.postalCode)) {
            return {status:invalid,token};
        }
        query=CartAddressDocument;
        variables={input:{...input,countryCode:'US'}};
        break;
    }
    case 'route':
        if(!id(method)) return {status:invalid,token};
        query=CartRouteDocument;
        variables={methods:[method]};
        break;
    case 'confirm-quote': {
        const ticket=field(form,'ticket');
        if(ticket.length>160) return {status:'quote-review',token};
        const response=await shop(site,ConfirmLocalCheckoutQuoteDocument,token,{ticket});
        const status=response.data.confirmLocalCheckoutQuote.status==='CONFIRMED'?'quote-confirmed':'quote-review';
        return {status,token:response.token??token};
    }
    default:
        return {status:invalid,token};
    }

    const response=await shop(site,query,token,variables);
    const result=Object.values(response.data)[0];
    return {status:result?.__typename==='Order'?'saved':'review',token:response.token??token};
}
