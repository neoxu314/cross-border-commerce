import {currentSite} from './site';
import {StoreHeader} from './store-header';
import {ProductList} from './products/catalog-view';
import type {CatalogQuery} from '../../../packages/contracts/shop/generated';
import {catalog} from '../shop.mjs';
export const dynamic='force-dynamic';

export async function generateMetadata() {
    const site=await currentSite();
    return {title:site.brand+' | '+site.title,description:site.description};
}
export default async function Home() {
    const site=await currentSite();
    const data:CatalogQuery=await catalog(site);
    return <main className={site.template}>
      <StoreHeader site={site}/>
      <section className="hero"><div><p className="eyebrow">{site.title}</p><h1>{site.collection}</h1>
      <a className="browse" href="/products">{site.browseLabel} <span aria-hidden="true">↓</span></a></div>
      <img src={site.image} alt={site.alt} width="720" height="530"/></section>
      <section id="collection"><h2>{site.catalogTitle}</h2>
      <ProductList site={site} products={data.products.items} headingLevel="h3"/>
      </section><footer><a href="/market">Market preview</a><span>Local preview · Checkout closed</span></footer>
    </main>;
}

