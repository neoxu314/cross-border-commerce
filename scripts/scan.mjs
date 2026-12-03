import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHmac} from 'node:crypto';
import path from 'node:path';
import {parseEnv} from 'node:util';

const config=parseEnv(readFileSync('.env','utf8'));
const derived=['A','B']
    .filter(site=>/^[a-f0-9]{64}$/.test(config['OPERATOR_'+site]??''))
    .map(site=>createHmac('sha256',config['OPERATOR_'+site]).update('local-refund-operator-'+site).digest('hex'));
const secrets=[...Object.values(config).filter(v=>/^[a-f0-9]{64}$/.test(v)),...derived];
const privateNames=/ADMIN_PASSWORD|DB_PASSWORD|SESSION_SECRET|STRIPE_SECRET_KEY|GUEST_CONTACT_KEY|OPERATOR_[AB]|\/admin-api/;
function scanText(label,text,browser=false){
    if(secrets.some(v=>text.includes(v)) || (browser && privateNames.test(text))) throw Error('Private material in '+label);
}
function scanFiles(dir,browser=false){
    for(const file of readdirSync(dir,{withFileTypes:true})){
        const p=path.join(dir,file.name);
        if(file.isDirectory()) scanFiles(p,browser);
        else scanText(p,readFileSync(p,'utf8'),browser);
    }
}
scanFiles('apps/storefront/.next/static',true);
scanFiles('tests');scanFiles('docs');
scanText('runtime logs',execFileSync('./scripts/docker',['compose','logs','--no-color'],{maxBuffer:32e6,encoding:'utf8'}));
const artifacts=execFileSync('./scripts/docker',['compose','exec','-T','storefront','tar','-c','-f','-','.next/static'],{maxBuffer:32e6});
scanText('served client bundle',artifacts.toString('utf8'),true);
if (existsSync('dist/dashboard')) scanFiles('dist/dashboard');
const dashboard = execFileSync('./scripts/docker',['compose','exec','-T','commerce','tar','-c','-f','-','dist/dashboard'],{maxBuffer:32e6});
scanText('Dashboard bundle',dashboard.toString('utf8'));
if(existsSync('.git')) scanText('diff',execFileSync('git',['diff','HEAD'],{encoding:'utf8'}));
console.log('PASS storefront and Dashboard builds, runtime logs, tests and evidence contain no configured secret values');

