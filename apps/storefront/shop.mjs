import { CatalogDocument, GuestSessionDocument, ProductDetailDocument } from '../../packages/contracts/shop/generated.ts';
export async function shop(site, query, token, variables = {}) {
    const endpoint = process.env.SHOP_ENDPOINT;
    if (!['http://commerce:4320/shop-api','http://127.0.0.1:4320/shop-api'].includes(endpoint)) throw Error('Invalid Shop endpoint');
    const key = process.env['CHANNEL_'+site.id.toUpperCase()];
    if (!key || !/^[a-f0-9]{64}$/.test(key)) throw Error('Missing site configuration');
    const headers={'content-type':'application/json','vendure-token':key};
    if(token) headers.authorization='Bearer '+token;
    const response=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify({query,variables}),cache:'no-store',signal:AbortSignal.timeout(5000)});
    if (!response.ok) throw Error('Shop unavailable');
    const {data,errors}=await response.json();
    if(errors || !data) throw Error('Shop request failed');
    return {data,token:response.headers.get('vendure-auth-token')};
}
function assertBoundChannel(site, channel) {
    if(channel.code!==site.channel || channel.defaultCurrencyCode!==site.currency ||
       channel.defaultLanguageCode!==site.language) throw Error('Site and channel mismatch');
}

export async function catalog(site) {
    const {data}=await shop(site,CatalogDocument);
    assertBoundChannel(site,data.activeChannel);
    return data;
}
export async function productDetail(site, slug) {
    const {data}=await shop(site,ProductDetailDocument,undefined,{slug});
    assertBoundChannel(site,data.activeChannel);
    return data.product;
}
export async function guest(site,token) {
    return (await shop(site,GuestSessionDocument,token)).token ?? token;
}

