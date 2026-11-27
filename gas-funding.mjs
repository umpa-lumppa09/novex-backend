import { Transaction, getAddress, parseUnits } from 'ethers';

const topUpLimit = parseUnits('0.003',18);
const maxGasPrice = parseUnits('20','gwei');

// Keep at most one unconfirmed funding transaction from the treasury.
export function makeGasFunder({db, provider, wallet}) {
  db.exec(`CREATE TABLE IF NOT EXISTS invoice_gas_funding (
    invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
    raw TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL
  )`);
  const pending = db.prepare("SELECT * FROM invoice_gas_funding WHERE status='prepared'");
  const forInvoice = db.prepare('SELECT status FROM invoice_gas_funding WHERE invoice_id=?');

  async function reconcile(row) {
    const receipt = await provider.getTransactionReceipt(row.hash);
    if (!receipt) {
      await provider.broadcastTransaction(row.raw);
      return;
    }
    const finalized = await provider.getBlock('finalized');
    if (!finalized || receipt.blockNumber > finalized.number) return;
    db.prepare('UPDATE invoice_gas_funding SET status=? WHERE hash=?')
      .run(receipt.status === 1 ? 'confirmed' : 'failed',row.hash);
  }

  async function fund(invoice, shortage, gasPrice) {
    const outstanding = pending.get();
    if (outstanding) {
      await reconcile(outstanding);
      return;
    }
    if (forInvoice.get(invoice.id) || shortage <= 0n || shortage > topUpLimit || gasPrice <= 0n || gasPrice > maxGasPrice) return;
    const [balance, nonce] = await Promise.all([
      provider.getBalance(wallet.address),
      provider.getTransactionCount(wallet.address,'pending')
    ]);
    if (balance < shortage + 21000n * gasPrice) return;
    const raw = await wallet.signTransaction({
      chainId:56, type:0, to:invoice.address, value:shortage.toString(), nonce, gasLimit:21000,
      gasPrice:gasPrice.toString(), addressIndex:invoice.address_index
    });
    const signed = Transaction.from(raw);
    if (!signed.isSigned() || signed.from !== getAddress(wallet.address.toLowerCase()) ||
        signed.to !== getAddress(invoice.address) || signed.chainId !== 56n || signed.type !== 0 ||
        signed.value !== shortage || signed.nonce !== nonce || signed.gasPrice !== gasPrice ||
        signed.gasLimit !== 21000n || signed.data !== '0x') {
      throw new Error('Signing service returned unexpected BNB funding transaction.');
    }
    const hash = signed.hash;
    db.prepare('INSERT INTO invoice_gas_funding VALUES (?,?,?,?)').run(invoice.id,raw,hash,'prepared');
    await provider.broadcastTransaction(raw);
  }

  async function refresh() {
    const outstanding = pending.get();
    if (outstanding) await reconcile(outstanding);
  }

  return { fund, refresh };
}
