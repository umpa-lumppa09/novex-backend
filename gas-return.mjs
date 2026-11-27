import { Transaction, getAddress, parseUnits } from 'ethers';

export function makeGasReturn({db, provider, treasury, sign}) {
  const destination = getAddress(treasury.toLowerCase());
  db.exec(`CREATE TABLE IF NOT EXISTS invoice_gas_returns (
    invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
    raw TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL
  )`);
  const lookup = db.prepare('SELECT * FROM invoice_gas_returns WHERE invoice_id=?');

  async function returnGas(invoice) {
    let row = lookup.get(invoice.id);
    if (!row) {
      const [balance, {gasPrice}, nonce] = await Promise.all([
        provider.getBalance(invoice.address,'finalized'), provider.getFeeData(),
        provider.getTransactionCount(invoice.address,'pending')
      ]);
      if (!gasPrice || gasPrice > parseUnits('20','gwei')) return;
      const value = balance - 21000n * gasPrice;
      if (value <= 0n) return;
      const from = getAddress(invoice.address);
      const request = {chainId:56,type:0,from,to:destination,addressIndex:invoice.address_index,
        nonce,gasLimit:21000,gasPrice:gasPrice.toString(),value:value.toString()};
      const raw = await sign(request);
      const tx = Transaction.from(raw);
      if (!tx.isSigned() || tx.from !== from || tx.to !== destination || tx.chainId !== 56n ||
          tx.type !== 0 || tx.nonce !== nonce || tx.gasLimit !== 21000n || tx.gasPrice !== gasPrice ||
          tx.value !== value || tx.data !== '0x') throw new Error('Unexpected signed BNB return.');
      db.prepare("INSERT INTO invoice_gas_returns VALUES (?,?,?,'prepared')").run(invoice.id,raw,tx.hash);
      row = lookup.get(invoice.id);
    }
    const receipt = await provider.getTransactionReceipt(row.hash);
    if (!receipt) {
      await provider.broadcastTransaction(row.raw);
      return;
    }
    const finalized = await provider.getBlock('finalized');
    if (finalized && receipt.blockNumber <= finalized.number) {
      db.prepare('UPDATE invoice_gas_returns SET status=? WHERE invoice_id=?')
        .run(receipt.status === 1 ? 'confirmed' : 'failed',invoice.id);
    }
  }

  let cursor = 0;
  return async function processReturns() {
    const rows = db.prepare(`SELECT invoices.* FROM invoices
      JOIN sweeps ON sweeps.invoice_id=invoices.id
      LEFT JOIN invoice_gas_returns AS returns ON returns.invoice_id=invoices.id
      WHERE sweeps.status='confirmed' AND (returns.status IS NULL OR returns.status='prepared')
      AND invoices.address_index>? ORDER BY invoices.address_index LIMIT 25`).all(cursor);
    cursor = rows.length < 25 ? 0 : rows.at(-1).address_index;
    for (const invoice of rows) {
      try { await returnGas(invoice); }
      catch { console.error('BNB return needs attention for invoice',invoice.id); }
    }
  };
}
