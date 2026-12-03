import {createServer, request} from 'node:http';

const publicPort = process.env.DASHBOARD_PUBLIC_PORT ?? '4311';
if (!/^[1-9]\d{3,4}$/.test(publicPort) || Number(publicPort)>65535) throw Error('Invalid Dashboard port');
const allowedHosts = new Set(['127.0.0.1:'+publicPort, 'localhost:'+publicPort]);
const forwardedHeaders = new Set(['accept', 'accept-language', 'authorization', 'content-type', 'content-length', 'vendure-token', 'apollo-require-preflight']);

const webhookHeaders = new Set(['content-type', 'content-length', 'content-encoding', 'stripe-signature']);

function serveDashboard() {
    const server = createServer((req, res) => {
        const host = req.headers.host;
        const origin = req.headers.origin;
        res.setHeader('x-robots-tag', 'noindex, nofollow');
        if (!host || !allowedHosts.has(host) || (origin && origin !== 'http://' + host)) {
            res.writeHead(403).end();
            return;
        }
        const url = req.url ?? '';
        const path = url.split('?')[0];
        if (!path.startsWith('/') || path.startsWith('//') || /[\\]|%2f|%5c/i.test(path) ||
            new URL(url, 'http://' + host).pathname !== path) {
            res.writeHead(400).end();
            return;
        }
        const isAdmin = path === '/admin-api' && req.method === 'POST';
        const isDashboard = (path === '/dashboard' || path.startsWith('/dashboard/')) &&
            (req.method === 'GET' || req.method === 'HEAD');
        const isStripeWebhook = process.env.PAYMENT_MODE === 'sandbox' && req.method === 'POST' && url === '/payments/stripe';
        if (!isDashboard && !isAdmin && !isStripeWebhook) {
            res.writeHead(404).end();
            return;
        }
        const allowedHeaders = isStripeWebhook ? webhookHeaders : forwardedHeaders;
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([key]) => allowedHeaders.has(key)));
        const backend = request({hostname: 'commerce', port: 4320, path: url, method: req.method, headers}, upstream => {
            res.writeHead(upstream.statusCode ?? 502, isAdmin ?
                {...upstream.headers, 'cache-control':'private, no-store'} : upstream.headers);
            upstream.on('error', () => res.destroy());
            upstream.pipe(res);
        });
        backend.on('error', () => {
            if (res.headersSent) res.destroy();
            else res.writeHead(502).end();
        });
        backend.setTimeout(15_000, () => backend.destroy());
        req.on('aborted', () => backend.destroy());
        res.on('close', () => { if (!res.writableEnded) backend.destroy(); });
        req.pipe(backend);
    });
    server.listen(4311, '0.0.0.0');
}

serveDashboard();
