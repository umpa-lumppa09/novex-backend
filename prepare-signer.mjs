import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { HDNodeWallet, Wallet } from 'ethers';

const target = process.argv[2];
if (!target) throw new Error('Supply a new private directory outside the repository.');
const directory = resolve(target);
const repo = resolve(new URL('.', import.meta.url).pathname);
if (directory === repo || directory.startsWith(repo + '/')) {
  throw new Error('Use a directory outside the payment service source.');
}

const branch = HDNodeWallet.createRandom();
const gasWallet = Wallet.createRandom();
const password = randomBytes(32).toString('hex');
const auth = randomBytes(32).toString('hex');
const xpub = branch.neuter().extendedKey;
const keystore = await branch.encrypt(password);
const restored = await Wallet.fromEncryptedJson(keystore,password);
if (!(restored instanceof HDNodeWallet) || restored.neuter().extendedKey !== xpub) {
  throw new Error('Encrypted backup does not restore the same deposit branch.');
}
await mkdir(directory,{mode:0o700});
await writeFile(join(directory,'signer.env'),[
  'SIGNER_KEYSTORE_JSON=' + keystore,
  'SIGNER_KEYSTORE_PASSWORD=' + password,
  'DEPOSIT_XPUB=' + xpub,
  'SWEEP_SIGNER_TOKEN=' + auth,
  'GAS_WALLET_PRIVATE_KEY=' + gasWallet.privateKey
].join('\n') + '\n',{mode:0o600,flag:'wx'});
console.log('Created and validated the signer backup. Keep the generated file private.');
console.log('Public BNB funding address: ' + gasWallet.address);
