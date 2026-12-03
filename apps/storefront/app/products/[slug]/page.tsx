import {cache} from 'react';
import {notFound} from 'next/navigation';
import type {ProductDetailQuery} from '../../../../../packages/contracts/shop/generated';
import {currentSite} from '../../site';
import {StoreHeader} from '../../store-header';
import {productDetail} from '../../../shop.mjs';
import {ProductImage, VariantDetails} from '../catalog-view';

export const dynamic = 'force-dynamic';
type Props = {params:Promise<{slug:string}>};

const loadPage = cache(async (slug:string) => {
    const site = await currentSite();
    const product:ProductDetailQuery['product'] = await productDetail(site,slug);
    if (!product || !product.variants.length) notFound();
    return {site, product};
});

export async function generateMetadata({params}:Props) {
    const {site,product} = await loadPage((await params).slug);
    return {title:product.name+' | '+site.brand,description:[product.name,site.description].join('. ')};
}

export default async function ProductPage({params}:Props) {
    const {site,product} = await loadPage((await params).slug);
    const specs = site.specifications.codes.flatMap(code=>product.facetValues.filter(value=>value.facet.code===code));
    return <main className={site.template}>
        <StoreHeader site={site}/>
        <div className="product-breadcrumb"><a href="/products">← {site.template==='desk'?'Back to desk accessories':'Back to collection'}</a></div>
        <article className="product-detail">
            <ProductImage site={site} slug={product.slug}/>
            <div className="product-detail-copy">
                <h1>{product.name}</h1>
                {product.description && <p>{product.description}</p>}
                <VariantDetails addToCart productName={product.name} variants={product.variants} site={site}/>
            </div>
            {specs.length>0 && <section className="product-specs" aria-labelledby="specs-title">
                <h2 id="specs-title">{site.specifications.title}</h2>
                <dl>{specs.map(value=><div key={value.facet.code+'-'+value.code}>
                    <dt>{value.facet.name}</dt><dd>{value.name}</dd>
                </div>)}</dl>
            </section>}
        </article>
    </main>;
}
