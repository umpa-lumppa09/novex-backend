import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { HDNodeWallet, Wallet, Interface, getAddress, parseUnits } from 'ethers';

const token = '0x55d398326f99059ff775485246999027b3197955';
const treasury = getAddress(process.env.SWEEP_RECIPIENT?.toLowerCase() ?? '');
const transfer = new Interface(['function transfer(address recipient,uint256 amount) returns (bool)']);
const auth = process.env.SWEEP_SIGNER_TOKEN;
const keystore = process.env.SIGNER_KEYSTORE_JSON;
const password = process.env.SIGNER_KEYSTORE_PASSWORD;
if (!auth || auth.length < 32 || !keystore || !password) throw new Error('Configure signer secrets before starting.');
const branch = await Wallet.fromEncryptedJson(keystore,password);
if (!(branch instanceof HDNodeWallet) || branch.neuter().extendedKey !== process.env.DEPOSIT_XPUB) {
  throw new Error('Signing key does not match the invoice derivation branch.');
}
const gasKey = process.env.GAS_WALLET_PRIVATE_KEY;
const gasWallet = gasKey ? new Wallet(gasKey) : null;
if (!gasWallet || gasWallet.address === treasury) {
  throw new Error('Configure a separate BNB funding wallet in the signer.');
}
const expectedAuth = Buffer.from('Bearer ' + auth);

function authorized(request) {
  const header = Buffer.from(request.headers.authorization || '');
  return header.length === expectedAuth.length && timingSafeEqual(header,expectedAuth);
}

createServer(async (request,response) => {
  response.setHeader('Content-Type','application/json');
  response.setHeader('Cache-Control','no-store');
  if (request.method !== 'POST' || !['/sign','/sign-gas','/sign-gas-return'].includes(request.url) || !authorized(request)) {
    response.writeHead(404).end('{}');
    return;
  }
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 2048) throw new Error('Invalid request.');
    }
    const tx = JSON.parse(body);
    if (request.url === '/sign-gas-return') {
      if (tx.chainId !== 56 || tx.type !== 0 || tx.gasLimit !== 21000 || getAddress(tx.to) !== treasury ||
          !Number.isSafeInteger(tx.addressIndex) || tx.addressIndex < 1 || tx.addressIndex >= 2**31 ||
          !Number.isSafeInteger(tx.nonce) || tx.nonce < 0 ||
          !/^\d{1,36}$/.test(tx.value) || BigInt(tx.value) <= 0n ||
          !/^\d{1,12}$/.test(tx.gasPrice) || BigInt(tx.gasPrice) <= 0n || BigInt(tx.gasPrice) > parseUnits('20','gwei')) {
        throw new Error('BNB return outside signer policy.');
      }
      const wallet = branch.deriveChild(tx.addressIndex);
      if (wallet.address !== getAddress(tx.from)) throw new Error('Unexpected address derivation.');
      const {value,nonce,gasPrice} = tx;
      const raw = await wallet.signTransaction({to:treasury,value,nonce,gasPrice,chainId:56,type:0,gasLimit:21000});
      response.end(JSON.stringify({raw}));
      return;
    }
    if (request.url === '/sign-gas') {
      if (tx.chainId !== 56 || tx.type !== 0 || tx.gasLimit !== 21000 ||
          !Number.isSafeInteger(tx.addressIndex) || tx.addressIndex < 1 || tx.addressIndex >= 2**31 ||
          !Number.isSafeInteger(tx.nonce) || tx.nonce < 0 ||
          !/^\d{1,16}$/.test(tx.value) || BigInt(tx.value) <= 0n || BigInt(tx.value) > parseUnits('0.003',18) ||
          !/^\d{1,12}$/.test(tx.gasPrice) || BigInt(tx.gasPrice) <= 0n || BigInt(tx.gasPrice) > parseUnits('20','gwei') ||
          branch.deriveChild(tx.addressIndex).address !== getAddress(tx.to)) {
        throw new Error('Gas transaction outside signer policy.');
      }
      const {to,value,nonce,gasPrice} = tx;
      const raw = await gasWallet.signTransaction({to,value,nonce,gasPrice,chainId:56,type:0,gasLimit:21000});
      response.end(JSON.stringify({raw}));
      return;
    }
    if (tx.chainId !== 56 || tx.type !== 0 || tx.value !== '0' || tx.to?.toLowerCase() !== token ||
        !Number.isSafeInteger(tx.addressIndex) || tx.addressIndex < 1 || tx.addressIndex >= 2**31 ||
        !Number.isSafeInteger(tx.nonce) || tx.nonce < 0 ||
        !/^\d{1,6}$/.test(tx.gasLimit) || !/^\d{1,12}$/.test(tx.gasPrice) ||
        BigInt(tx.gasLimit) > 120000n || BigInt(tx.gasPrice) > parseUnits('20','gwei')) {
      throw new Error('Transaction outside signer policy.');
    }
    const [recipient, amount] = transfer.decodeFunctionData('transfer',tx.data);
    const data = transfer.encodeFunctionData('transfer',[recipient,amount]);
    const wallet = branch.deriveChild(tx.addressIndex);
    if (recipient !== treasury || amount <= 0n || data !== tx.data || wallet.address !== getAddress(tx.from)) {
      throw new Error('Transaction outside signer policy.');
    }
    const raw = await wallet.signTransaction({
      to:token, data, nonce:tx.nonce, type:0, chainId:56,
      gasPrice:tx.gasPrice, gasLimit:tx.gasLimit, value:0
    });
    response.end(JSON.stringify({raw}));
  } catch {
    response.writeHead(400).end(JSON.stringify({error:'Signing request rejected.'}));
  }
}).listen(Number(process.env.PORT || '8080'),'::');
