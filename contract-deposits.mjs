import { Contract, Interface, ZeroAddress, getAddress, id, keccak256, zeroPadValue } from 'ethers';

const factoryAbi = [
  'function currentVersion() view returns(uint256)',
  'function recipients(uint256) view returns(address)',
  'function token() view returns(address)',
  'function admin() view returns(address)',
  'function addressFor(uint256,bytes32) view returns(address)',
  'function collect(uint256,bytes32)'
];
const transfers = new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)']);

export async function contractDeposits({db,provider,factoryAddress,token,relay,admin}) {
  const factory = new Contract(getAddress(factoryAddress),factoryAbi,provider);
  if (await provider.getCode(factory.target) === '0x' ||
      (await factory.token()).toLowerCase() !== token.toLowerCase() ||
      (await factory.admin()).toLowerCase() !== getAddress(admin).toLowerCase()) {
    throw new Error('Configured deposit factory does not match the expected token and administrator.');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS contract_invoices (
    invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
    version TEXT NOT NULL, salt TEXT NOT NULL, recipient TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS contract_collections (
    hash TEXT PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES invoices(id),
    raw TEXT NOT NULL, status TEXT NOT NULL, units TEXT NOT NULL DEFAULT '0', credited_at INTEGER
  );`);
  db.prepare("INSERT OR IGNORE INTO settings VALUES ('deposit-factory',?)").run(factory.target);
  if (db.prepare("SELECT value FROM settings WHERE name='deposit-factory'").get().value !== factory.target) {
    throw new Error('The deposit factory does not match the ledger.');
  }
  const tokenContract = new Contract(token,['function balanceOf(address) view returns(uint256)'],provider);
  const inProgress = db.prepare("SELECT * FROM contract_collections WHERE status='prepared' LIMIT 1");
  const confirmed = db.prepare("SELECT units FROM contract_collections WHERE invoice_id=? AND status='confirmed'");
  const collectedUnits = invoiceId => confirmed.all(invoiceId).reduce((sum,row) => sum + BigInt(row.units),0n);

  const reservation = db.prepare('SELECT * FROM contract_invoices WHERE invoice_id=?');
  async function config() {
    const block = await provider.getBlock('finalized');
    if (!block) throw new Error('Finalized block unavailable.');
    const options = {blockTag:block.number};
    const version = await factory.currentVersion(options);
    const recipient = await factory.recipients(version,options);
    if (recipient === ZeroAddress) throw new Error('Deposit recipient unavailable.');
    return {factory:factory.target, admin:getAddress(admin), recipient, version:String(version)};
  }

  async function reserve(invoiceId) {
    const {version,recipient} = await config();
    const salt = id(invoiceId);
    const address = await factory.addressFor(version,salt);
    return {version,recipient,salt,address};
  }

  function store(invoiceId,quote) {
    db.prepare('INSERT INTO contract_invoices VALUES (?,?,?,?)')
      .run(invoiceId,quote.version,quote.salt,quote.recipient);
  }

  async function scanCollections(row,fromBlock,toBlock) {
    const quote = reservation.get(row.id);
    if (!quote) return [];
    const logs = await provider.getLogs({
      address:token,
      topics:[transfers.getEvent('Transfer').topicHash,zeroPadValue(row.address,32),zeroPadValue(quote.recipient,32)],
      fromBlock,toBlock
    });
    const byHash = new Map();
    for (const log of logs) {
      const amount = transfers.parseLog(log).args.value;
      if (amount > 0n) byHash.set(log.transactionHash,(byHash.get(log.transactionHash) ?? 0n) + amount);
    }
    const records = [];
    for (const [hash,amount] of byHash) {
      const log = logs.find(entry => entry.transactionHash === hash);
      const block = await provider.getBlock(log.blockNumber);
      if (!block) throw new Error('Collection block unavailable.');
      records.push({hash,amount,creditedAt:block.timestamp * 1000});
    }
    return records;
  }

  function saveCollections(invoiceId,records) {
    const save = db.prepare(`INSERT INTO contract_collections (hash,invoice_id,raw,status,units,credited_at)
      VALUES (?,?,'','confirmed',?,?) ON CONFLICT(hash) DO UPDATE SET
      status='confirmed',units=excluded.units,credited_at=excluded.credited_at
      WHERE contract_collections.invoice_id=excluded.invoice_id`);
    for (const {hash,amount,creditedAt} of records) save.run(hash,invoiceId,String(amount),creditedAt);
  }

  async function processCollection() {
    const pending = inProgress.get();
    if (pending) {
      const receipt = await provider.getTransactionReceipt(pending.hash);
      if (!receipt) {
        await provider.broadcastTransaction(pending.raw);
        return;
      }
      const finalized = await provider.getBlock('finalized');
      if (!finalized || receipt.blockNumber > finalized.number) return;
      // Finalized Transfer logs are the source of credit, including third-party collection calls.
      db.prepare("UPDATE contract_collections SET status=? WHERE hash=? AND status='prepared'")
        .run(receipt.status === 1 ? 'mined' : 'failed',pending.hash);
      return;
    }
    const candidates = db.prepare(`SELECT invoices.* FROM invoices JOIN contract_invoices
      ON contract_invoices.invoice_id=invoices.id WHERE received != '0' ORDER BY address_index`).all();
    let invoice;
    for (const candidate of candidates) {
      if (BigInt(candidate.received) <= collectedUnits(candidate.id)) continue;
      if (await tokenContract.balanceOf(candidate.address,{blockTag:'finalized'}) === 0n) continue;
      invoice = candidate;
      break;
    }
    if (!invoice) return;
    const {version,salt} = reservation.get(invoice.id);
    const to = factory.target;
    const data = factory.interface.encodeFunctionData('collect',[version,salt]);
    const [gas,fee,nonce,balance] = await Promise.all([
      provider.estimateGas({from:relay.address,to,data}), provider.getFeeData(),
      provider.getTransactionCount(relay.address,'pending'), provider.getBalance(relay.address)
    ]);
    const gasLimit = (gas * 115n + 99n) / 100n;
    if (!fee.gasPrice || fee.gasPrice > 20_000_000_000n || gasLimit > 1_000_000n || balance < gasLimit * fee.gasPrice) return;
    const raw = await relay.signTransaction({chainId:56,type:0,to,data,nonce,gasPrice:fee.gasPrice,gasLimit});
    const hash = keccak256(raw);
    db.prepare("INSERT INTO contract_collections (hash,invoice_id,raw,status) VALUES (?,?,?,'prepared')")
      .run(hash,invoice.id,raw);
    await provider.broadcastTransaction(raw);
  }

  return {reserve,store,config,processCollection,scanCollections,saveCollections};
}
