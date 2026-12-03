import {currentSite} from '../site';
import {StoreHeader} from '../store-header';
import {catalog} from '../../shop.mjs';
import {ProductList} from './catalog-view';
import type {CatalogQuery} from '../../../../packages/contracts/shop/generated';

export const dynamic = 'force-dynamic';

export async function generateMetadata() {
    const site = await currentSite();
    return {title:site.catalogTitle+' | '+site.brand,description:site.description};
}

export default async function CataloguePage() {
    const site = await currentSite();
    const data:CatalogQuery = await catalog(site);
    return <main className={site.template}>
        <StoreHeader site={site}/>
        <section className="catalog-page">
            <h1>{site.catalogTitle}</h1>
            <ProductList site={site} products={data.products.items}/>
        </section>
    </main>;
}
