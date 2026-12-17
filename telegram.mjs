import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {formatUnits,parseUnits} from 'ethers';

const button = (text, callback_data) => ({text,callback_data});
const commands = {
  users:'👤 Пользователи',
  deposits:'💰 Депозиты пользователя', nodes:'🖥 Ноды пользователя', withdrawals:'💸 Выводы пользователя',
  credit:'➕ Начислить депозит', pause:'⏸ Управление нодами'
};
const emailSubjects = new Map([
  ['withdrawal-rejected','Заявка на вывод отклонена — NOVEX'],
  ['withdrawal-ready','Награды нод доступны к выводу — NOVEX'],
  ['withdrawal-reminder','Напоминание о выводе наград нод — NOVEX'],
  ['reward-ready','Ваша нода завершила фарминг — NOVEX'],
  ['reward-reminder','Напоминание о награде — NOVEX'],
  ['reward-campaign','Награды завершённых нод — NOVEX']
]);
const statuses = {active:'🟢 Активна',inactive:'🟡 Приостановлена',done:'✅ Завершена',pending:'⏳ Ожидает запуска'};
const money = units => formatUnits(units,18);
const amountFormat = new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const dateFormat = new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Warsaw'});
const reportAmount = units => amountFormat.format(Number(money(units)))+' USDT';
const escapeHtml = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const dateLabel = time => dateFormat.format(time);


export function makeTelegram(db, {withdrawals,paidNodes,assets,availableUsdt,issueCardCode,token,chats}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_events (
      id TEXT PRIMARY KEY, room INTEGER NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL,
      ref TEXT NOT NULL, units TEXT, sent INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS telegram_pending ON telegram_events(sent,retry_at);
    CREATE TABLE IF NOT EXISTS novex_visits (
      owner TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, last_seen INTEGER NOT NULL, room INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS novex_visits_last_seen ON novex_visits(last_seen);
    CREATE TABLE IF NOT EXISTS telegram_prompts (
      chat TEXT NOT NULL, message INTEGER NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, ref TEXT, expires INTEGER NOT NULL, PRIMARY KEY(chat,message)
    );
    CREATE TABLE IF NOT EXISTS risk_observations (
      owner TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, last_seen INTEGER NOT NULL,
      PRIMARY KEY(owner,kind,value)
    );
    CREATE INDEX IF NOT EXISTS risk_matches ON risk_observations(kind,value,last_seen);
    CREATE INDEX IF NOT EXISTS withdrawals_recipient ON withdrawals(method,recipient,owner);
    CREATE TABLE IF NOT EXISTS profile_previous_nicknames (owner TEXT PRIMARY KEY, nickname TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS support_context (id TEXT PRIMARY KEY, ip TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS profile_nicknames (owner TEXT PRIMARY KEY, nickname TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS telegram_credits (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, units TEXT NOT NULL, actor TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS support_messages (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL,
      mime TEXT, media BLOB, created INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS support_owner ON support_messages(owner,created);
  `);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
  const deposits = [
    ["direct_deposits","owner, id, hash, units","status='credited'","NEW.owner","NEW.units"],
    ["shared_invoices","owner, id, hash, quoted","status='credited'","NEW.owner","NEW.quoted"],
    ["balance_credits","account_id, invoice_id, sweep_hash, units","1","(SELECT account_id FROM invoice_accounts WHERE invoice_id=NEW.invoice_id)","NEW.units","invoice_id","sweep_hash"],
    ["contract_collections","account_id, hash, hash, units","status='confirmed'","(SELECT account_id FROM invoice_accounts WHERE invoice_id=NEW.invoice_id)","NEW.units","hash"]
  ].filter(([table])=>tables.has(table));
  db.exec('DROP VIEW IF EXISTS telegram_deposits');
  db.exec('CREATE VIEW telegram_deposits(owner,id,hash,units) AS ' + deposits.map(([table,cols,condition])=>
    `SELECT ${cols} FROM ${table} ${cols.startsWith('account_id') ? 'JOIN invoice_accounts USING(invoice_id)' : ''} WHERE ${condition}`
  ).join(' UNION ALL '));
  function trigger(name, operation, table, condition, key, room, kind, owner, ref, units='NULL') {
    db.exec(`CREATE TRIGGER IF NOT EXISTS tg_${name} AFTER ${operation} ON ${table}
      WHEN ${condition} BEGIN
      INSERT OR IGNORE INTO telegram_events(id,room,kind,owner,ref,units)
      SELECT '${kind}:' || ${key},${room},'${kind}',${owner},${ref},${units} WHERE ${owner} IS NOT NULL;
      END`);
  }
  trigger('basic','INSERT','basic_nodes','1','NEW.owner',1,'basic','NEW.owner','NEW.owner');
  trigger('account','INSERT','email_accounts','1','NEW.owner',1,'account','NEW.owner','NEW.owner');
  trigger('vk_account','INSERT','vk_accounts','1','NEW.owner',1,'account','NEW.owner','NEW.owner');
  trigger('node','UPDATE OF started_at','paid_nodes','NEW.started_at IS NOT NULL AND OLD.started_at IS NULL','NEW.id',2,'node','NEW.owner','NEW.id','NEW.cost');
  trigger('withdrawal','INSERT','withdrawals','1','NEW.id',
    'CASE WHEN EXISTS(SELECT 1 FROM telegram_deposits WHERE owner=NEW.owner) THEN 2 ELSE 1 END',
    'withdrawal','NEW.owner','NEW.id');
  for (const [table,,condition,owner,units,key='id',hash='hash'] of deposits) {
    // Both insert and update cover settlement paths that write a final row directly.
    for (const operation of ['INSERT','UPDATE']) {
      const qualified = condition.replace('status','NEW.status');
      trigger(table + operation,operation,table,qualified,"'" + table + ":' || NEW." + key,2,'deposit',owner,'NEW.'+hash,units);
    }
  }
  trigger('support','INSERT','support_messages',"NEW.sender='user'",'NEW.id',3,'support','NEW.owner','NEW.id');
  const configured = Boolean(token && chats.every(chat=>/^-[1-9]\d*$/.test(chat ?? '')) && new Set(chats).size===3);
  const inactivity = 90000;
  const depositRoom = db.prepare('SELECT 1 FROM telegram_deposits WHERE owner=? LIMIT 1');
  const openVisit = db.prepare('SELECT * FROM novex_visits WHERE owner=?');
  const expiredVisits = db.prepare('SELECT * FROM novex_visits WHERE last_seen<=? ORDER BY last_seen LIMIT 100');
  const visitEvent = db.prepare('INSERT OR IGNORE INTO telegram_events(id,room,kind,owner,ref) VALUES (?,?,?,?,?)');
  const removeVisit = db.prepare('DELETE FROM novex_visits WHERE id=?');
  function stopVisit(visit) {
    visitEvent.run('leave:'+visit.id,visit.room,'leave',visit.owner,String(visit.last_seen+inactivity));
    removeVisit.run(visit.id);
  }
  function visitTransaction(run) {
    db.exec('BEGIN IMMEDIATE');
    try { run(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function reportVisit(owner, now=Date.now()) {
    if (!configured) return;
    visitTransaction(() => {
      const existing = openVisit.get(owner);
      if (existing && now-existing.last_seen<inactivity) {
        db.prepare('UPDATE novex_visits SET last_seen=? WHERE owner=?').run(now,owner);
        return;
      }
      if (existing) stopVisit(existing);
      const id = randomUUID();
      const room = depositRoom.get(owner) ? 2 : 1;
      db.prepare('INSERT INTO novex_visits VALUES (?,?,?,?)').run(owner,id,now,room);
      visitEvent.run('visit:'+id,room,'visit',owner,String(now));
    });
  }
  function reportEmailVisit(owner,source,now=Date.now()) {
    if (!configured || !emailSubjects.has(source)) return;
    const room = depositRoom.get(owner) ? 2 : 1;
    const window = Math.floor(now/300000);
    db.prepare(`INSERT OR IGNORE INTO telegram_events(id,room,kind,owner,ref,units)
      VALUES (?,?, 'email-visit',?,?,?)`).run('email-visit:'+owner+':'+source+':'+window,
      room,owner,source,String(now));
  }
  function closeExpiredVisits(now=Date.now()) {
    visitTransaction(() => {
      for (const visit of expiredVisits.all(now-inactivity)) stopVisit(visit);
    });
  }
  const credits = owner => db.prepare('SELECT units FROM telegram_credits WHERE owner=?').all(owner).reduce((total,row)=>total+BigInt(row.units),0n);
  db.prepare("INSERT OR IGNORE INTO settings VALUES ('risk_key',?)").run(randomBytes(32).toString('hex'));
  const riskKey = db.prepare("SELECT value FROM settings WHERE name='risk_key'").get().value;
  const observe = db.prepare(`INSERT INTO risk_observations VALUES (?,?,?,?)
    ON CONFLICT(owner,kind,value) DO UPDATE SET last_seen=excluded.last_seen
    WHERE excluded.last_seen-last_seen>600000`);
  function observeRisk(owner,{device,ip,browser,language,platform,mobile},now=Date.now()) {
    const profile = browser ? JSON.stringify([browser,language ?? '']) : null;
    const signals = [
      ['device',device],['ip',ip],
      ['network-browser',ip && profile ? JSON.stringify([ip,browser,language ?? '']) : null],
      ['browser-profile',profile && platform ? JSON.stringify([profile,platform,mobile ?? '']) : null]
    ];
    for (const [kind,signal] of signals) {
      if (signal) observe.run(owner,kind,createHmac('sha256',riskKey).update(kind+':'+signal).digest('hex'),now);
    }
  }
  const backfillIps = db.prepare(`SELECT owner,ip,created AS observed FROM support_context
    JOIN support_messages USING(id)
    UNION ALL SELECT owner,client_ip AS ip,created_at AS observed FROM withdrawals WHERE client_ip IS NOT NULL
    UNION ALL SELECT owner,activation_ip AS ip,activated_at AS observed FROM basic_nodes WHERE activation_ip IS NOT NULL
    ORDER BY observed`);
  if (!db.prepare("SELECT 1 FROM settings WHERE name='risk_backfill_all_ips'").get()) {
    visitTransaction(() => {
      for (const row of backfillIps.iterate()) observeRisk(row.owner,{ip:row.ip},row.observed ?? Date.now());
      db.prepare("INSERT INTO settings VALUES ('risk_backfill_all_ips','1')").run();
    });
  }

  const matches = db.prepare(`SELECT DISTINCT other.owner FROM risk_observations own
    JOIN risk_observations other USING(kind,value)
    WHERE own.owner=? AND other.owner<>own.owner AND own.kind=? LIMIT 8`);
  const repeatReward = db.prepare(`SELECT 1 FROM risk_observations own
    JOIN risk_observations other USING(kind,value)
    JOIN basic_nodes rewarded ON rewarded.owner=other.owner AND rewarded.claimed_at IS NOT NULL
    JOIN withdrawals payout ON payout.owner=other.owner
    JOIN withdrawals current ON current.owner=own.owner AND current.method<>'card' AND current.method=payout.method AND current.recipient=payout.recipient
    WHERE own.owner=? AND own.kind='device' AND other.owner<>own.owner LIMIT 1`);
  const rewardedBrowsers = db.prepare(`SELECT COUNT(DISTINCT other.owner) AS count FROM risk_observations own
    JOIN risk_observations other USING(kind,value)
    JOIN basic_nodes rewarded ON rewarded.owner=other.owner AND rewarded.claimed_at IS NOT NULL
    WHERE own.owner=? AND own.kind='device' AND other.owner<>own.owner`);
  const samePayout = db.prepare(`SELECT DISTINCT own.method FROM withdrawals own JOIN withdrawals other
    USING(method,recipient) WHERE own.owner=? AND own.method<>'card' AND other.owner<>own.owner`);
  function risk(owner) {
    const reasons = samePayout.all(owner).map(({method})=>method==='sbp' ?
      'номер СБП встречается у другого пользователя' : 'адрес вывода BEP-20 встречается у другого пользователя');
    if (matches.all(owner,'device').length) reasons.push('один браузер NOVEX использовали разные аккаунты');
    if (matches.all(owner,'network-browser').length>=2) {
      reasons.push('совпадают IP и параметры браузера у трёх или более пользователей за всё время');
    }
    if (matches.all(owner,'browser-profile').length>=2) reasons.push('совпадает профиль браузера у трёх или более пользователей');
    if (repeatReward.get(owner)) reasons.push('браузер NOVEX и реквизиты вывода совпадают с аккаунтом, уже получившим награду Basic');
    if (rewardedBrowsers.get(owner).count>=2) reasons.push('из этого браузера NOVEX награду Basic уже получили два или более других аккаунта');
    const sharedIp = matches.all(owner,'ip').length>0;
    if (sharedIp) reasons.push('один IP у разных ID NOVEX за всё время');
    if (!reasons.length) return '';
    const title = sharedIp && reasons.length===1 ? 'Совпадение IP · требуется проверка' : 'Возможно абузер · требуется проверка';
    return title+'\n'+reasons.map(reason=>'• '+reason).join('\n');
  }
  const relatedSignals = db.prepare(`
    SELECT other.owner,own.kind AS kind,MAX(other.last_seen) AS observed
    FROM risk_observations own JOIN risk_observations other USING(kind,value)
    WHERE own.owner=? AND other.owner<>own.owner
    GROUP BY other.owner,own.kind
    UNION ALL
    SELECT other.owner,CASE own.method WHEN 'sbp' THEN 'payout-sbp' ELSE 'payout-bep20' END,
      MAX(other.created_at)
    FROM withdrawals own JOIN withdrawals other USING(method,recipient)
    WHERE own.owner=? AND own.method<>'card' AND other.owner<>own.owner
    GROUP BY other.owner,own.method
  `);
  const signalLabels = {
    device:'тот же браузер NOVEX',
    ip:'совпадение IP',
    'network-browser':'совпадение IP и параметров браузера',
    'browser-profile':'совпадение профиля браузера',
    'payout-sbp':'совпадение номера СБП',
    'payout-bep20':'совпадение адреса вывода BEP-20'
  };
  function relatedAccounts(owner) {
    const signals = relatedSignals.all(owner,owner);
    const counts = new Map();
    for (const {kind} of signals) counts.set(kind,(counts.get(kind) ?? 0)+1);
    const accounts = new Map();
    for (const {owner:related,kind,observed} of signals) {
      if (!Object.hasOwn(signalLabels,kind)) continue;
      if (['network-browser','browser-profile'].includes(kind) && counts.get(kind)<2) continue;
      const match = accounts.get(related) ?? {owner:related,labels:new Set(),observed:0};
      match.labels.add(signalLabels[kind]);
      match.observed = Math.max(match.observed,observed ?? 0);
      accounts.set(related,match);
    }
    const rank = match => [...match.labels].some(label=>label===signalLabels.device ||
      label===signalLabels['payout-sbp'] || label===signalLabels['payout-bep20']);
    return [...accounts.values()].sort((a,b)=>Number(rank(b))-Number(rank(a)) ||
      b.labels.size-a.labels.size || b.observed-a.observed || a.owner.localeCompare(b.owner));
  }
  const nickname = owner => db.prepare('SELECT nickname FROM profile_nicknames WHERE owner=?').get(owner)?.nickname;
  const accountFor = {
    get(owner) {
      return db.prepare('SELECT email FROM email_accounts WHERE owner=?').get(owner)
        ?? db.prepare('SELECT vk_id,nickname FROM vk_accounts WHERE owner=?').get(owner);
    }
  };
  const fallbackNickname = account => account?.nickname ?? account?.email?.split('@')[0].slice(0,24);
  const loginMethod = account => account?.vk_id ? 'Вход через VK ID' : 'Вход по почте и паролю';
  function setNickname(owner,value,onlyIfMissing) {
    if (typeof value!=='string' || !value.trim() || value.length>32 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Укажите никнейм до 32 символов.');
    const previous = nickname(owner);
    if ((onlyIfMissing && previous) || previous===value.trim()) return previous;
    const old = previous ?? fallbackNickname(accountFor.get(owner));
    const current = value.trim();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO profile_nicknames VALUES (?,?) ON CONFLICT(owner) DO UPDATE SET nickname=excluded.nickname').run(owner,current);
      if (old && old!==current) {
        db.prepare('INSERT OR REPLACE INTO profile_previous_nicknames VALUES (?,?)').run(owner,old);
        const room = db.prepare('SELECT 1 FROM telegram_deposits WHERE owner=? LIMIT 1').get(owner) ? 2 : 1;
        db.prepare('INSERT INTO telegram_events(id,room,kind,owner,ref) VALUES (?,?,?,?,?)')
          .run(randomUUID(),room,'nickname',owner,JSON.stringify([old,current]));
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return current;
  }
  const identity = owner => {
    const account = accountFor.get(owner);
    if (!account) return `Гость · ${owner}`;
    const previous = db.prepare('SELECT nickname FROM profile_previous_nicknames WHERE owner=?').get(owner)?.nickname;
    return [
      `${nickname(owner) ?? fallbackNickname(account)} · ${account.email ?? "VK ID "+account.vk_id}`,
      previous && 'Предыдущий никнейм: '+previous,
      'ID гостя / аккаунта: '+owner,
      loginMethod(account)
    ].filter(Boolean).join('\n');
  };
  const supportRows = db.prepare('SELECT id,sender,body,mime,created FROM support_messages WHERE owner=? ORDER BY rowid');
  const insertSupport = db.prepare('INSERT OR IGNORE INTO support_messages VALUES (?,?,?,?,?,?,?)');
  const mediaTypes = new Set(['image/png','image/jpeg','image/webp','image/gif','video/mp4','audio/mpeg','audio/ogg','application/pdf']);
  function support(owner,input,ip) {
    if (!configured) throw new Error('Поддержка временно недоступна.');
    const body = typeof input.text === 'string' ? input.text.trim() : '';
    const media = input.media && mediaTypes.has(input.mime) && typeof input.media === 'string' ? Buffer.from(input.media,'base64') : null;
    if ((!body && !media?.length) || body.length > 3000 || media?.length > 3*1024*1024 || (input.media && !media)) throw new Error('Проверьте сообщение и вложение до 3 МБ.');
    const id = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      insertSupport.run(id,owner,'user',body,media ? input.mime : null,media,Date.now());
      if (ip) db.prepare('INSERT INTO support_context VALUES (?,?)').run(id,ip);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return supportRows.all(owner);
  }
  const supportMedia = (owner,id) => db.prepare('SELECT mime,media FROM support_messages WHERE owner=? AND id=?').get(owner,id);

  const endpoint = 'https://api.telegram.org/bot' + token + '/';
  async function api(method, params, upload) {
    let body = JSON.stringify(params);
    if (upload) {
      body = new FormData();
      for (const [key,value] of Object.entries(params)) body.append(key,typeof value==='object' ? JSON.stringify(value) : String(value));
      body.append('document',new Blob([upload.media],{type:upload.mime}),'novex-attachment.' + upload.mime.split('/')[1]);
    }
    const response = await fetch(endpoint+method,{method:'POST',headers:upload ? {} : {'Content-Type':'application/json'},
      body,signal:AbortSignal.timeout(method==='getUpdates' ? 35000 : 15000)});
    const data = await response.json();
    if (!data.ok) throw new Error('Telegram ' + method + ' failed (' + data.error_code + ')');
    return data.result;
  }
  const heading = text => [{type:'bold',offset:0,length:text.split('\n',1)[0].length}];
  const send = (chat,text,keys) => api('sendMessage',{chat_id:chat,text,entities:heading(text),protect_content:true,link_preview_options:{is_disabled:true},
    ...(keys ? {reply_markup:{inline_keyboard:keys}} : {})});
  const sendReport = (chat,text,keys) => api('sendMessage',{chat_id:chat,text,parse_mode:'HTML',protect_content:true,
    link_preview_options:{is_disabled:true},...(keys ? {reply_markup:{inline_keyboard:keys}} : {})});
  const userLabel = owner => {
    const account = accountFor.get(owner);
    return account
      ? '👤 '+escapeHtml(nickname(owner) ?? fallbackNickname(account))+ (account.email ? '\n✉️ '+escapeHtml(account.email) : '\n🔗 VK ID: '+escapeHtml(account.vk_id))
      : '👤 Гость\n<code>'+escapeHtml(owner)+'</code>';
  };
  const withdraw = id => db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
  const withdrawalStatus = {processing:'⏳ В обработке',paid:'✅ Выполнена',rejected:'❌ Отклонена'};
  function withdrawalKeys(row) {
    if (row.method==='card' && row.status==='processing') {
      return [
        [{text:'Посмотреть номер карты',url:'https://novex.us.com/withdrawal-card.html?id='+encodeURIComponent(row.id)}],
        [button('Получить одноразовый код','wc:'+row.id)],
        [button('Выполнить','wp:'+row.id),button('Отклонить','wr:'+row.id)]
      ];
    }
    if (row.status==='processing') return [[button('Выполнить','wp:'+row.id),button('Отклонить','wr:'+row.id)]];
    return [[button(withdrawalStatus[row.status],'wd:'+row.id)]];
  }
  const withdrawText = row => {
    const warning = risk(row.owner);
    return [
      'Заявка на вывод',
      `${withdrawalStatus[row.status]} · ${money(row.units)} USDT`,
      '',
      'Пользователь',
      identity(row.owner),`IP: ${row.client_ip || 'недоступен'}`,
      '',
      'Реквизиты',
      row.method==='card' ? `Карта · ${row.payout} ₽\nКарта: ${row.recipient}\nБанк: ${row.bank}` :
      row.method==='sbp' ? `СБП · ${row.payout} ₽\nТелефон: ${row.recipient}\nБанк: ${row.bank}` : `USDT BEP-20\n${row.recipient}`,
      '',
      `Номер заявки: ${row.id}`,
      ...(row.status==='rejected' ? ['Сумма возвращена на баланс.'] : []),
      warning ? '\n'+warning : null
    ].filter(line=>line!==null).join('\n');
  };
  async function deliver(event) {
    const chat = chats[event.room-1];
    if (event.kind==='account') {
      const warning = risk(event.owner);
      const message = [
        '<b>✨ Новый аккаунт NOVEX</b>\n'+(accountFor.get(event.owner)?.vk_id ? '🔗 Регистрация через VK ID' : '📧 Регистрация по электронной почте'),
        userLabel(event.owner)+'\n🔐 '+loginMethod(accountFor.get(event.owner)),
        '<b>🪪 ID гостя / аккаунта</b>\n<code>'+escapeHtml(event.owner)+'</code>',
        warning && '<b>⚠️ Проверка аккаунта</b>\n'+escapeHtml(warning)
      ].filter(Boolean).join('\n\n');
      return sendReport(chat,message);
    }
    if (event.kind==='basic') {
      const {activatedAt} = assets.node(event.owner);
      const ip = db.prepare('SELECT activation_ip FROM basic_nodes WHERE owner=?').get(event.owner)?.activation_ip;
      const warning = risk(event.owner);
      const account = accountFor.get(event.owner);
      const message = [
        '<b>🚀 AI НОДА · Basic запущена</b>' + (Number.isFinite(activatedAt) ? '\n🕒 '+dateLabel(activatedAt) : ''),
        userLabel(event.owner) + (account ? '\n🪪 ID NOVEX: <code>'+escapeHtml(event.owner)+'</code>' : ''),
        warning && '<b>⚠️ Проверка аккаунта</b>\n'+escapeHtml(warning)
      ].filter(Boolean).join('\n\n');
      const keys = ip ? [[{text:'🌍 Проверить геолокацию IP',url:'https://ipinfo.io/'+encodeURIComponent(ip)}]] : undefined;
      return sendReport(chat,message,keys);
    }
    if (event.kind==='email-visit') {
      return sendReport(chat,'<b>✉️ Переход на NOVEX из письма</b>\nТема: '+
        escapeHtml(emailSubjects.get(event.ref) ?? event.ref)+'\n🕒 '+dateLabel(Number(event.units))+
        '\n\n'+userLabel(event.owner)+'\n🪪 ID NOVEX: <code>'+escapeHtml(event.owner)+'</code>');
    }
    if (event.kind==='visit' || event.kind==='leave') {
      const title = event.kind==='visit' ? '🟢 Зашёл на сайт NOVEX' : '⚪ Покинул сайт NOVEX';
      const note = event.kind==='leave' ? '\n⏱ 90 секунд без активности' : '';
      return sendReport(chat,'<b>'+title+'</b>\n🕒 '+dateLabel(Number(event.ref))+note+
        '\n\n'+userLabel(event.owner)+'\n🪪 ID NOVEX: <code>'+escapeHtml(event.owner)+'</code>'+
        (risk(event.owner) ? '\n\n⚠️ '+escapeHtml(risk(event.owner)) : ''));
    }
    const row = event.kind==='withdrawal' ? withdraw(event.ref) : null;
    if (row) return send(chat,withdrawText(row),withdrawalKeys(row));
    if (event.kind==='support') {
      const msg = supportMedia(event.owner,event.ref);
      const {body,created} = db.prepare('SELECT body,created FROM support_messages WHERE id=?').get(event.ref);
      const ip = db.prepare('SELECT ip FROM support_context WHERE id=?').get(event.ref)?.ip;
      const account = accountFor.get(event.owner);
      const previous = db.prepare('SELECT nickname FROM profile_previous_nicknames WHERE owner=?').get(event.owner)?.nickname;
      const warning = risk(event.owner);
      const profile = [
        '<b>👤 Отправитель</b>',
        userLabel(event.owner),
        previous && 'Прежний ник: '+escapeHtml(previous),
        account && '🪪 ID гостя / аккаунта\n<code>'+escapeHtml(event.owner)+'</code>',
        account && '🔐 '+loginMethod(account),
        '🌐 IP: '+(ip ? '<code>'+escapeHtml(ip)+'</code>' : 'недоступен')
      ].filter(Boolean).join('\n');
      const message = [
        '<b>🎧 Обращение в поддержку</b>\n🕒 '+dateLabel(created),
        '<b>💬 Сообщение</b>\n'+(body ? '<blockquote>'+escapeHtml(body)+'</blockquote>' : '📎 Только вложение')+
          (body && msg.media ? '\n📎 Прикреплён файл' : ''),
        profile,
        warning && '<b>⚠️ Проверка аккаунта</b>\n'+escapeHtml(warning)
      ].filter(Boolean).join('\n\n');
      const keys = [[button('↩️ Ответить','sr:'+event.ref)]];
      if (ip) keys.push([{text:'🌍 Проверить геолокацию IP',url:'https://ipinfo.io/'+encodeURIComponent(ip)}]);
      const notice = await sendReport(chat,message,keys);
      if (msg.media) await api('sendDocument',{chat_id:chat,caption:'📎 Вложение к обращению',reply_parameters:{message_id:notice.message_id},protect_content:true},msg);
      return;
    }
    if (event.kind==='node') {
      const node = paidNodes.list(event.owner).find(node=>node.id===event.ref);
      const warning = risk(event.owner);
      const message = [
        '<b>🚀 Нода запущена</b>\n<b>'+escapeHtml(node?.name ?? 'Нода NOVEX')+'</b>',
        [
          Number.isFinite(node?.activatedAt) && '🕒 '+dateLabel(node.activatedAt),
          event.units && '💰 Стоимость: <b>'+reportAmount(event.units)+'</b>'
        ].filter(Boolean).join('\n'),
        userLabel(event.owner)+'\n🪪 ID NOVEX: <code>'+escapeHtml(event.owner)+'</code>\n🔐 '+loginMethod(accountFor.get(event.owner)),
        warning && '<b>⚠️ Проверка аккаунта</b>\n'+escapeHtml(warning)
      ].filter(Boolean).join('\n\n');
      return sendReport(chat,message);
    }
    if (event.kind==='deposit') {
      const warning = risk(event.owner);
      const hash = event.ref;
      const hasTransaction = /^0x[a-fA-F0-9]{64}$/.test(hash);
      const message = [
        '<b>✅ Депозит зачислен</b>\n💰 Сумма: <b>'+reportAmount(event.units)+'</b> · BEP-20',
        hasTransaction && '🔗 Транзакция: <code>'+hash.slice(0,8)+'…'+hash.slice(-6)+'</code>',
        '<b>👤 Получатель</b>\n'+userLabel(event.owner)+'\n🪪 ID NOVEX: <code>'+escapeHtml(event.owner)+'</code>',
        warning && '<b>⚠️ Проверка аккаунта</b>\n'+escapeHtml(warning)
      ].filter(Boolean).join('\n\n');
      const keys = hasTransaction ? [[{text:'🔍 Открыть в BscScan',url:'https://bscscan.com/tx/'+hash}]] : undefined;
      return sendReport(chat,message,keys);
    }
    const who = [identity(event.owner),risk(event.owner)].filter(Boolean).join('\n');
    const title = 'Изменён никнейм\n'+JSON.parse(event.ref).join(' → ');
    await send(chat,title+'\n\nПользователь\n'+who);
  }
  const eventBatch = db.prepare("SELECT * FROM telegram_events WHERE sent=0 AND kind<>'basic-review' AND retry_at<=? ORDER BY rowid LIMIT 10");
  async function drain() {
    for (const event of eventBatch.all(Date.now())) {
      try { await deliver(event); db.prepare('UPDATE telegram_events SET sent=1 WHERE id=?').run(event.id); }
      catch { db.prepare('UPDATE telegram_events SET retry_at=? WHERE id=?').run(Date.now()+60000,event.id); }
    }
  }

  const prompts = db.prepare('SELECT * FROM telegram_prompts WHERE chat=? AND message=? AND actor=? AND expires>?');
  async function prompt(chat,actor,action,text,ref=null) {
    const msg = await api('sendMessage',{chat_id:chat,text,protect_content:true,reply_markup:{force_reply:true}});
    db.prepare('INSERT OR REPLACE INTO telegram_prompts VALUES (?,?,?,?,?,?)').run(chat,msg.message_id,actor,action,ref,Date.now()+900000);
  }
  const lookup = db.prepare(`SELECT owner FROM email_accounts WHERE email=lower(?) OR lower(substr(email,1,instr(email,'@')-1))=lower(?)
    UNION SELECT owner FROM profile_nicknames WHERE lower(nickname)=lower(?)
    UNION SELECT owner FROM basic_nodes WHERE owner=?
    UNION SELECT owner FROM support_messages WHERE owner=?
    UNION SELECT owner FROM telegram_deposits WHERE owner=?
    UNION SELECT owner FROM email_accounts WHERE owner=?
    UNION SELECT owner FROM vk_accounts WHERE owner=? OR vk_id=? OR lower(nickname)=lower(?) LIMIT 2`);
  function nodes(owner) {
    const basic = assets.node(owner);
    return [...(basic.deadline ? [{
      id:'basic',name:'AI НОДА · Basic',activatedAt:basic.activatedAt,endAt:basic.deadline,claimed:basic.claimed,status:basic.pausedAt ? 'inactive' : basic.deadline <= Date.now() ? 'done' : 'active'
    }] : []),...paidNodes.list(owner)];
  }
  const usersPageSize = 5;
  const basicActivationCutoff = Date.parse('2026-12-10T00:00:00+01:00');
  const basicOwnerCount = db.prepare('SELECT COUNT(*) AS count FROM basic_nodes WHERE activated_at>=?');
  const basicOwners = db.prepare(`
    SELECT rowid AS id,owner FROM basic_nodes WHERE activated_at>=?
    ORDER BY activated_at DESC,owner LIMIT ? OFFSET ?
  `);
  const basicOwner = db.prepare('SELECT owner FROM basic_nodes WHERE rowid=? AND activated_at>=?');
  function pageNumber(value, pages) {
    return Math.max(1,Math.min(pages,Number(value) || 1));
  }
  function pageButtons(page,pages,target) {
    return [
      ...(page>1 ? [button('<',target(page-1))] : []),
      button(String(page),'users-page'),
      ...(page<pages ? [button('>',target(page+1))] : [])
    ];
  }
  function editUsersMessage(chat,message,text,keys) {
    return api('editMessageText',{chat_id:chat,message_id:message,text,parse_mode:'HTML',
      link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:keys}});
  }
  const mainMenu = () => Object.entries(commands).map(([key,label])=>[button(label,'cmd:'+key)]);
  function showUsers(chat,message,requestedPage) {
    const {count} = basicOwnerCount.get(basicActivationCutoff);
    const pages = Math.max(1,Math.ceil(count/usersPageSize));
    const page = pageNumber(requestedPage,pages);
    const keys = basicOwners.all(basicActivationCutoff,usersPageSize,(page-1)*usersPageSize).map(({id,owner})=>{
      const account = accountFor.get(owner);
      const label = nickname(owner) || fallbackNickname(account) ||
        (account ? 'VK ID '+account.vk_id : 'Гость '+owner.slice(0,12));
      return [button(label,'user:'+id+':'+page+':1')];
    });
    if (count) keys.push(pageButtons(page,pages,index=>'users:'+index));
    keys.push([button('‹ Меню NOVEX','users-menu')]);
    return editUsersMessage(chat,message,count ? '<b>👤 Пользователи</b>\nЗапустили Basic с 10 декабря: '+count :
      '<b>👤 Пользователи</b>\nС 10 декабря никто не запускал ноду Basic.',keys);
  }
  function nodeReport(node) {
    const launchedAt = node.activatedAt ?? node.startAt;
    const complete = node.status==='done';
    const reward = node.id==='basic' ? (node.claimed ? 'Забрана' : 'Не забрана') :
      (complete && node.paidHours===node.hours ? 'Забрана' : node.paidHours>0 ? 'Частично забрана' : 'Не забрана');
    return [
      '<b>'+escapeHtml(node.name)+'</b>',
      'Статус: '+(node.status==='active' ? '🟢 В работе' : statuses[node.status]),
      'Запуск: '+(Number.isFinite(launchedAt) ? dateLabel(launchedAt) : '—'),
      (complete ? 'Завершение: ' : 'Плановое завершение: ')+
        (Number.isFinite(node.endAt) && node.status!=='inactive' ? dateLabel(node.endAt) : '—'),
      'Награда: '+reward
    ].join('\n');
  }
  function showUser(chat,message,id,listPage,requestedPage) {
    const row = basicOwner.get(id,basicActivationCutoff);
    if (!row) return showUsers(chat,message,listPage);
    const {owner} = row;
    const list = nodes(owner).filter(node=>node.status!=='pending');
    const pages = Math.max(1,Math.ceil(list.length/usersPageSize));
    const page = pageNumber(requestedPage,pages);
    const balance = availableUsdt(owner);
    const offset = (page-1)*usersPageSize;
    const text = '<b>Карточка NOVEX</b>\n'+userLabel(owner)+'\n💰 Доступный баланс: <b>'+
      reportAmount(balance>0n ? balance : 0n)+'</b>\n\n'+
      list.slice(offset,offset+usersPageSize).map(nodeReport).join('\n\n');
    const keys = [];
    if (pages>1) keys.push(pageButtons(page,pages,index=>'user:'+id+':'+listPage+':'+index));
    const warning = risk(owner);
    if (warning) keys.push([button('⚠️ Возможный абуз','user-risk:'+id+':'+listPage+':1')]);
    keys.push([button('‹ Пользователи','users:'+listPage)]);
    return editUsersMessage(chat,message,text+(warning ? '\n\n<b>⚠️ Проверка аккаунта</b>\n'+escapeHtml(warning) : ''),keys);
  }
  function showUserRisk(chat,message,id,listPage,requestedPage) {
    const row = basicOwner.get(id,basicActivationCutoff);
    if (!row) return showUsers(chat,message,listPage);
    const {owner} = row;
    const warning = risk(owner);
    const related = warning ? relatedAccounts(owner) : [];
    const pages = Math.max(1,Math.ceil(related.length/usersPageSize));
    const page = pageNumber(requestedPage,pages);
    const offset = (page-1)*usersPageSize;
    const entries = related.slice(offset,offset+usersPageSize).map(match=>[
      userLabel(match.owner),
      accountFor.get(match.owner) && 'ID NOVEX: <code>'+escapeHtml(match.owner)+'</code>',
      'Совпадения: '+escapeHtml([...match.labels].join(', ')),
      match.observed>0 && 'Последнее наблюдение по связанному ID: '+dateLabel(match.observed)
    ].filter(Boolean).join('\n'));
    const keys = [];
    if (pages>1) keys.push(pageButtons(page,pages,index=>'user-risk:'+id+':'+listPage+':'+index));
    keys.push([button('‹ Карточка','user:'+id+':'+listPage+':1'),button('‹ Пользователи','users:'+listPage)]);
    const text = ['<b>⚠️ Проверка аккаунта</b>\n'+userLabel(owner),
      warning ? escapeHtml(warning) : 'Совпадений для проверки сейчас нет.',
      related.length && '<b>Возможные связи ('+related.length+')</b>\n'+entries.join('\n\n')
    ].filter(Boolean).join('\n\n');
    return editUsersMessage(chat,message,text,keys);
  }
  // Store opaque short tokens for callback payloads (Telegram limits these to 64 bytes).
  db.exec('CREATE TABLE IF NOT EXISTS telegram_actions (id TEXT PRIMARY KEY,owner TEXT NOT NULL,node TEXT NOT NULL)');
  function nodeButton(owner,node) {
    const id = randomUUID();
    db.prepare('INSERT INTO telegram_actions VALUES (?,?,?)').run(id,owner,node.id);
    return [button(node.name,'ns:'+id)];
  }
  async function nodeStatus(chat,id,operation) {
    const action = db.prepare('SELECT * FROM telegram_actions WHERE id=?').get(id);
    if (!action) return;
    if (operation!=='ns') {
      const service = action.node==='basic' ? assets : paidNodes;
      if (action.node==='basic') service.setPaused(action.owner,operation==='np');
      else service.setPaused(action.owner,action.node,operation==='np');
    }
    const node = nodes(action.owner).find(node=>node.id===action.node);
    if (!node) return;
    await send(chat,'🖥 '+node.name+'\n'+statuses[node.status],node.status==='active' ? [[button('Приостановить','np:'+id)]] :
      node.status==='inactive' ? [[button('Активировать','nr:'+id)]] : undefined);
  }
  async function handlePrompt(chat,actor,context,msg) {
    const value = msg.text?.trim() || '';
    if (context.action==='reply') {
      const original = db.prepare("SELECT owner FROM support_messages WHERE id=? AND sender='user'").get(context.ref);
      if (!original) return;
      const file = msg.photo?.at(-1) ?? msg.video ?? msg.audio ?? msg.voice ?? msg.document;
      const text = value || msg.caption || '';
      let attachment = null;
      if (file) {
        const mime = msg.photo ? 'image/jpeg' : file.mime_type;
        if (!mediaTypes.has(mime) || !file.file_size || file.file_size>3*1024*1024) throw new Error('Этот файл не поддерживается или превышает 3 МБ.');
        const {file_path} = await api('getFile',{file_id:file.file_id});
        const response = await fetch('https://api.telegram.org/file/bot'+token+'/'+file_path,{signal:AbortSignal.timeout(10000)});
        if (!response.ok) throw new Error('Вложение не загрузилось.');
        attachment = {mime,media:Buffer.from(await response.arrayBuffer())};
        if (attachment.media.length>3*1024*1024) throw new Error('Вложение превышает 3 МБ.');
      }
      if (!text && !attachment) throw new Error('Добавьте текст или вложение.');
      insertSupport.run('reply:'+chat+':'+msg.message_id,original.owner,'operator',text,attachment?.mime ?? null,attachment?.media ?? null,Date.now());
      await send(chat,'✅ Ответ сохранён в чате пользователя.');
      return;
    }
    if (context.action==='amount') {
      if (!/^\d{1,9}(?:[.,]\d{1,2})?$/.test(value)) throw new Error('Введите положительную сумму в USDT, до двух знаков после точки.');
      const units = parseUnits(value.replace(',','.'),18);
      if (units <= 0n) throw new Error('Сумма должна быть больше нуля.');
      db.prepare('INSERT OR IGNORE INTO telegram_credits VALUES (?,?,?,?,?)')
        .run(chat+':'+msg.message_id,context.ref,String(units),actor,Date.now());
      await sendReport(chat,'<b>✅ Баланс пополнен</b>\n\n'+userLabel(context.ref)+'\n\n💰 Сумма: <b>'+reportAmount(units)+'</b>');
      return;
    }
    const rows = lookup.all(value,value,value,value,value,value,value,value,value,value);
    if (rows.length!==1) throw new Error(rows.length ? 'Найдено несколько пользователей. Укажите точную почту.' : 'Пользователь не найден.');
    const {owner} = rows[0];
    if (context.action==='credit') {
      const account = accountFor.get(owner);
      const recipient = account ? (nickname(owner) ?? fallbackNickname(account))+' · '+(account.email ?? 'VK ID '+account.vk_id) : 'Гость · '+owner;
      return prompt(chat,actor,'amount','➕ Начисление на баланс\n\n👤 '+recipient+'\n\nВведите сумму в USDT.',owner);
    }
    if (context.action==='pause') {
      const list = nodes(owner).filter(node=>['active','inactive'].includes(node.status));
      return send(chat,list.length ? '🖥 Выберите ноду' : '📭 Нет активных или приостановленных нод.',list.map(node=>nodeButton(owner,node)));
    }
    const entries = {
      deposits:()=>db.prepare('SELECT hash,units FROM telegram_deposits WHERE owner=?').all(owner)
        .map(row=>{
          const hash = row.hash;
          const transaction = /^0x[a-fA-F0-9]{64}$/.test(hash ?? '')
            ? '<a href="https://bscscan.com/tx/'+hash+'">'+hash.slice(0,8)+'…'+hash.slice(-6)+'</a>'
            : '—';
          return '🟢 <b>+'+reportAmount(row.units)+'</b> · BEP-20\n🔗 '+transaction;
        })
        .concat(db.prepare('SELECT units,created FROM telegram_credits WHERE owner=? ORDER BY created DESC').all(owner)
          .map(row=>'➕ <b>+'+reportAmount(row.units)+'</b> · Ручное начисление\n🕒 '+dateLabel(row.created))),
      nodes:()=>nodes(owner).map(node=>[
        '<b>'+escapeHtml(node.name)+'</b>',
        statuses[node.status],
        Number.isFinite(node.activatedAt) && '▶️ Активация: '+dateLabel(node.activatedAt),
        node.status==='done' && Number.isFinite(node.endAt) && '🏁 Завершение: '+dateLabel(node.endAt)
      ].filter(Boolean).join('\n')),
      withdrawals:()=>db.prepare('SELECT * FROM withdrawals WHERE owner=? ORDER BY created_at DESC').all(owner)
        .map(row=>[
          withdrawalStatus[row.status]+' · <b>'+reportAmount(row.units)+'</b>',
          '🕒 '+dateLabel(row.created_at)+' · '+(row.method==='card' ? 'Карта' : row.method==='sbp' ? 'СБП' : 'BEP-20'),
          '№ <code>'+escapeHtml(row.id)+'</code>'
        ].join('\n'))
    }[context.action]();
    const title = '<b>'+commands[context.action]+'</b>';
    const intro = title+'\n\n'+userLabel(owner)+'\n\n';
    if (!entries.length) return sendReport(chat,intro+'📭 Записей пока нет.');
    const pageSize = 10;
    const pages = Math.ceil(entries.length/pageSize);
    for (let index=0;index<pages;index++) {
      const start=index*pageSize;
      const summary = '📋 Всего записей: '+entries.length+(pages>1 ? ' · '+(index+1)+'/'+pages : '');
      await sendReport(chat,intro+summary+'\n\n'+entries.slice(start,start+pageSize).join('\n\n'));
    }
  }
  async function update(item) {
    const callback = item.callback_query;
    const message = callback?.message ?? item.message;
    const actor = String((callback?.from ?? message?.from)?.id ?? '');
    const chat = String(message?.chat?.id ?? '');
    if (!actor || !chats.includes(chat) || (message?.sender_chat && !callback)) return;
    if (!callback && !message.reply_to_message && !/^\//.test(message.text ?? '')) return;
    const member = await api('getChatMember',{chat_id:chat,user_id:actor});
    if (!['administrator','creator'].includes(member.status)) {
      if (callback) await api('answerCallbackQuery',{callback_query_id:callback.id,text:'Действие доступно администратору чата.'});
      return;
    }
    try {
      if (callback) {
        if (callback.data?.startsWith('wc:')) {
          const id = callback.data.slice(3);
          const event = db.prepare('SELECT room FROM telegram_events WHERE id=?').get('withdrawal:'+id);
          const row = event && chat===chats[event.room-1] ? withdraw(id) : null;
          const text = row?.method==='card' && row.status==='processing'
            ? 'Код: '+issueCardCode(id)+' · действует 2 минуты'
            : 'Заявка на карту уже закрыта или недоступна.';
          await api('answerCallbackQuery',{callback_query_id:callback.id,text,show_alert:true,cache_time:0});
          return;
        }
        await api('answerCallbackQuery',{callback_query_id:callback.id});
        const [action,id,listPage,detailPage] = (callback.data ?? '').split(':');
        if (chat===chats[1]) {
          if (action==='cmd' && id==='users') return await showUsers(chat,message.message_id,1);
          if (action==='users' && /^\d{1,12}$/.test(id ?? '')) {
            return await showUsers(chat,message.message_id,id);
          }
          if (['user','user-risk'].includes(action) && /^\d{1,15}$/.test(id ?? '') &&
              /^\d{1,12}$/.test(listPage ?? '') && /^\d{1,12}$/.test(detailPage ?? '')) {
            const showCard = action==='user-risk' ? showUserRisk : showUser;
            return await showCard(chat,message.message_id,Number(id),listPage,detailPage);
          }
          if (action==='users-menu') return await editUsersMessage(chat,message.message_id,'<b>Меню NOVEX</b>',mainMenu());
          if (action==='users-page') return;
        }
        if (chat===chats[1] && ['ns','np','nr'].includes(action)) return await nodeStatus(chat,id,action);
        if (chat===chats[1] && action==='ba') {
          await api('editMessageReplyMarkup',{chat_id:chat,message_id:message.message_id,reply_markup:{inline_keyboard:[]}});
          await send(chat,'ℹ️ Награды Basic теперь доступны без одобрения. Отметки проверки указаны в заявках на вывод.');
          return;
        }
        if (chat===chats[1] && action==='cmd' && Object.hasOwn(commands,id)) return await prompt(chat,actor,id,'🔎 Введите никнейм, email или ID гостя.');
        if (chat===chats[2] && action==='sr') return await prompt(chat,actor,'reply','Ответьте на это сообщение текстом или вложением.',id);
        if (['wp','wr'].includes(action)) {
          const event = db.prepare("SELECT room FROM telegram_events WHERE id=?").get('withdrawal:'+id);
          if (!event || chat!==chats[event.room-1]) return;
          const row = withdraw(id);
          if (!row) return;
          if (row.status==='processing') {
            const paid = action==='wp';
            withdrawals.resolve(id,paid ? 'paid' : 'rejected',paid ? 'telegram:'+id : null);
          }
          const updated = withdraw(id);
          const text = withdrawText(updated);
          await api('editMessageText',{chat_id:chat,message_id:message.message_id,text,entities:heading(text),
            link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:withdrawalKeys(updated)}});
        }
        return;
      }
      if (chat===chats[1] && /^\/menu(?:@\w+)?$/.test(message.text ?? '')) {
        await send(chat,'Меню NOVEX',mainMenu());
        return;
      }
      const context = prompts.get(chat,message.reply_to_message?.message_id ?? 0,actor,Date.now());
      if (context) {
        await handlePrompt(chat,actor,context,message);
        db.prepare('DELETE FROM telegram_prompts WHERE chat=? AND message=?').run(chat,context.message);
      }
    } catch (error) {
      await send(chat,/^Telegram /.test(error.message) ? 'Действие не удалось завершить.' : error.message.slice(0,300));
    }
  }
  async function poll() {
    let offset = Number(db.prepare("SELECT value FROM settings WHERE name='telegram_offset'").get()?.value ?? 0);
    try {
      const updates = await api('getUpdates',{offset,timeout:20,allowed_updates:['message','callback_query']});
      for (const item of updates) {
        await update(item);
        offset = item.update_id+1;
        db.prepare("INSERT OR REPLACE INTO settings VALUES ('telegram_offset',?)").run(String(offset));
      }
    } catch { console.error('Telegram polling unavailable'); }
    setTimeout(poll,1500).unref();
  }
  if (configured) {
    let sending = false;
    setInterval(async () => {
      if (sending) return;
      sending = true;
      try { closeExpiredVisits(); await drain(); } finally { sending = false; }
    },3000).unref();
    void api('setMyCommands',{scope:{type:'chat',chat_id:chats[1]},commands:[{command:'menu',description:'Меню NOVEX'}]})
      .catch(()=>console.error('Telegram menu setup unavailable'));
    void poll();
  }
  return {reportVisit,reportEmailVisit,observeRisk,credits,nickname,setNickname,support,supportRows:owner=>supportRows.all(owner),supportMedia};
}
