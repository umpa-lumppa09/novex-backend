import {readFileSync} from 'node:fs';
import {WithdrawalError} from './withdrawals.mjs';

const template = readFileSync(new URL('./withdrawal-rejected.html',import.meta.url),'utf8');
const subject = 'Заявка на вывод отклонена — NOVEX';
const cardUrl = 'https://novex.us.com/screens/03.html?method=card&email_source=withdrawal-rejected';
const currency = new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB'});
const escapeHtml = value => String(value).replace(/[&<>"']/g,char =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);

export function makeWithdrawalRejectionEmail(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS withdrawal_rejection_emails (
    id TEXT PRIMARY KEY, first_attempt_at INTEGER NOT NULL, payload TEXT NOT NULL, resend_id TEXT
  )`);
  const details = db.prepare(`
    SELECT w.id,w.method,w.status,w.payout,w.bank,e.email,n.nickname
    FROM withdrawals w LEFT JOIN email_accounts e ON e.owner=w.owner
    LEFT JOIN profile_nicknames n ON n.owner=w.owner WHERE w.id=?
  `);
  const sent = db.prepare('SELECT * FROM withdrawal_rejection_emails WHERE id=?');
  const reserve = db.prepare('INSERT OR IGNORE INTO withdrawal_rejection_emails VALUES (?,?,?,NULL)');
  const accept = db.prepare("UPDATE withdrawal_rejection_emails SET resend_id=?,payload='' WHERE id=?");
  return async function rejectionEmail(id,confirmedEmail) {
    const row = details.get(id);
    if (!row) throw new WithdrawalError('Заявка не найдена.',404);
    const payout = Number(row.payout);
    if (row.method !== 'sbp' || row.status !== 'rejected' || !(payout>0 && payout<1000)) {
      throw new WithdrawalError('Этот шаблон подходит для отклонённой заявки СБП на сумму меньше 1 000 ₽.',409);
    }
    if (!row.email?.trim()) throw new WithdrawalError('У пользователя нет email.',409);
    const amount = currency.format(payout);
    const nickname = row.nickname || row.email.split('@')[0];
    const saved = sent.get(id);
    if (confirmedEmail === undefined) {
      return {id,email:row.email,nickname,amount,bank:row.bank,sent:Boolean(saved?.resend_id)};
    }
    if (confirmedEmail !== row.email) throw new WithdrawalError('Email изменился. Проверьте получателя заново.',409);
    if (saved?.resend_id) return {id:saved.resend_id,alreadySent:true};
    const from = process.env.REWARD_EMAIL_FROM?.trim();
    const key = process.env.RESEND_API_KEY?.trim();
    if (!from || !key) throw new WithdrawalError('В Railway не настроена отправка почты.',503);
    if (!/^[0-9a-f]{64}$/i.test(process.env.WITHDRAWAL_CARD_KEY?.trim() ?? '')) {
      throw new WithdrawalError('Сначала включите приём заявок на карту.',409);
    }
    const bank = row.bank || '—';
    const bankIcon = /^(озон|ozon)(\s+банк|\s+bank)?(?:\s*\(ozon\))?$/i.test(bank)
      ? '<img src="https://novex.us.com/assets/withdrawal-email/ozon-bank.jpg" alt="" width="36" height="36" style="display:block;border-radius:50%">'
      : '';
    const fields = {NICKNAME:nickname,ID:id,AMOUNT:amount,BANK:bank};
    const html = template.replace(/{{(\w+)}}/g,(_,name)=>name==='BANK_ICON' ? bankIcon : escapeHtml(fields[name]));
    const message = {
      from,to:[row.email],subject,html,
      text:'Здравствуйте, '+nickname+'!\n\nЗаявка № '+id+' на '+amount+
        ' отклонена. Способ вывода — СБП по номеру телефона. Банк получателя — '+bank+
        '. Минимальная сумма перевода по СБП — 1 000 ₽.\n\nВывести по номеру карты: '+cardUrl
    };
    const replyTo = process.env.REWARD_EMAIL_REPLY_TO?.trim();
    if (replyTo) message.reply_to = replyTo;
    const now = Date.now();
    reserve.run(id,now,JSON.stringify(message));
    const job = sent.get(id);
    if (job.resend_id) return {id:job.resend_id,alreadySent:true};
    if (now-job.first_attempt_at >= 23*60*60*1000 || JSON.parse(job.payload).to[0] !== row.email) {
      throw new WithdrawalError('Предыдущая попытка требует проверки в Resend.',409);
    }
    try {
      const response = await fetch('https://api.resend.com/emails',{
        method:'POST',
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','Idempotency-Key':'novex-withdrawal-rejected/'+id},
        body:job.payload,signal:AbortSignal.timeout(10000)
      });
      const result = await response.json();
      if (!response.ok || typeof result.id !== 'string') throw new Error();
      accept.run(result.id,id);
      return {id:result.id};
    } catch {
      throw new WithdrawalError('Resend не подтвердил отправку. Можно повторить запрос для этой заявки.',502);
    }
  };
}
