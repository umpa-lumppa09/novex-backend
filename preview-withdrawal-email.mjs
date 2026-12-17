import {DatabaseSync} from 'node:sqlite';
import {existsSync,readFileSync} from 'node:fs';

const [id,source,to] = process.argv.slice(2);
const {PAYMENTS_DB,RESEND_API_KEY,REWARD_EMAIL_FROM} = process.env;
if (!/^[a-f0-9-]{36}$/i.test(id ?? '') || !source || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to ?? '')) {
  throw new Error('Укажите номер заявки, email владельца и один адрес получателя.');
}
if (!PAYMENTS_DB || !RESEND_API_KEY || !REWARD_EMAIL_FROM) throw new Error('Проверьте переменные Railway.');
const db = new DatabaseSync(PAYMENTS_DB,{readOnly:true});
const row = db.prepare(`
  SELECT w.method,w.status,w.payout,w.bank,e.email,n.nickname FROM withdrawals w
  JOIN email_accounts e ON e.owner=w.owner LEFT JOIN profile_nicknames n ON n.owner=w.owner
  WHERE w.id=? AND lower(trim(e.email))=lower(?)
`).get(id,source);
db.close();
if (row?.method !== 'sbp' || row.status !== 'rejected' || !(Number(row.payout)>0 && Number(row.payout)<1000)) {
  throw new Error('Нужна отклонённая заявка СБП на сумму меньше 1 000 ₽.');
}

const escape = value => String(value).replace(/[&<>"]/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[char]);
const fields = {
  NICKNAME:row.nickname || row.email.split('@')[0], ID:id,
  AMOUNT:new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB'}).format(Number(row.payout)),
  BANK:row.bank || '—'
};
const banner = new URL('./withdrawal-email-images/rejection-banner.jpg',import.meta.url);
const hasBanner = existsSync(banner);
const files = [hasBanner ? 'rejection-banner.jpg' : 'novex-logo.png','sbp.png','ozon-bank.jpg'];
const attachments = files.map(filename=>({
  filename,content_id:filename,
  content:readFileSync(new URL('./withdrawal-email-images/'+filename,import.meta.url)).toString('base64')
}));
const template = readFileSync(new URL('./withdrawal-rejected.html',import.meta.url),'utf8');
const subject = template.match(/<title>([^<]+)<\/title>/)[1];
const header = hasBanner ? template.replace(/<div class="email-banner"[\s\S]*?(?=<\/td>)/,
  '<img src="cid:rejection-banner.jpg" width="596" alt="NOVEX. Заявка на вывод отклонена." style="display:block;width:100%;height:auto;border-radius:14px">') : template;
const html = header
  .replace(/https:\/\/novex\.us\.com\/assets\/withdrawal-email\/(novex-logo\.png|sbp\.png)/g,'cid:$1')
  .replace(/{{(\w+)}}/g,(_,name)=>name==='BANK_ICON'
    ? '<img src="cid:ozon-bank.jpg" alt="" width="36" height="36" style="display:block;border-radius:50%">'
    : escape(fields[name]));
if (files.some(filename=>!html.includes('cid:'+filename))) throw new Error('В шаблоне отсутствует место для одной из картинок.');
const response = await fetch('https://api.resend.com/emails',{
  method:'POST',headers:{Authorization:'Bearer '+RESEND_API_KEY,'Content-Type':'application/json',
    'Idempotency-Key':'novex-preview-rejection-tracked-v3/'+id+'/'+to},
  body:JSON.stringify({from:REWARD_EMAIL_FROM,to:[to],subject,html,attachments}),
  signal:AbortSignal.timeout(15000)
});
const result = await response.text();
if (!response.ok) throw new Error('Resend HTTP '+response.status+' '+result);
console.log('Resend accepted:',result);
