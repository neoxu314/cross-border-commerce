import type {CatalogQuery} from '../../../../packages/contracts/shop/generated';
import type {currentSite} from '../site';

type Site = Awaited<ReturnType<typeof currentSite>>;
type Product = CatalogQuery['products']['items'][number];
type Variant = Product['variants'][number];

function referencePrice(variant: Variant, site: Site) {
    if(variant.currencyCode !== site.currency || !Number.isSafeInteger(variant.priceWithTax)) {
        return 'Price unavailable';
    }
    // Both current local channels use USD, whose minor unit is a cent.
    return new Intl.NumberFormat('en-US', {style:'currency', currency:site.currency})
        .format(variant.priceWithTax / 100);
}

export function ProductImage({site, slug}: {site:Site; slug:string}) {
    const images:Readonly<Record<string,{image:string;alt:string}|undefined>> = site.productImages;
    const image = Object.hasOwn(images,slug) ? images[slug] : undefined;
    return image ? <img src={image.image} alt={image.alt} width={720} height={530} /> : null;
}

export function VariantDetails({variants, productName, site, addToCart=false}: {
    variants:Variant[]; productName:string; site:Site; addToCart?:boolean;
}) {
    return <ul className="variant-details">{variants.map(variant=>{
        const stockLabel = variant.stockLevel === 'IN_STOCK' ? 'In stock' :
            variant.stockLevel === 'LOW_STOCK' ? 'Low stock' :
            variant.stockLevel === 'OUT_OF_STOCK' ? 'Out of stock' : 'Stock status unavailable';
        return <li key={variant.sku}>
            <div>
                {variant.name!==productName && <strong>{variant.name}</strong>}
                <small>SKU {variant.sku}</small>
                <span className="stock-label">{stockLabel}</span>
                {addToCart && site.cartEnabled && ['IN_STOCK','LOW_STOCK'].includes(variant.stockLevel) &&
                    <form action="/cart" method="post" className="add-form">
                        <input type="hidden" name="action" value="add"/>
                        <input type="hidden" name="variant" value={variant.id}/>
                        <input type="hidden" name="quantity" value="1"/>
                        <button type="submit">Add to cart</button>
                    </form>}
            </div>
            <div className="variant-price"><small>Reference price · {site.currency}</small>
                <strong>{referencePrice(variant,site)}</strong>
            </div>
        </li>;
    })}</ul>;
}

export function ProductList({products, site, headingLevel = 'h2'}: {
    products:Product[]; site:Site; headingLevel?:'h2'|'h3';
}) {
    const visible = products.filter(product=>product.variants.length);
    if (!visible.length) return <p className="catalog-empty">There are no products to browse right now.</p>;
    const Title = headingLevel;
    return <ul className="product-list">{visible.map(product=>
        <li key={product.slug} className="product-card">
            <ProductImage site={site} slug={product.slug}/>
            <div className="product-card-copy">
                <Title><a href={'/products/'+encodeURIComponent(product.slug)}>{product.name}</a></Title>
                <VariantDetails site={site} productName={product.name} variants={product.variants}/>
            </div>
        </li>
    )}</ul>;
}
