export default function ProductNotFound() {
    return <main>
        <section className="catalog-page">
            <h1>Product unavailable</h1>
            <p>This product is currently unavailable in this store.</p>
            <p className="product-breadcrumb"><a href="/products">Back to collection</a></p>
        </section>
    </main>;
}
