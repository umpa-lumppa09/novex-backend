import { randomUUID } from 'node:crypto';
import { Interface, formatUnits, getAddress, verifyMessage } from 'ethers';

const transfers = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)',
  'function transfer(address to,uint256 value) returns (bool)'
]);
const addressPattern = /^0x[0-9a-f]{40}$/i;
const hashPattern = /^0x[0-9a-f]{64}$/i;

export function directDeposits(db, provider, token, treasury, origin) {
  db.exec(`CREATE TABLE IF NOT EXISTS direct_deposits (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, sender TEXT NOT NULL, units TEXT NOT NULL,
    first_block INTEGER NOT NULL, expires_at INTEGER NOT NULL, authorized INTEGER NOT NULL DEFAULT 0,
    hash TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'pending'
  )`);
  const lookup = db.prepare('SELECT * FROM direct_deposits WHERE id=? AND owner=?');
  const message = row => [
    'NOVEX: подтвердите адрес для пополнения',
    origin,
    'Сеть: BNB Smart Chain (56)',
    'Кошелёк: ' + row.sender,
    'Получатель: ' + treasury,
    'Сумма: ' + formatUnits(row.units,18) + ' USDT',
    'Счёт: ' + row.id,
    'Подпись подтверждает адрес и сама не отправляет средства.'
  ].join('\n');

  async function create(owner, sender, units) {
    if (typeof sender !== 'string' || !addressPattern.test(sender) || sender.toLowerCase() === treasury.toLowerCase()) {
      throw new Error('Некорректный адрес отправителя.');
    }
    const id = randomUUID();
    const firstBlock = await provider.getBlockNumber();
    const expires = Date.now() + 30 * 60 * 1000;
    db.prepare('INSERT INTO direct_deposits (id,owner,sender,units,first_block,expires_at) VALUES (?,?,?,?,?,?)')
      .run(id,owner,getAddress(sender.toLowerCase()),units.toString(),firstBlock,expires);
    return { id, message:message(lookup.get(id,owner)), recipient:treasury };
  }

  function authorize(row, signature) {
    if (Date.now() > row.expires_at || typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(signature) ||
        verifyMessage(message(row),signature) !== row.sender) throw new Error('Подпись кошелька недействительна.');
    db.prepare('UPDATE direct_deposits SET authorized=1 WHERE id=?').run(row.id);
  }

  function submit(row, hash) {
    if (!row.authorized || typeof hash !== 'string' || !hashPattern.test(hash)) throw new Error('Транзакция недействительна.');
    const normalized = hash.toLowerCase();
    if (row.hash && row.hash !== normalized && row.status !== 'rejected') throw new Error('Для счёта уже указан перевод.');
    db.prepare("UPDATE direct_deposits SET hash=?,status='pending' WHERE id=? AND status!='credited'").run(normalized,row.id);
  }

  async function verify(row) {
    if (!row.hash || row.status !== 'pending') return;
    const [receipt, finalized] = await Promise.all([provider.getTransactionReceipt(row.hash),provider.getBlock('finalized')]);
    if (!receipt || !finalized || receipt.blockNumber > finalized.number) return;
    const tx = await provider.getTransaction(row.hash);
    if (!tx) return;
    const expected = transfers.encodeFunctionData('transfer',[treasury,BigInt(row.units)]);
    const valid = receipt.status === 1 && receipt.blockNumber >= row.first_block &&
      tx.chainId === 56n && tx.from.toLowerCase() === row.sender.toLowerCase() &&
      tx.to?.toLowerCase() === token.toLowerCase() && tx.value === 0n && tx.data === expected &&
      receipt.logs.some(log => {
        if (log.address.toLowerCase() !== token.toLowerCase()) return false;
        const event = transfers.parseLog(log);
        return event?.name === 'Transfer' && event.args.from.toLowerCase() === row.sender.toLowerCase() &&
          event.args.to.toLowerCase() === treasury.toLowerCase() && event.args.value === BigInt(row.units);
      });
    db.prepare("UPDATE direct_deposits SET status=? WHERE id=? AND hash=? AND status='pending'")
      .run(valid ? 'credited' : 'rejected',row.id,row.hash);
  }

  function balance(owner) {
    const rows = db.prepare("SELECT units FROM direct_deposits WHERE owner=? AND status='credited'").all(owner);
    return rows.reduce((sum,row) => sum + BigInt(row.units),0n);
  }

  let cursor = '';
  async function poll() {
    const rows = db.prepare("SELECT * FROM direct_deposits WHERE status='pending' AND hash IS NOT NULL AND id>? ORDER BY id LIMIT 20").all(cursor);
    cursor = rows.length < 20 ? '' : rows.at(-1).id;
    await Promise.allSettled(rows.map(verify));
  }

  function history(owner) {
    return db.prepare(`SELECT units,hash FROM direct_deposits WHERE owner=? AND status='credited'
      ORDER BY expires_at DESC LIMIT 20`).all(owner)
      .map(row => ({amount:formatUnits(row.units,18),hash:row.hash,creditedAt:null}));
  }

  return { create, lookup, authorize, submit, verify, balance, poll, history };
}
