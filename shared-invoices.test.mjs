import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Interface, Wallet, parseUnits } from 'ethers';
import { openLedger } from './server.mjs';
import { directDeposits } from './direct.mjs';
import { sharedInvoices } from './shared-invoices.mjs';

test('shared-address invoices track detection and credit the exact amount once upon finality',async () => {
  const db = openLedger(':memory:');
  try {
    const treasury = Wallet.createRandom().address;
    const sender = Wallet.createRandom().address;
    const token = '0x55d398326f99059ff775485246999027b3197955';
    const abi = new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)']);
    const events = [];
    let latest = 100;
    let finalized = 99;
    const provider = {
      getBlockNumber:async () => latest,
      getBlock:async () => ({number:finalized}),
      getLogs:async ({fromBlock,toBlock}) => events.filter(event => event.blockNumber >= fromBlock && event.blockNumber <= toBlock)
    };
    directDeposits(db,provider,token,treasury,'https://novex.example');
    const invoices = sharedInvoices(db,provider,token,treasury);
    const idempotency = randomUUID();
    const a = await invoices.create('a',idempotency,parseUnits('20',18));
    const b = await invoices.create('b',randomUUID(),parseUnits('20',18));
    assert.match((await invoices.present(a)).amount,/^20\.001\d$/);
    assert.match((await invoices.present(b)).amount,/^20\.001\d$/);
    assert.notEqual(a.quoted,b.quoted);
    const quotes = [a,b];
    for (let i = 0; i < 8; i++) quotes.push(await invoices.create('c',randomUUID(),parseUnits('20',18)));
    const amounts = await Promise.all(quotes.map(async row => (await invoices.present(row)).amount));
    assert.deepEqual(amounts.sort(),Array.from({length:10},(_,digit) => '20.001' + digit));
    await assert.rejects(invoices.create('d',randomUUID(),parseUnits('20',18)),{code:'INVOICE_QUOTES_EXHAUSTED'});
    await assert.rejects(invoices.create('d',randomUUID(),parseUnits('20.95',18)),{code:'INVOICE_WHOLE_AMOUNT'});

    assert.equal((await invoices.create('a',idempotency,parseUnits('20',18))).id,a.id);
    assert.equal(invoices.lookup.get(a.id,'b'),undefined);
    assert.match((await invoices.present(a,true)).qr,/^data:image\/png/);
    events.push({...abi.encodeEventLog('Transfer',[sender,treasury,BigInt(a.quoted)]),
      transactionHash:'0x'+'ab'.repeat(32),index:0,blockNumber:101});
    latest = 101;
    await invoices.scan();
    assert.equal(invoices.lookup.get(a.id,'a').status,'confirming');
    assert.equal(invoices.balance('a'),0n);
    finalized = 101;
    await invoices.scan();
    await invoices.scan();
    assert.equal(invoices.lookup.get(a.id,'a').status,'credited');
    assert.equal(invoices.balance('a'),BigInt(a.quoted));
    assert.equal(invoices.balance('b'),0n);
    assert.equal(invoices.history('a')[0].hash,events[0].transactionHash);
    assert.deepEqual(invoices.history('b'),[]);
  } finally {
    db.close();
  }
});
