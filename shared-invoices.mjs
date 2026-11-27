import { randomInt, randomUUID } from 'node:crypto';
import { Interface, formatUnits, zeroPadValue } from 'ethers';
import QRCode from 'qrcode';

const events = new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)']);
const topic = events.getEvent('Transfer').topicHash;
const tokenUnits = 10n ** 18n;
const tenThousandth = tokenUnits / 10000n;
const quoteBase = 10n * tenThousandth;

export function sharedInvoices(db, provider, token, recipient) {
  db.exec(`CREATE TABLE IF NOT EXISTS shared_invoices (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
    requested TEXT NOT NULL, quoted TEXT NOT NULL UNIQUE, first_block INTEGER NOT NULL,
    expires INTEGER NOT NULL, hash TEXT, log_index INTEGER, status TEXT NOT NULL DEFAULT 'pending',
    UNIQUE(hash, log_index)
  );
  CREATE TABLE IF NOT EXISTS shared_scan (id INTEGER PRIMARY KEY CHECK(id=1), next_block INTEGER NOT NULL);`);
  if (!db.prepare('PRAGMA table_info(shared_invoices)').all().some(column => column.name === 'credited_at')) {
    db.exec('ALTER TABLE shared_invoices ADD COLUMN credited_at INTEGER');
  }
  const lookup = db.prepare('SELECT * FROM shared_invoices WHERE id=? AND owner=?');
  const quoteLookup = db.prepare('SELECT * FROM shared_invoices WHERE quoted=?');
  const qr = QRCode.toDataURL(recipient,{margin:3,errorCorrectionLevel:'M'});

  async function create(owner, requestId, units) {
    const first = await provider.getBlockNumber() + 1;
    const requested = units.toString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const old = db.prepare('SELECT * FROM shared_invoices WHERE request_id=?').get(requestId);
      if (old) {
        if (old.owner !== owner || old.requested !== requested) throw new Error('Invalid invoice request.');
        db.exec('COMMIT');
        return old;
      }
      if (units < tokenUnits || units % tokenUnits !== 0n) {
        throw Object.assign(new Error('Введите целую сумму пополнения в USDT.'), {code:'INVOICE_WHOLE_AMOUNT'});
      }
      const choices = Array.from({length:10}, (_,digit) =>
        (units + quoteBase + BigInt(digit) * tenThousandth).toString())
        .filter(value => !quoteLookup.get(value));
      if (!choices.length) {
        throw Object.assign(new Error('Для этой суммы закончились уникальные реквизиты. Выберите другую целую сумму.'), {code:'INVOICE_QUOTES_EXHAUSTED'});
      }
      const quote = choices[randomInt(choices.length)];
      const id = randomUUID();
      db.prepare('INSERT INTO shared_invoices (id,owner,request_id,requested,quoted,first_block,expires) VALUES (?,?,?,?,?,?,?)')
        .run(id,owner,requestId,requested,quote,first,Date.now()+30*60*1000);
      db.prepare('INSERT OR IGNORE INTO shared_scan VALUES (1,?)').run(first);
      db.exec('COMMIT');
      return lookup.get(id,owner);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function read(row, includeQr = false) {
    const status = row.status === 'pending' && Date.now() > row.expires ? 'expired' : row.status;
    const amount = formatUnits(row.quoted,18);
    const [whole, fraction] = amount.split('.');
    const remainder = BigInt(row.quoted) % tokenUnits;
    const isNewQuote = remainder >= quoteBase && remainder < 2n * quoteBase && remainder % tenThousandth === 0n;
    const digits = isNewQuote ? 4 : remainder % (tokenUnits / 100n) === 0n ? 2 : 0;
    const exact = whole + '.' + fraction.padEnd(digits,'0');
    return {
      id:row.id, address:recipient, amount:exact, requested:formatUnits(row.requested,18),
      expiresAt:new Date(row.expires).toISOString(), status, hash:row.hash,
      ...(includeQr ? { qr:includeQr } : {})
    };
  }

  async function logs(fromBlock,toBlock) {
    if (fromBlock > toBlock) return [];
    return provider.getLogs({address:token,topics:[topic,null,zeroPadValue(recipient,32)],fromBlock,toBlock});
  }

  function match(log) {
    const parsed = events.parseLog(log);
    const row = parsed && quoteLookup.get(parsed.args.value.toString());
    return row && row.first_block <= log.blockNumber && row.status !== 'credited' ? row : null;
  }

  async function scan() {
    const state = db.prepare('SELECT next_block FROM shared_scan WHERE id=1').get();
    if (!state) return;
    const [finalized, latest] = await Promise.all([provider.getBlock('finalized'),provider.getBlockNumber()]);
    if (!finalized) return;
    const end = Math.min(state.next_block+999,finalized.number);
    const confirmed = await logs(state.next_block,end);
    const recent = await logs(Math.max(finalized.number+1,latest-128),latest);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("UPDATE shared_invoices SET status='pending',hash=NULL,log_index=NULL WHERE status='confirming'").run();
      for (const log of confirmed) {
        const row = match(log);
        const direct = db.prepare('SELECT 1 FROM direct_deposits WHERE hash=?').get(log.transactionHash.toLowerCase());
        if (row && !direct) db.prepare("UPDATE OR IGNORE shared_invoices SET status='credited',hash=?,log_index=?,credited_at=? WHERE id=?")
          .run(log.transactionHash.toLowerCase(),log.index,Date.now(),row.id);
      }
      if (end >= state.next_block) db.prepare('UPDATE shared_scan SET next_block=? WHERE id=1').run(end+1);
      for (const log of recent) {
        const row = match(log);
        if (row) db.prepare("UPDATE OR IGNORE shared_invoices SET status='confirming',hash=?,log_index=? WHERE id=? AND status='pending'")
          .run(log.transactionHash.toLowerCase(),log.index,row.id);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function balance(owner) {
    return db.prepare("SELECT quoted FROM shared_invoices WHERE owner=? AND status='credited'").all(owner)
      .reduce((sum,row) => sum+BigInt(row.quoted),0n);
  }

  function history(owner) {
    return db.prepare(`SELECT quoted,hash,credited_at FROM shared_invoices
      WHERE owner=? AND status='credited' ORDER BY COALESCE(credited_at,expires) DESC LIMIT 20`).all(owner)
      .map(row => ({ amount:formatUnits(row.quoted,18),hash:row.hash,
        creditedAt:row.credited_at ? new Date(row.credited_at).toISOString() : null }));
  }

  return { create, lookup, scan, balance, history, async present(row,includeQr) {
    return read(row,includeQr ? await qr : false);
  } };
}
