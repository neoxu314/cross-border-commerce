import type {currentSite} from './site';

export function StoreHeader({site}: {site:Awaited<ReturnType<typeof currentSite>>}) {
    return <header className="store-header">
        <b><a href="/">{site.brand}</a></b>
        <nav aria-label="Store navigation">
            <a href="/products">{site.navigation}</a>
            <a href="/market">Markets</a>
            {site.cartEnabled && <a href="/cart">Cart</a>}
        </nav>
        <span>English · {site.currency}</span>
    </header>;
}
