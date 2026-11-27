import test from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, Interface, parseUnits } from 'ethers';
import { openLedger } from './server.mjs';
import { directDeposits } from './direct.mjs';

test('credits the signed browser account once after a finalized direct USDT transfer', async () => {
  const db = openLedger(':memory:');
  try {
    const wallet = Wallet.createRandom();
    const treasury = Wallet.createRandom().address;
    const token = '0x55d398326f99059ff775485246999027b3197955';
    const units = parseUnits('12.25',18);
    const hash = '0x'+'ab'.repeat(32);
    const abi = new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)','function transfer(address to,uint256 value)']);
    const event = abi.encodeEventLog('Transfer',[wallet.address,treasury,units]);
    let finalBlock = 100;
    const provider = {
      getBlockNumber:async () => 100,
      getBlock:async () => ({number:finalBlock}),
      getTransactionReceipt:async () => ({status:1,blockNumber:101,logs:[{address:token,...event}]}),
      getTransaction:async () => ({
        chainId:56n,from:wallet.address,to:token,value:0n,data:abi.encodeFunctionData('transfer',[treasury,units])
      })
    };
    const direct = directDeposits(db,provider,token,treasury,'https://novex.example');
    const {id,message} = await direct.create('owner',wallet.address,units);
    assert.equal(direct.lookup.get(id,'other'),undefined);
    assert.throws(() => direct.submit(direct.lookup.get(id,'owner'),hash));
    direct.authorize(direct.lookup.get(id,'owner'),await wallet.signMessage(message));
    direct.submit(direct.lookup.get(id,'owner'),hash);
    await direct.poll();
    assert.equal(direct.balance('owner'),0n);
    finalBlock = 101;
    await direct.poll();
    await direct.poll();
    assert.equal(direct.balance('owner'),units);
    assert.equal(direct.balance('other'),0n);
    direct.submit(direct.lookup.get(id,'owner'),hash);
    assert.equal(direct.balance('owner'),units);
  } finally {
    db.close();
  }
});
