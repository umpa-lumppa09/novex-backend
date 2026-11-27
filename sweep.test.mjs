import test from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, Interface, parseUnits } from 'ethers';
import { openLedger } from './server.mjs';
import { makeSweeper } from './sweep.mjs';

test('persists one verified sweep and retries only its original signed transaction', async () => {
  const db = openLedger(':memory:');
  const sender = Wallet.createRandom();
  const recipient = Wallet.createRandom().address;
  const token = '0x55d398326f99059ff775485246999027b3197955';
  const units = parseUnits('50',18).toString();
  db.prepare('INSERT INTO invoices (id,request_id,units,address,created_at,expires_at,next_block,received) VALUES (?,?,?,?,?,?,?,?)')
    .run('invoice','request',units,sender.address,1,2,3,units);
  let signs = 0;
  let receipt = null;
  let funded = false;
  const broadcasts = [];
  const provider = {
    estimateGas:async () => 60000n,
    getFeeData:async () => ({gasPrice:1000000000n}),
    getTransactionCount:async () => 1,
    getBalance:async () => funded ? 10000000000000000n : 0n,
    getTransactionReceipt:async () => receipt,
    getBlock:async () => ({number:10}),
    broadcastTransaction:async raw => { broadcasts.push(raw); }
  };
  const sweep = makeSweeper({db,provider,token,recipient,sign:async request => {
    signs++;
    const {addressIndex,...transaction} = request;
    assert.equal(addressIndex,1);
    return sender.signTransaction(transaction);
  }});
  try {
    await sweep();
    assert.equal(signs,0);
    funded = true;
    await sweep();
    await sweep();
    assert.equal(signs,1);
    assert.equal(broadcasts.length,2);
    assert.equal(broadcasts[0],broadcasts[1]);
    const events = new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)']);
    const log = events.encodeEventLog('Transfer',[sender.address,recipient,BigInt(units)]);
    receipt = {status:1,blockNumber:9,logs:[{address:token,...log}]};
    await sweep();
    assert.equal(db.prepare('SELECT status FROM sweeps').get().status,'confirmed');
    await sweep();
    assert.deepEqual(db.prepare('SELECT units FROM balance_credits').all().map(row => row.units),[units]);
  } finally {
    db.close();
  }
});

test('funds gas once and retries the same signed BNB transfer', async () => {
  const {makeGasFunder} = await import('./gas-funding.mjs');
  const {Transaction} = await import('ethers');
  const db = openLedger(':memory:');
  const wallet = Wallet.createRandom();
  const address = Wallet.createRandom().address;
  let receipt;
  const broadcasts = [];
  const provider = {
    getBalance:async () => parseUnits('1',18),
    getTransactionCount:async () => 2,
    broadcastTransaction:async raw => broadcasts.push(raw),
    getTransactionReceipt:async () => receipt,
    getBlock:async () => ({number:10})
  };
  try {
    const signer = {
      address:wallet.address,
      signTransaction:({addressIndex,...tx}) => {
        assert.equal(addressIndex,1);
        return wallet.signTransaction(tx);
      }
    };
    const funding = makeGasFunder({db,provider,wallet:signer});
    const invoice = {id:'invoice',address,address_index:1};
    db.prepare('INSERT INTO invoices (id,request_id,units,address,created_at,expires_at,next_block) VALUES (?,?,?,?,?,?,?)')
      .run(invoice.id,'request','1',address,1,2,3);
    const shortage = parseUnits('0.001',18);
    const fee = parseUnits('1','gwei');
    await funding.fund(invoice,shortage,fee);
    await makeGasFunder({db,provider,wallet:signer}).refresh();
    assert.equal(broadcasts.length,2);
    assert.equal(broadcasts[0],broadcasts[1]);
    const tx = Transaction.from(broadcasts[0]);
    assert.equal(tx.to,address);
    assert.equal(tx.value,shortage);
    assert.equal(tx.chainId,56n);
    receipt = {status:1,blockNumber:10};
    await funding.refresh();
    await funding.fund(invoice,shortage,fee);
    assert.equal(broadcasts.length,2);
  } finally {
    db.close();
  }
});

test('returns finalized sweep residue minus the BNB return fee', async () => {
  const { makeGasReturn } = await import('./gas-return.mjs');
  const { Transaction } = await import('ethers');
  const db = openLedger(':memory:');
  const wallet = Wallet.createRandom();
  const treasury = Wallet.createRandom().address;
  const gasPrice = parseUnits('1','gwei');
  const balance = parseUnits('0.001',18);
  let receipt;
  const sent = [];
  const provider = {
    getBalance:async () => balance,
    getFeeData:async () => ({gasPrice}),
    getTransactionCount:async () => 1,
    getTransactionReceipt:async () => receipt,
    getBlock:async () => ({number:10}),
    broadcastTransaction:async raw => sent.push(raw)
  };
  try {
    db.prepare('INSERT INTO invoices (id,request_id,units,address,created_at,expires_at,next_block) VALUES (?,?,?,?,?,?,?)')
      .run('return','request','1',wallet.address,1,2,3);
    makeSweeper({db,provider,token:treasury,recipient:treasury});
    db.prepare('INSERT INTO sweeps VALUES (?,?,?,?)').run('return','raw','usdt','prepared');
    const process = makeGasReturn({db,provider,treasury,sign:({from,addressIndex,...tx}) => wallet.signTransaction(tx)});
    await process();
    assert.equal(sent.length,0);
    db.prepare("UPDATE sweeps SET status='confirmed'").run();
    await process();
    await process();
    assert.equal(sent.length,2);
    assert.equal(sent[0],sent[1]);
    const tx = Transaction.from(sent[0]);
    assert.equal(tx.to,treasury);
    assert.equal(tx.value,balance - 21000n * gasPrice);
    receipt = {status:1,blockNumber:10};
    await process();
    await process();
    assert.equal(sent.length,2);
  } finally {
    db.close();
  }
});
