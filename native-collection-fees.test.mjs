import test from 'node:test';
import assert from 'node:assert/strict';
import {collectionLimitCents,ethereumCollectionFeeCap,solanaCollectionFitsBudget} from './native-collection-fees.mjs';

test('applies continuous fee tiers to deposit values in cents', () => {
  const inputs = [1n,2999n,3000n,4999n,5000n,10000n,10099n,10100n,10500n];
  assert.deepEqual(inputs.map(collectionLimitCents),[100n,100n,300n,300n,500n,500n,500n,1000n,1000n]);
});

test('caps Ethereum gas and Solana fee, accounting for previously spent fees', () => {
  const common = {depositUsdCents:2900n,quotedAt:1000,now:2000,paidUsdMicros:200000n};
  assert.equal(ethereumCollectionFeeCap(200000n,{...common,priceUsdMicros:2000000000n}),2000000000n);
  const sol = {...common,priceUsdMicros:80000000n};
  assert.equal(solanaCollectionFitsBudget(10000000n,sol),true);
  assert.equal(solanaCollectionFitsBudget(10000001n,sol),false);
  assert.throws(() => solanaCollectionFitsBudget(5000n,{...sol,now:62000}),/fresh price/);
});
