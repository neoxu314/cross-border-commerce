import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildClientSchema,getIntrospectionQuery,lexicographicSortSchema,parse,print,validate} from 'graphql';
import {codegen} from '@graphql-codegen/core';
import * as ts from '@graphql-codegen/typescript';
import * as ops from '@graphql-codegen/typescript-operations';
const dir=fileURLToPath(new URL('.',import.meta.url));
const root=fileURLToPath(new URL('../../',import.meta.url));
for(const [scope,file] of [['shop','catalog'],['admin','reader']]) {
  const endpoint='http://127.0.0.1:4320/'+scope+'-api';
  const script='fetch('+JSON.stringify(endpoint)+',{method:"POST",headers:{"content-type":"application/json","vendure-token":process.env.CHANNEL_A},body:JSON.stringify({query:'+JSON.stringify(getIntrospectionQuery())+'})}).then(r=>r.json()).then(j=>console.log(JSON.stringify(j.data))).catch(()=>process.exit(1))';
  const result=execFileSync('./scripts/docker',['compose','exec','-T','commerce','node','-e',script],{cwd:root,maxBuffer:12e6});
  const schema=lexicographicSortSchema(buildClientSchema(JSON.parse(result)));
  const document=parse(readFileSync(dir+scope+'/'+file+'.graphql','utf8'));
  const errors=validate(schema,document);
  if(errors.length) throw Error(errors.map(e=>e.message).join('\n'));
  const types=await codegen({filename:'generated.ts', schema, documents:[{document}], config:{onlyOperationTypes:true, enumsAsTypes:true,scalars:{Money:'number',DateTime:'string',JSON:'unknown'}},
    plugins:[{typescript:{}},{typescriptOperations:{}}],pluginMap:{typescript:ts,typescriptOperations:ops}});
  const queries=document.definitions.map(d=>'export const '+d.name.value+'Document = '+JSON.stringify(print(d))+';');
  const content='// Generated from the running Vendure '+scope+' schema.\n'+types+'\n'+queries.join('\n')+'\n';
  const target=dir+scope+'/generated.ts';
  if(process.argv.includes('--check')) { if(readFileSync(target,'utf8')!==content) throw Error(scope+' generated contracts drifted'); }
  else writeFileSync(target,content);
  console.log(scope+' schema and operations verified');
}

