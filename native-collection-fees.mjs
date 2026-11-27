// USD inputs use exact integer cents or micros; chain amounts are wei or lamports.
export function collectionLimitCents(depositUsdCents) {
  if (typeof depositUsdCents !== 'bigint' || depositUsdCents <= 0n) {
    throw new Error('A positive confirmed deposit value is required.');
  }
  if (depositUsdCents < 3000n) return 100n;
  if (depositUsdCents < 5000n) return 300n;
  if (depositUsdCents < 10100n) return 500n;
  return 1000n;
}

export function remainingFeeUnits({
  asset, depositUsdCents, priceUsdMicros, paidUsdMicros = 0n, quotedAt, now = Date.now()
}) {
  const unitsPerCoin = {ETH:10n ** 18n,SOL:10n ** 9n}[asset];
  if (!unitsPerCoin || typeof priceUsdMicros !== 'bigint' || priceUsdMicros <= 0n ||
      typeof paidUsdMicros !== 'bigint' || paidUsdMicros < 0n ||
      !Number.isFinite(quotedAt) || quotedAt > now || now - quotedAt > 60000) {
    throw new Error('A fresh price and a valid fee history are required.');
  }
  const remainingUsdMicros = collectionLimitCents(depositUsdCents) * 10000n - paidUsdMicros;
  return remainingUsdMicros > 0n ? remainingUsdMicros * unitsPerCoin / priceUsdMicros : 0n;
}

export function ethereumCollectionFeeCap(gasLimit, feeContext) {
  if (typeof gasLimit !== 'bigint' || gasLimit <= 0n) throw new Error('Invalid gas limit.');
  return remainingFeeUnits({...feeContext,asset:'ETH'}) / gasLimit;
}

export function solanaCollectionFitsBudget(networkFeeLamports, feeContext) {
  if (typeof networkFeeLamports !== 'bigint' || networkFeeLamports <= 0n) throw new Error('Unexpected fee quote.');
  return networkFeeLamports <= remainingFeeUnits({...feeContext,asset:'SOL'});
}
