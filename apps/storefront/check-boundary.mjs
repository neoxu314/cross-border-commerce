import {readFileSync,readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const root=path.dirname(fileURLToPath(import.meta.url));
const contracts=path.resolve(root,'../../packages/contracts/shop');
const external=/^(next(?:\/|$)|react(?:-dom)?(?:\/|$)|node:)/;
export function checkSource(file,source) {
    const tree=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true);
    function inspect(spec) {
        const resolved=path.resolve(path.dirname(file),spec);
        if(external.test(spec) || spec==='@stripe/stripe-js/pure' || spec==='@stripe/stripe-js' ||
            (spec.startsWith('.') && [root,contracts].some(p=>resolved.startsWith(p+path.sep)))) return;
        throw Error('Disallowed storefront dependency in '+path.basename(file));
    }
    function walk(n) {
        if(ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
            if(n.moduleSpecifier) inspect(n.moduleSpecifier.text);
        } else if(ts.isCallExpression(n) && (n.expression.kind===ts.SyntaxKind.ImportKeyword || n.expression.getText(tree)==='require')) {
            if(!n.arguments.length || !ts.isStringLiteralLike(n.arguments[0])) throw Error('Unresolved storefront dependency');
            inspect(n.arguments[0].text);
        } else if(ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) inspect(n.argument.literal.text);
        ts.forEachChild(n,walk);
    }
    walk(tree);
    if(/\b(?:ADMIN_PASSWORD|DB_PASSWORD|OPERATOR_[AB]|STRIPE_SECRET_KEY|GUEST_CONTACT_KEY|DATABASE_URL)\b|\/admin-api/.test(source)) throw Error('Private commerce dependency in storefront');
}
function scan(dir) {
    for(const entry of readdirSync(dir,{withFileTypes:true})) {
        if(['node_modules','.next','public','check-boundary.mjs','next-env.d.ts'].includes(entry.name)) continue;
        const file=path.join(dir,entry.name);
        if(entry.isDirectory()) scan(file);
        else if(/\.(?:ts|tsx|js|mjs)$/.test(file)) checkSource(file,readFileSync(file,'utf8'));
    }
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    scan(root);scan(contracts);console.log('Storefront import boundary verified');
}

