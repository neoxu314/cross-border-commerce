import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
const lifetime=24*60*60;
export function seal(site,token,secret) {
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',Buffer.from(secret,'hex'),iv);
    cipher.setAAD(Buffer.from(site.host));
    const data=Buffer.concat([cipher.update(JSON.stringify({token,expires:Date.now()+lifetime*1000})),cipher.final()]);
    return [iv,data,cipher.getAuthTag()].map(v=>v.toString('base64url')).join('.');
}
export function unseal(site,value,secret) {
    try {
        const [iv,data,tag]=value.split('.').map(v=>Buffer.from(v,'base64url'));
        const cipher=createDecipheriv('aes-256-gcm',Buffer.from(secret,'hex'),iv);
        cipher.setAAD(Buffer.from(site.host));cipher.setAuthTag(tag);
        const record=JSON.parse(Buffer.concat([cipher.update(data),cipher.final()]).toString());
        return record.expires>Date.now() && typeof record.token==='string' ? record.token : undefined;
    } catch {return undefined;}
}
export function sessionCookie(value,name='p1_guest') {
    return name+'='+value+'; HttpOnly; SameSite=Lax; Path=/; Max-Age='+lifetime;
}

