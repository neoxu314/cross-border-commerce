import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

mkdirSync('.local', {recursive:true});
if (!existsSync('.env')) {
  const names = ['DB_PASSWORD','ADMIN_PASSWORD','CHANNEL_A','CHANNEL_B','SESSION_SECRET','OPERATOR_A','OPERATOR_B','GUEST_CONTACT_KEY'];
  const entries = names.map(name => name + '=' + randomBytes(32).toString('hex'));
  writeFileSync('.env', ['APP_ENV=local','PAYMENT_MODE=off','DB_HOST=127.0.0.1','DB_PORT=5448','DB_NAME=commerce_p1','VENDURE_DISABLE_TELEMETRY=true','NEXT_TELEMETRY_DISABLED=1', ...entries].join('\n') + '\n', {mode:0o600, flag:'wx'});
  console.log('Local configuration created');
}


if (!/^GUEST_CONTACT_KEY=/m.test(readFileSync('.env','utf8'))) {
  appendFileSync('.env', '\nGUEST_CONTACT_KEY='+randomBytes(32).toString('hex')+'\n');
}
