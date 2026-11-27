import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HDNodeWallet, Interface, parseUnits } from 'ethers';
import { openLedger, makeInvoices, unitsFromAmount } from './server.mjs';

test('validates exact decimal amounts', () => {
  assert.equal(unitsFromAmount('1.2345'),1234500000000000000n);
  for (const amount of ['0','1e4','1.1234567890123456789','-1']) assert.throws(() => unitsFromAmount(amount));
});

test('issues durable unique addresses and checks finalized USDT deposits once', async () => {
  const directory = await mkdtemp(join(tmpdir(),'novex-ledger-'));
  const path = join(directory,'payments.db');
  let db = openLedger(path);
  const branch = HDNodeWallet.createRandom().neuter();
  const parser = new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)']);
  const sender = HDNodeWallet.createRandom().address;
  const events = [];
  let finalized = 99;
  let timestamp = Math.floor(Date.now()/1000);
  const provider = {
    getBlockNumber:async () => 100,
    getBlock:async number => ({number:number === 'finalized' ? finalized : number,timestamp}),
    getLogs:async ({topics,fromBlock,toBlock}) => events.filter(event =>
      event.blockNumber >= fromBlock && event.blockNumber <= toBlock && event.topics[2] === topics[2])
  };
  try {
    let invoices = makeInvoices(db,branch,provider);
    const request = randomUUID();
    const a = await invoices.create('5.25',request);
    const b = await invoices.create('5.25',randomUUID());
    assert.notEqual(a.address,b.address);
    db.close();
    db = openLedger(path);
    invoices = makeInvoices(db,branch,provider);
    assert.equal((await invoices.create('5.250', request)).address,a.address);
    await assert.rejects(invoices.create('6',request));
    events.push({...parser.encodeEventLog('Transfer',[sender,a.address,parseUnits('5.25',18)]),blockNumber:100});
    assert.equal(invoices.present(await invoices.refresh(a)).status,'pending');
    finalized = 100;
    const result = await invoices.refresh(a);
    assert.equal(invoices.present(result).status,'confirming');
    assert.equal((await invoices.refresh(a)).received,result.received);
    timestamp = Math.ceil(b.expires_at/1000) + 5;
    events.push({...parser.encodeEventLog('Transfer',[sender,b.address,parseUnits('5.25',18)]),blockNumber:100});
    const late = await invoices.refresh(b);
    assert.equal(late.received,parseUnits('5.25',18).toString());
    assert.equal(late.late,parseUnits('5.25',18).toString());
  } finally {
    db.close();
    await rm(directory,{recursive:true,force:true});
  }
});
