import { Interface, Transaction, getAddress } from 'ethers';

const tokenInterface = new Interface(['function transfer(address recipient,uint256 amount) returns (bool)', 'event Transfer(address indexed from,address indexed to,uint256 value)']);

export function validateSweep(raw, expected) {
  const tx = Transaction.from(raw);
  if (!tx.isSigned() || tx.chainId !== 56n || tx.from !== getAddress(expected.from) ||
      tx.to !== getAddress(expected.to) || tx.value !== 0n || tx.data !== expected.data || tx.nonce !== expected.nonce) {
    throw new Error('The signing service returned a transaction different from the requested sweep.');
  }
  if (tx.type !== 0 || tx.gasLimit !== expected.gasLimit || tx.gasPrice !== expected.gasPrice) {
    throw new Error('The signing service returned unexpected fee parameters.');
  }
  return tx.hash;
}

export function makeSweeper({ db, provider, token, recipient, sign, gasFunding }) {
  const destination = getAddress(recipient.toLowerCase());
  db.exec(`
    CREATE TABLE IF NOT EXISTS sweeps (
      invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
      raw TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL
    );
  `);
  let running = false;

  async function processInvoice(invoice) {
    let sweep = db.prepare('SELECT * FROM sweeps WHERE invoice_id=?').get(invoice.id);
    if (!sweep) {
      if (invoice.address.toLowerCase() === destination.toLowerCase()) throw new Error('Invalid sweep destination.');
      const data = tokenInterface.encodeFunctionData('transfer',[destination,BigInt(invoice.received)]);
      const request = { from:invoice.address, to:token, data, value:0n };
      const [gas, fee, nonce, gasBalance] = await Promise.all([
        provider.estimateGas(request), provider.getFeeData(), provider.getTransactionCount(invoice.address,'pending'),
        provider.getBalance(invoice.address)
      ]);
      const gasLimit = (gas * 115n + 99n) / 100n;
      const gasPrice = fee.gasPrice;
      if (!gasPrice || gasPrice > 20_000_000_000n || gasLimit > 120000n) return;
      const required = gasLimit * gasPrice;
      if (gasBalance < required) {
        await gasFunding?.fund(invoice,required - gasBalance,gasPrice);
        return;
      }
      const expected = { ...request, nonce, gasLimit, gasPrice };
      const raw = await sign({
        chainId:56, addressIndex:invoice.address_index, from:invoice.address, to:token, data,
        nonce, gasLimit:gasLimit.toString(), gasPrice:gasPrice.toString(), value:'0', type:0
      });
      const hash = validateSweep(raw,expected);
      db.prepare('INSERT OR IGNORE INTO sweeps VALUES (?,?,?,?)').run(invoice.id,raw,hash,'prepared');
      sweep = db.prepare('SELECT * FROM sweeps WHERE invoice_id=?').get(invoice.id);
    }
    if (sweep.status !== 'prepared') return;
    const receipt = await provider.getTransactionReceipt(sweep.hash);
    if (receipt) {
      const finalized = await provider.getBlock('finalized');
      if (finalized && receipt.blockNumber <= finalized.number) {
        const receivedByTreasury = receipt.status === 1 && receipt.logs.some(log => {
          if (log.address.toLowerCase() !== token.toLowerCase()) return false;
          const event = tokenInterface.parseLog(log);
          return event?.name === 'Transfer' && event.args.from.toLowerCase() === invoice.address.toLowerCase() &&
            event.args.to.toLowerCase() === destination.toLowerCase() &&
            event.args.value === BigInt(invoice.received);
        });
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('UPDATE sweeps SET status=? WHERE invoice_id=?')
            .run(receivedByTreasury ? 'confirmed' : 'failed',invoice.id);
          if (receivedByTreasury) {
            db.prepare('INSERT OR IGNORE INTO balance_credits VALUES (?,?,?,?)')
              .run(invoice.id,invoice.received,sweep.hash,Date.now());
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }
      return;
    }
    await provider.broadcastTransaction(sweep.raw);
  }

  return async function sweepPaidInvoices() {
    if (running) return;
    running = true;
    try {
      await gasFunding?.refresh().catch(() => console.error('BNB funding check unavailable'));
      const rows = db.prepare(`SELECT invoices.* FROM invoices LEFT JOIN sweeps
        ON invoices.id=sweeps.invoice_id WHERE sweeps.status IS NULL OR sweeps.status='prepared'`).all();
      for (const invoice of rows) {
        if (BigInt(invoice.received) < BigInt(invoice.units)) continue;
        try {
          await processInvoice(invoice);
        } catch {
          // Keep the previously signed transaction as the only retry candidate.
          console.error('Sweep needs attention for invoice',invoice.id);
        }
      }
    } finally {
      running = false;
    }
  };
}
