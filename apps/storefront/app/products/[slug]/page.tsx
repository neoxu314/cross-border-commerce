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
    return {title:product.name+' | '+site.brand};
}

export default async function ProductPage({params}:Props) {
    const {site,product} = await loadPage((await params).slug);
    return <main className={site.template}>
        <StoreHeader site={site}/>
        <div className="product-breadcrumb"><a href="/products">← Back to collection</a></div>
        <article className="product-detail">
            <ProductImage site={site} slug={product.slug}/>
            <div className="product-detail-copy">
                <h1>{product.name}</h1>
                {product.description && <p>{product.description}</p>}
                <VariantDetails addToCart productName={product.name} variants={product.variants} site={site}/>
            </div>
        </article>
    </main>;
}
