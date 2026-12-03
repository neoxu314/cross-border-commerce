import http from 'node:http';

const expectedSecret=process.env.STRIPE_SECRET_KEY ?? '';
let activeAccountId=process.env.STRIPE_ACCOUNT_ID ?? 'acct_stubdefault01';
const port=Number(process.env.STUB_PORT ?? '4399');

const intents=new Map();
const refunds=new Map();
const idempotency=new Map();
const requests=[];
const faults=new Map();
let seq=0;

function readBody(req) {
    return new Promise((resolve,reject)=>{
        const chunks=[];
        req.on('data',c=>chunks.push(c));
        req.on('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error',reject);
    });
}

function parseForm(text) {
    const out={};
    if(!text) return out;
    const params=new URLSearchParams(text);
    for(const [rawKey,value] of params.entries()) {
        const bracket=/^([^\[]+)\[([^\]]+)\]$/.exec(rawKey);
        if(bracket) {
            const [,parent,child]=bracket;
            if(/^\d+$/.test(child)) {
                out[parent]=out[parent] ?? [];
                out[parent][Number(child)]=value;
            } else {
                out[parent]=out[parent] ?? {};
                out[parent][child]=value;
            }
        } else {
            out[rawKey]=value;
        }
    }
    return out;
}

function sendJson(res,status,body) {
    const payload=JSON.stringify(body);
    res.writeHead(status,{'content-type':'application/json','content-length':Buffer.byteLength(payload)});
    res.end(payload);
}

function stripeError(res,status,type,code,message,extra={}) {
    return sendJson(res,status,{error:{type,code,message,...extra}});
}

function listObjects(res,path,params,items,fixture) {
    if(faults.get(fixture+'_list')==='unavailable') {
        return stripeError(res,503,'api_error','test_unavailable','Simulated list outage');
    }
    const padding=Number(faults.get(fixture+'_padding') ?? 0);
    const objects=[...Array.from({length:padding},(_,i)=>({id:fixture+'_padding'+i})),...items];
    const offset=params.starting_after ? objects.findIndex(item=>item.id===params.starting_after)+1 : 0;
    const limit=Number(params.limit ?? 10);
    return sendJson(res,200,{object:'list',url:path,data:objects.slice(offset,offset+limit),
        has_more:offset+limit<objects.length});
}

function withIdempotency(req,res,path,rawBody,handler) {
    const key=req.headers['idempotency-key'];
    const cacheKey=key ? `${req.method}:${path}:${key}` : null;
    if(cacheKey && idempotency.has(cacheKey)) {
        const prev=idempotency.get(cacheKey);
        if(prev.rawBody!==rawBody) {
            return stripeError(res,400,'idempotency_error','idempotency_key_in_use',
                'Keys for idempotent requests can only be used with the same parameters.');
        }
        return sendJson(res,prev.status,prev.body);
    }
    const {status,body,fault}=handler();
    if(cacheKey && status<500) {
        idempotency.set(cacheKey,{rawBody,status,body});
    }
    if(fault==='timeout_after_commit') {
        return sendJson(res,504,{error:{type:'api_error',message:'Simulated gateway timeout after commit'}});
    }
    return sendJson(res,status,body);
}

const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url ?? '/','http://127.0.0.1');
    const path=url.pathname;
    const rawBody=await readBody(req);

    if(path==='/health') {
        res.writeHead(200).end('OK');
        return;
    }
    if(path==='/_stub/requests' && req.method==='GET') {
        return sendJson(res,200,{requests});
    }
    if(path==='/_stub/control' && req.method==='POST') {
        const cmd=JSON.parse(rawBody || '{}');
        if(cmd.action==='set_account') activeAccountId=cmd.accountId;
        else if(cmd.action==='set_fault') faults.set(cmd.target,cmd.mode);
        else if(cmd.action==='complete_3ds') {
            const pi=intents.get(cmd.intentId);
            if(pi && pi.status==='requires_action') {
                pi.status='requires_capture';
                pi.amount_capturable=pi.amount;
            }
        } else if(cmd.action==='advance_refund') {
            const ref=refunds.get(cmd.refundId);
            if(ref) {
                ref.status=cmd.status;
                ref.failure_reason=cmd.failure_reason ?? null;
            }
        }
        return sendJson(res,200,{ok:true,accountId:activeAccountId});
    }

    if(!path.startsWith('/v1/')) return sendJson(res,404,{error:{message:'Not found'}});
    if(req.headers.authorization!=='Bearer '+expectedSecret) {
        return stripeError(res,401,'invalid_request_error','invalid_api_key','Invalid API key');
    }

    const params=req.method==='POST' ? parseForm(rawBody) : Object.fromEntries(url.searchParams.entries());
    requests.push({
        method:req.method,
        path,
        stripeVersion:req.headers['stripe-version'] ?? null,
        idempotencyKey:req.headers['idempotency-key'] ?? null,
        params,
    });

    if(path==='/v1/account' && req.method==='GET') {
        return sendJson(res,200,{id:activeAccountId,object:'account',charges_enabled:true,payouts_enabled:true});
    }

    if(path==='/v1/payment_intents' && req.method==='GET') {
        return listObjects(res,path,params,[...intents.values()].reverse(),'pi');
    }

    if(path==='/v1/payment_intents' && req.method==='POST') {
        return withIdempotency(req,res,path,rawBody,()=>{
            const id='pi_stub'+String(++seq).padStart(12,'0');
            const pi={
                id,
                object:'payment_intent',
                amount:Number(params.amount),
                currency:params.currency,
                livemode:false,
                confirmation_method:params.confirmation_method,
                capture_method:params.capture_method,
                payment_method_types:Array.isArray(params.allowed_payment_method_types)?params.allowed_payment_method_types:(Array.isArray(params.payment_method_types)?params.payment_method_types:[]),
                status:'requires_payment_method',
                amount_capturable:0,
                amount_received:0,
                client_secret:id+'_secret_initial',
                last_payment_error:null,
                metadata:params.metadata ?? {},
            };
            intents.set(id,pi);
            const fault=faults.get('intent_create');
            faults.delete('intent_create');
            return {status:200,body:pi,fault};
        });
    }

    const piMatch=/^\/v1\/payment_intents\/([^/]+)(?:\/(confirm|capture|cancel))?$/.exec(path);
    if(piMatch) {
        const [,id,action]=piMatch;
        const pi=intents.get(id);
        if(!pi) return stripeError(res,404,'invalid_request_error','resource_missing','No such payment_intent');
        if(!action && req.method==='GET') return sendJson(res,200,pi);
        if(action==='confirm' && req.method==='POST') {
            return withIdempotency(req,res,path,rawBody,()=>{
                const ctoken=params.confirmation_token ?? '';
                if(pi.confirmation_method!=='automatic' || params.use_stripe_sdk!=='true' ||
                    !ctoken || pi.status!=='requires_payment_method') {
                    return {status:400,body:{error:{type:'invalid_request_error',message:'Invalid Elements confirmation'}}};
                }
                if(ctoken.startsWith('ctoken_decline')) {
                    pi.status='requires_payment_method';
                    pi.last_payment_error={code:'card_declined',message:'Your card was declined.'};
                    return {
                        status:402,
                        body:{error:{type:'card_error',code:'card_declined',message:'Your card was declined.',payment_intent:pi}},
                    };
                }
                if(ctoken.startsWith('ctoken_3ds')) {
                    pi.status='requires_action';
                    pi.client_secret=pi.id+'_secret_3ds';
                    pi.last_payment_error=null;
                    return {status:200,body:pi};
                }
                pi.status='requires_capture';
                pi.amount_capturable=pi.amount;
                pi.last_payment_error=null;
                return {status:200,body:pi};
            });
        }
        if(action==='capture' && req.method==='POST') {
            return withIdempotency(req,res,path,rawBody,()=>{
                if(pi.status!=='requires_capture') {
                    return {status:400,body:{error:{type:'invalid_request_error',message:'Intent not capturable'}}};
                }
                pi.status='succeeded';
                pi.amount_capturable=0;
                pi.amount_received=pi.amount;
                let fault=null;
                if(faults.get('capture')==='timeout_after_commit') {
                    faults.delete('capture');
                    fault='timeout_after_commit';
                }
                return {status:200,body:pi,fault};
            });
        }
        if(action==='cancel' && req.method==='POST') {
            return withIdempotency(req,res,path,rawBody,()=>{
                pi.status='canceled';
                pi.amount_capturable=0;
                return {status:200,body:pi};
            });
        }
    }

    if(path==='/v1/refunds' && req.method==='GET') {
        const piFilter=params.payment_intent;
        const data=[...refunds.values()].reverse().filter(item=>!piFilter || item.payment_intent===piFilter);
        return listObjects(res,path,params,data,'re');
    }

    if(path==='/v1/refunds' && req.method==='POST') {
        return withIdempotency(req,res,path,rawBody,()=>{
            const pi=intents.get(params.payment_intent);
            if(!pi || pi.status!=='succeeded') {
                return {status:400,body:{error:{type:'invalid_request_error',message:'PaymentIntent not settled'}}};
            }
            const amount=Number(params.amount);
            const id='re_stub'+String(++seq).padStart(12,'0');
            const status=faults.get('refund_status') ?? 'succeeded';
            faults.delete('refund_status');
            const refund={
                id,
                object:'refund',
                amount,
                currency:'usd',
                payment_intent:pi.id,
                status,
                failure_reason:status==='failed'?'declined':null,
                metadata:params.metadata ?? {},
            };
            refunds.set(id,refund);
            let fault=null;
            if(faults.get('refund_create')==='timeout_after_commit') {
                faults.delete('refund_create');
                fault='timeout_after_commit';
            }
            return {status:200,body:refund,fault};
        });
    }

    const refMatch=/^\/v1\/refunds\/([^/]+)$/.exec(path);
    if(refMatch && req.method==='GET') {
        const ref=refunds.get(refMatch[1]);
        if(!ref) return stripeError(res,404,'invalid_request_error','resource_missing','No such refund');
        return sendJson(res,200,ref);
    }

    return sendJson(res,404,{error:{message:'Unhandled stub route'}});
});

server.listen(port,'0.0.0.0',()=>{
    console.log('Stripe local stub listening on '+port);
});
