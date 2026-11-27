import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {parseUnits} from 'ethers';
import {openLedger} from './server.mjs';
import {makeWithdrawals} from './withdrawals.mjs';

const recipient = '0x1111111111111111111111111111111111111111';

test('withdrawals atomically debit once, block overspending and restore on rejection',async () => {
  const db = openLedger(':memory:');
  try {
    const ledger = makeWithdrawals(db);
    const credited = () => parseUnits('10',18);
    const input = {method:'bep20',requestId:randomUUID(),amount:'6',recipient};
    const first = await ledger.create('a',input,credited);
    assert.equal(first.status,'processing');
    assert.equal((await ledger.create('a',input,credited)).id,first.id);
    assert.equal(ledger.spent('a'),parseUnits('6',18));
    await assert.rejects(ledger.create('a',{...input,requestId:randomUUID()},credited),/Недостаточно/);
    assert.deepEqual(ledger.history('b'),[]);
    assert.equal(ledger.history('a')[0].recipient,undefined);
    ledger.resolve(first.id,'rejected');
    assert.equal(ledger.spent('a'),0n);
    const second = await ledger.create('a',{...input,requestId:randomUUID()},credited);
    ledger.resolve(second.id,'paid','payment-ref');
    assert.equal(ledger.spent('a'),parseUnits('6',18));
  } finally { db.close(); }
});

test('SBP locks the quote and rounds the debit up by at most one atomic USDT unit', async () => {
  const db = openLedger(':memory:');
  try {
    const ledger = makeWithdrawals(db,async () => ({rate:'81.980000'}));
    const input = {method:'sbp',requestId:randomUUID(),amount:'81.98',recipient:'+7 900 000-00-00',bank:'Банк',rate:'81.980000'};
    const credited = () => parseUnits('1',18);
    await assert.rejects(ledger.create('a',{...input,rate:'50.000000'},credited),/Курс изменился/);
    const row = await ledger.create('a',input,credited);
    assert.equal(row.amount,'1.0');
    assert.equal(row.payout,'81.98');
    assert.equal(ledger.pending()[0].recipient,'+79000000000');
    assert.equal(ledger.history('a')[0].rate,undefined);
  } finally { db.close(); }
});
