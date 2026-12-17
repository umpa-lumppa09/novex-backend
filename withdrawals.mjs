import {createCipheriv,createDecipheriv,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {formatUnits, getAddress, parseUnits, ZeroAddress} from 'ethers';

const tokenScale = 10n ** 18n;
const quoteScale = 1000000n;
const active = "status IN ('processing','paid')";

export class WithdrawalError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function createRubQuote(fetchPrice = fetch) {
  let cached;
  let pending;
  return function quote() {
    if (cached && Date.now() - cached.fetchedAt < 60000) return Promise.resolve(cached);
    pending ??= (async () => {
      const response = await fetchPrice('https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=rub&include_last_updated_at=true',{signal:AbortSignal.timeout(5500)});
      if (!response.ok) throw new Error('Price feed unavailable');
      const {tether} = await response.json();
      const updatedAt = Number(tether?.last_updated_at)*1000;
      const price = Number(tether?.rub);
      if (!Number.isFinite(price) || price <= 0 || !updatedAt || updatedAt > Date.now()+60000 || Date.now()-updatedAt > 600000) {
        throw new Error('Price feed is stale');
      }
      cached = {rate:price.toFixed(6),updatedAt:new Date(updatedAt).toISOString(),fetchedAt:Date.now()};
      return cached;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}

function parseAmount(value, digits) {
  const pattern = new RegExp('^\\d{1,12}(?:\\.\\d{1,' + digits + '})?$');
  if (typeof value !== 'string' || !pattern.test(value)) throw new WithdrawalError('Проверьте сумму вывода.');
  const units = parseUnits(value,digits);
  if (units <= 0n) throw new WithdrawalError('Введите сумму больше нуля.');
  return units;
}

export function makeWithdrawals(db, quote = createRubQuote()) {
  db.exec(`CREATE TABLE IF NOT EXISTS withdrawals (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_id TEXT NOT NULL,
    method TEXT NOT NULL, units TEXT NOT NULL, payout TEXT NOT NULL,
    recipient TEXT NOT NULL, bank TEXT, rate TEXT, created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'processing', reference TEXT UNIQUE,
    UNIQUE(owner,request_id)
  );
  CREATE INDEX IF NOT EXISTS withdrawals_owner ON withdrawals(owner,created_at);`);
  if (!db.prepare('PRAGMA table_info(withdrawals)').all().some(column => column.name === 'client_ip')) {
    db.exec('ALTER TABLE withdrawals ADD COLUMN client_ip TEXT');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS withdrawal_cards (
    id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, encrypted TEXT,
    FOREIGN KEY(id) REFERENCES withdrawals(id)
  )`);
  const keyText = process.env.WITHDRAWAL_CARD_KEY?.trim() ?? '';
  const key = /^[0-9a-f]{64}$/i.test(keyText) ? Buffer.from(keyText,'hex') : null;
  const cardDetails = db.prepare('SELECT * FROM withdrawal_cards WHERE id=?');
  function encryptCard(number,id) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(number,'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
  }
  function revealCard(id) {
    const row = byId.get(id);
    const card = cardDetails.get(id);
    if (row?.method !== 'card' || row.status !== 'processing' || !card?.encrypted) {
      throw new WithdrawalError('Реквизиты заявки недоступны.',404);
    }
    if (!key) throw new WithdrawalError('Ключ обработки заявок недоступен.',503);
    const data = Buffer.from(card.encrypted,'base64');
    const cipher = createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
    cipher.setAAD(Buffer.from(id));
    cipher.setAuthTag(data.subarray(12,28));
    return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8');
  }
  const byRequest = db.prepare('SELECT * FROM withdrawals WHERE owner=? AND request_id=?');
  const byId = db.prepare('SELECT * FROM withdrawals WHERE id=?');

  function publicRow(row) {
    return {
      id:row.id, method:row.method, amount:formatUnits(row.units,18),
      payout:row.payout, status:row.status, createdAt:new Date(row.created_at).toISOString()
    };
  }

  function spent(owner) {
    return db.prepare('SELECT units FROM withdrawals WHERE owner=? AND ' + active).all(owner)
      .reduce((sum,row) => sum + BigInt(row.units),0n);
  }

  async function create(owner,input,credited,clientIp=null) {
    if (typeof input.requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(input.requestId)) {
      throw new WithdrawalError('Некорректный номер заявки.');
    }
    let units;
    let payout;
    let recipient;
    let cardNumber;
    let fingerprint;
    let bank = null;
    let rate = null;
    if (input.method === 'bep20') {
      units = parseAmount(input.amount,18);
      payout = formatUnits(units,18);
      try { recipient = getAddress(input.recipient); }
      catch { throw new WithdrawalError('Проверьте адрес BNB Smart Chain.'); }
      if (recipient === ZeroAddress) throw new WithdrawalError('Проверьте адрес BNB Smart Chain.');
    } else if (input.method === 'sbp' || input.method === 'card') {
      const kopecks = parseAmount(input.amount,2);
      payout = formatUnits(kopecks,2);
      if (input.method === 'card') {
        if (!key) throw new WithdrawalError('Вывод на карту пока недоступен.',503);
        cardNumber = typeof input.recipient === 'string' ? input.recipient.replace(/[ -]/g,'') : '';
        if (!/^[1-9][0-9]{12,18}$/.test(cardNumber) ||
            [...cardNumber].reverse().reduce((sum,digit,index) => {
              const value = Number(digit)*(index%2 ? 2 : 1);
              return sum+(value>9 ? value-9 : value);
            },0)%10 !== 0) throw new WithdrawalError('Проверьте номер карты.');
        recipient = '•••• '+cardNumber.slice(-4);
        fingerprint = createHmac('sha256',key).update('withdrawal-card:'+cardNumber).digest('hex');
      } else {
        const phone = typeof input.recipient === 'string' ? input.recipient.replace(/[\s()-]/g,'') : '';
        if (!/^(\+7|8)[0-9]{10}$/.test(phone)) throw new WithdrawalError('Проверьте номер телефона.');
        recipient = '+7' + phone.slice(-10);
      }
      bank = typeof input.bank === 'string' ? input.bank.trim() : '';
      if (bank.length < 2 || bank.length > 80 || /[\x00-\x1f\x7f]/.test(bank)) {
        throw new WithdrawalError('Укажите банк получателя.');
      }
    } else {
      throw new WithdrawalError('Выберите способ вывода.');
    }
    function priorResult(row) {
      if (row.method !== input.method || row.payout !== payout || row.recipient !== recipient || row.bank !== bank ||
          (cardNumber && cardDetails.get(row.id)?.fingerprint !== fingerprint)) {
        throw new WithdrawalError('Этот номер уже использован для другой заявки.',409);
      }
      return publicRow(row);
    }
    const prior = byRequest.get(owner,input.requestId);
    if (prior) return priorResult(prior);

    if (input.method === 'sbp' || input.method === 'card') {
      let current;
      try { current = await quote(); }
      catch { throw new WithdrawalError('Курс USDT/RUB временно недоступен.',503); }
      if (input.rate !== current.rate) throw new WithdrawalError('Курс изменился. Проверьте сумму и отправьте заявку ещё раз.',409);
      rate = current.rate;
      const denominator = 100n * parseUnits(rate,6);
      const numerator = parseUnits(payout,2) * quoteScale * tokenScale;
      units = (numerator + denominator - 1n) / denominator;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const old = byRequest.get(owner,input.requestId);
      if (old) {
        const result = priorResult(old);
        db.exec('COMMIT');
        return result;
      }
      if (units > credited(owner) - spent(owner)) throw new WithdrawalError('Недостаточно средств для вывода.',409);
      const id = randomUUID();
      db.prepare(`INSERT INTO withdrawals (id,owner,request_id,method,units,payout,recipient,bank,rate,created_at,client_ip)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id,owner,input.requestId,input.method,String(units),payout,recipient,bank,rate,Date.now(),clientIp);
      if (cardNumber) db.prepare('INSERT INTO withdrawal_cards VALUES (?,?,?)')
        .run(id,fingerprint,encryptCard(cardNumber,id));
      const result = publicRow(byId.get(id));
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function history(owner) {
    return db.prepare('SELECT * FROM withdrawals WHERE owner=? ORDER BY created_at DESC LIMIT 30').all(owner).map(publicRow);
  }

  function pending() {
    return db.prepare("SELECT * FROM withdrawals WHERE status='processing' ORDER BY created_at LIMIT 100").all()
      .map(row => ({...publicRow(row),recipient:row.recipient,bank:row.bank,rate:row.rate}));
  }

  function resolve(id,status,reference) {
    if (!['paid','rejected'].includes(status)) throw new WithdrawalError('Выберите итог обработки.');
    const row = byId.get(id);
    if (!row || row.status !== 'processing') throw new WithdrawalError('Заявка уже обработана или не найдена.',409);
    if (status === 'paid' && (typeof reference !== 'string' || !/^[\p{L}\p{N}._:/ -]{4,120}$/u.test(reference))) {
      throw new WithdrawalError('Укажите номер операции или хеш выплаты.');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (status === 'paid' && db.prepare('SELECT 1 FROM withdrawals WHERE reference=?').get(reference)) {
        throw new WithdrawalError('Эта выплата уже привязана к заявке.',409);
      }
      const result = db.prepare("UPDATE withdrawals SET status=?,reference=? WHERE id=? AND status='processing'")
        .run(status,status === 'paid' ? reference : null,id);
      if (!result.changes) throw new WithdrawalError('Заявка уже обработана.',409);
      db.prepare('UPDATE withdrawal_cards SET encrypted=NULL WHERE id=?').run(id);
      db.exec('COMMIT');
      return publicRow(byId.get(id));
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {create,spent,history,quote,pending,resolve,revealCard};
}
