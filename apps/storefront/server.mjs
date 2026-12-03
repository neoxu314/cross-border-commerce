import http from 'node:http';
import {existsSync} from 'node:fs';
import next from 'next';
import {sites,validateSites} from './sites.mjs';
import {catalog,guest} from './shop.mjs';
import {postCart} from './cart-actions.mjs';
import {postCheckoutPayment,postCheckoutQuote} from './checkout-actions.mjs';
import {seal,unseal,sessionCookie} from './session.mjs';

const secret=process.env.SESSION_SECRET;
const publicPort=process.env.STOREFRONT_PUBLIC_PORT??'4310';
const paymentMode=process.env.PAYMENT_MODE??'';
const isolated=paymentMode==='mock' || paymentMode==='sandbox';
const cookieName=isolated?`p1_${paymentMode}_guest_${publicPort}`:'p1_guest';
if (!/^\d{4,5}$/.test(publicPort)||Number(publicPort)>65535) throw Error('Invalid local storefront port');
if(process.env.APP_ENV!=='local' || !['off','mock','sandbox'].includes(paymentMode) ||
   (isolated && process.env.SHOP_ENDPOINT!=='http://commerce:4320/shop-api') ||
   !['a','ab',''].includes(process.env.LOCAL_SEED_SITES??'') ||
   !/^[a-f0-9]{64}$/.test(secret??'') ||
   Object.keys(process.env).some(k=>/^(STRIPE_|NEXT_PUBLIC_)/.test(k))) throw Error('Invalid P1 storefront environment');
validateSites(sites);
const enabledSites=process.env.LOCAL_SEED_SITES==='a'?sites.filter(site=>site.id==='a'):sites;
for(const s of enabledSites) {
    for (const {image} of [{image:s.image}, ...Object.values(s.productImages)]) {
        if (!existsSync('public'+image)) throw Error('Missing site asset');
    }
    await catalog(s);
}
const app=next({dev:false,hostname:'127.0.0.1',port:4310});
await app.prepare();
const handle=app.getRequestHandler();
function guestCookie(req) {
    return (req.headers.cookie??'').split(';').map(s=>s.trim())
        .find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1);
}
const server=http.createServer(async(req,res)=>{
    const authority=(req.headers.host??'').toLowerCase();
    const site=enabledSites.find(s=>authority===s.host || authority===s.host+':'+publicPort);
    res.setHeader('x-robots-tag','noindex, nofollow');
    res.setHeader('cache-control','private, no-store');
    if (!site) {res.writeHead(421);res.end('Unknown storefront');return;}
    const cookieScope=isolated?{host:site.host+':'+publicPort}:site;
    const setGuestCookie=token=>res.setHeader('Set-Cookie',sessionCookie(seal(cookieScope,token,secret),cookieName));
    for(const key of Object.keys(req.headers)) {
        if(key.startsWith('x-') || ['forwarded','authorization','vendure-token'].includes(key)) delete req.headers[key];
    }
    if(!req.url?.startsWith('/') || req.url.startsWith('//')) {res.writeHead(400);res.end();return;}
    const path=new URL(req.url,'http://'+site.host).pathname;
    const isCart=path==='/cart' && site.cartEnabled;
    const isCheckout=path==='/checkout' && site.cartEnabled;
    const isCheckoutPayment=path==='/checkout/payment' && site.cartEnabled;
    const isOrderResult=/^\/checkout\/result\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(path);
    if(req.method==='POST' && (isCart || isCheckout || isCheckoutPayment)) {
        if(req.headers.origin!=='http://'+authority) {res.writeHead(403);res.end();return;}
        const sendJSON=(code,value)=>{
            res.writeHead(code,{'content-type':'application/json; charset=utf-8'});
            res.end(JSON.stringify(value));
        };
        const redirect=(target,status)=>{res.writeHead(303,{location:target+'?status='+status});res.end();};
        const previous=unseal(cookieScope,guestCookie(req),secret);
        if(!previous) {
            if(isCheckoutPayment) sendJSON(401,{status:'NOT_AVAILABLE'});
            else redirect(path,'expired');
            return;
        }
        try {
            if(isCheckoutPayment) {
                const {result,token}=await postCheckoutPayment(site,req,previous);
                if(token!==previous) setGuestCookie(token);
                sendJSON(200,result);
            } else {
                const {status,token}=await (isCheckout?postCheckoutQuote:postCart)(site,req,previous);
                if(token!==previous) setGuestCookie(token);
                redirect(path,status);
            }
        } catch {
            if(isCheckoutPayment) sendJSON(503,{status:'NOT_AVAILABLE'});
            else redirect(path,'unavailable');
        }
        return;
    }
    if(!['GET','HEAD'].includes(req.method)) {res.writeHead(405);res.end();return;}
    if(path==='/health') {
        try {await catalog(site);res.end('OK');} catch {res.writeHead(503);res.end('Shop unavailable');}
        return;
    }
    if(path==='/robots.txt') {res.setHeader('content-type','text/plain');res.end('User-agent: *\nDisallow: /\n');return;}
    const isProductPage = /^\/products(?:\/[^/]+)?\/?$/.test(path) && !/%(?:2f|5c|00)/i.test(path);
    if(isOrderResult) {
        res.setHeader('referrer-policy','no-referrer');
        const token=unseal(cookieScope,guestCookie(req),secret);
        if(token) req.headers['x-store-session']=token;
    } else if(path==='/' || path==='/market' || isProductPage || isCart || isCheckout) {
        try {
            const previous=unseal(cookieScope,guestCookie(req),secret);
            const current=await guest(site,previous);
            if(!current) throw Error('Session unavailable');
            if(isCart || isCheckout) req.headers['x-store-session']=current;
            if(current!==previous) setGuestCookie(current);
        } catch {res.writeHead(503);res.end('Store temporarily unavailable');return;}
    } else if(!path.startsWith('/_next/static/') && site.image!==path && !Object.values(site.productImages).some(asset=>asset.image===path)) {
        res.writeHead(404);res.end('Page unavailable');return;
    }
    delete req.headers.cookie;
    req.headers['x-store-id']=site.id;
    await handle(req,res);
});
server.listen(4310,process.env.SHOP_ENDPOINT?.includes('://commerce:')?'0.0.0.0':'127.0.0.1');

