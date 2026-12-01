"""AT-03 read-side integration. Mutations run only in a disposable Compose database."""
import json
import pathlib
import subprocess
import tempfile
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-m102-' + uuid.uuid4().hex[:10]

with tempfile.TemporaryDirectory() as folder:
    override = pathlib.Path(folder) / 'compose.yaml'
    override.write_text('services:\n  storefront:\n    ports: !reset []\n')
    base = [str(root/'scripts/docker'), 'compose', '-p', project, '-f',
            str(root/'compose.yaml'), '-f', str(override)]

    def compose(*args, code=None):
        return subprocess.run(base + list(args), cwd=root, input=code, text=True,
                              capture_output=True, check=True, timeout=140).stdout.strip()

    def render(route):
        script = """
        require('node:http').get({host:'127.0.0.1',port:4310,headers:{host:'atelier.localhost'},
          path:process.argv[1]},res=>{
            let content='';
            res.on('data',c=>content+=c);
            res.on('end',()=>console.log(JSON.stringify([res.statusCode,content])));
          }).on('error',()=>process.exit(1));"""
        return json.loads(compose('exec','-T','storefront','node','-e',script,route))

    admin = """
    const assert = require('node:assert/strict');
    async function graphql(query,variables={},token) {
        const headers = {'content-type':'application/json','vendure-token':process.env.CHANNEL_A};
        if (token) headers.authorization='Bearer '+token;
        const response=await fetch('http://127.0.0.1:4320/admin-api',
            {method:'POST',headers,body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(5000)});
        const body=await response.json();
        assert.ok(response.ok && !body.errors,'Isolated Admin query failed');
        return [body.data,response.headers.get('vendure-auth-token')];
    }
    async function update(action) {
        const [,token]=await graphql('mutation($p:String!){login(username:"local-owner",password:$p){__typename}}',
            {p:process.env.ADMIN_PASSWORD});
        assert.ok(token);
        const [{product}]=await graphql('{product(slug:"field-tee"){id variants{id stockLevels{stockLocationId}}}}',{},token);
        assert.equal(product.variants.length,1);
        const [variant]=product.variants;
        if(action==='price-stock') {
            assert.equal(variant.stockLevels.length,1);
            const [result]=await graphql('mutation($input:[UpdateProductVariantInput!]!){updateProductVariants(input:$input){price stockLevels{stockOnHand}}}',
                {input:[{id:variant.id,price:3575,stockLevels:[{stockLocationId:variant.stockLevels[0].stockLocationId,stockOnHand:0}]}]},token);
            assert.deepEqual(result.updateProductVariants,[{price:3575,stockLevels:[{stockOnHand:0}]}]);
        } else {
            const [result]=await graphql('mutation($id:ID!){updateProduct(input:{id:$id,enabled:false}){enabled}}',{id:product.id},token);
            assert.equal(result.updateProduct.enabled,false);
        }
    }
    update(process.argv[1]).catch(e=>{console.error(e.message);process.exitCode=1});"""

    try:
        compose('up','-d','--wait')
        code, initial = render('/products/field-tee')
        assert code == 200 and '$32.00' in initial and 'In stock' in initial
        compose('exec','-T','commerce','node','-e',admin,'price-stock')
        for path in ['/products','/products/field-tee']:
            code, body = render(path)
            assert code == 200 and '$35.75' in body and 'Out of stock' in body and '$32.00' not in body
        print('PASS live Vendure price and stock edits appear immediately on catalogue and detail',flush=True)
        compose('exec','-T','commerce','node','-e',admin,'disable')
        code, body = render('/products')
        assert code == 200 and 'FIX-TEE' not in body and 'There are no products to browse right now.' in body
        code, body = render('/products/field-tee')
        assert code == 404 and 'Product unavailable' in body and 'FIX-TEE' not in body
        print('PASS disabled product disappears from catalogue and its direct URL returns 404',flush=True)
    finally:
        compose('down','-v','--remove-orphans')
