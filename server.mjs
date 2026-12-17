import {makePaidNodes,nodePlan} from './paid-nodes.mjs';
import {makeTelegram} from './telegram.mjs';
import {makeCardOtp} from './card-otp.mjs';
import {isIP} from 'node:net';
import { createServer } from 'node:http';
import { createHash, createHmac, timingSafeEqual, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { HDNodeWallet, HDNodeVoidWallet, Wallet, JsonRpcProvider, Interface, parseUnits, formatUnits, zeroPadValue, getAddress, verifyMessage } from 'ethers';
import QRCode from 'qrcode';
import { makeSweeper } from './sweep.mjs';
import {makeAccountAssets,createUsdPrices} from './account-assets.mjs';
import {makeEmailAccounts,authCookie,sessionSeconds} from './email-accounts.mjs';
import {makeWithdrawals, WithdrawalError} from './withdrawals.mjs';
import {makeWithdrawalRejectionEmail} from './withdrawal-rejection-email.mjs';
import { makeGasFunder } from './gas-funding.mjs';
import {contractDeposits} from './contract-deposits.mjs';
import { makeGasReturn } from './gas-return.mjs';
import { directDeposits } from './direct.mjs';
import { sharedInvoices } from './shared-invoices.mjs';

const token = '0x55d398326f99059ff775485246999027b3197955';
const treasury = process.env.SWEEP_RECIPIENT ? getAddress(process.env.SWEEP_RECIPIENT.toLowerCase()) : null;
const transfer = new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)']);
const transferTopic = transfer.getEvent('Transfer').topicHash;
const idPattern = /^[a-f0-9-]{36}$/i;
const period = 30 * 60 * 1000;
const accountCookie = '__Host-novex-account';
function accountId(token) {
  return createHash('sha256').update(token).digest('hex');
}
function browserAccount(request, name = accountCookie) {
  const value = request.headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(name + '='))?.slice(name.length + 1);
  return /^[a-f0-9]{64}$/.test(value || '') ? value : null;
}

export function unitsFromAmount(amount) {
  if (typeof amount !== 'string' || !/^\d{1,12}(?:\.\d{1,18})?$/.test(amount)) throw new Error('Некорректная сумма.');
  const units = parseUnits(amount, 18);
  if (units <= 0n) throw new Error('Введите сумму больше нуля.');
  return units;
}

export function openLedger(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS invoices (
      address_index INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL UNIQUE, units TEXT NOT NULL,
      address TEXT UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      next_block INTEGER NOT NULL, received TEXT NOT NULL DEFAULT '0',
      late TEXT NOT NULL DEFAULT '0', updated_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS invoice_accounts (
      invoice_id TEXT PRIMARY KEY REFERENCES invoices(id), account_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS invoice_accounts_owner ON invoice_accounts(account_id);
    CREATE TABLE IF NOT EXISTS balance_credits (
      invoice_id TEXT PRIMARY KEY REFERENCES invoices(id), units TEXT NOT NULL,
      sweep_hash TEXT NOT NULL UNIQUE, credited_at INTEGER NOT NULL
    );
  `);
  return db;
}

export function makeInvoices(db, branch, provider, contracts) {
  const lookup = db.prepare('SELECT * FROM invoices WHERE id = ?');
  const byRequest = db.prepare('SELECT * FROM invoices WHERE request_id = ?');
  if (branch) {
    db.prepare('INSERT OR IGNORE INTO settings VALUES (?, ?)').run('address-branch', branch.extendedKey);
    if (db.prepare('SELECT value FROM settings WHERE name = ?').get('address-branch').value !== branch.extendedKey) {
      throw new Error('The address derivation branch does not match the ledger.');
    }
  }

  async function create(amount, requestId, owner = null) {
    const units = unitsFromAmount(amount).toString();
    const initialBlock = await provider.getBlockNumber();
    const now = Date.now();
    const existing = byRequest.get(requestId);
    const id = existing?.id ?? randomUUID();
    const quote = !existing && contracts ? await contracts.reserve(id) : null;
    db.exec('BEGIN IMMEDIATE');
    try {
      let row = byRequest.get(requestId);
      if (row && owner && !owns(row.id, owner)) throw new Error('Счёт недоступен.');
      if (row && row.units !== units) throw new Error('Сумма счёта уже зафиксирована.');
      if (!row) {
        const result = db.prepare('INSERT INTO invoices (id,request_id,units,created_at,expires_at,next_block) VALUES (?,?,?,?,?,?)')
          .run(id, requestId, units, now, now + period, initialBlock);
        const address = quote?.address ?? branch.deriveChild(Number(result.lastInsertRowid)).address;
        if (quote) contracts.store(id,quote);
        db.prepare('UPDATE invoices SET address = ? WHERE id = ?').run(address, id);
        if (owner) db.prepare('INSERT INTO invoice_accounts VALUES (?,?)').run(id, owner);
        row = lookup.get(id);
      }
      db.exec('COMMIT');
      return row;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function refresh(row) {
    if ((!contracts && BigInt(row.received) >= BigInt(row.units)) || Date.now() - row.updated_at < 12000) return row;
    const finalized = await provider.getBlock('finalized');
    if (!finalized) throw new Error('RPC did not return a finalized block.');
    const end = Math.min(finalized.number, row.next_block + 999);
    if (end < row.next_block) return row;
    const events = await provider.getLogs({
      address: token, topics:[transferTopic, null, zeroPadValue(row.address, 32)],
      fromBlock:row.next_block, toBlock:end
    });
    let received = BigInt(row.received);
    let late = BigInt(row.late);
    const blocks = new Map();
    for (const event of events) {
      if (!blocks.has(event.blockNumber)) blocks.set(event.blockNumber, provider.getBlock(event.blockNumber));
      const block = await blocks.get(event.blockNumber);
      if (!block) throw new Error('RPC did not return the payment block.');
      const amount = transfer.parseLog(event).args.value;
      if (block.timestamp * 1000 > row.expires_at) late += amount;
      received += amount;
    }
    const collected = contracts ? await contracts.scanCollections(row,row.next_block,end) : [];
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db.prepare('UPDATE invoices SET next_block=?,received=?,late=?,updated_at=? WHERE id=? AND next_block=?')
        .run(end + 1, received.toString(), late.toString(), Date.now(), row.id, row.next_block);
      if (result.changes && contracts) contracts.saveCollections(row.id,collected);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return lookup.get(row.id);
  }

  function owns(id, owner) {
    return Boolean(db.prepare('SELECT 1 FROM invoice_accounts WHERE invoice_id=? AND account_id=?').get(id,owner));
  }

  function balance(owner) {
    const rows = db.prepare(`SELECT balance_credits.units FROM balance_credits
      JOIN invoice_accounts USING(invoice_id) WHERE account_id=?`).all(owner);
    if (contracts) rows.push(...db.prepare(`SELECT contract_collections.units FROM contract_collections
      JOIN invoice_accounts USING(invoice_id) WHERE account_id=? AND status='confirmed'`).all(owner));
    return rows.reduce((sum,row) => sum + BigInt(row.units),0n);
  }

  function history(owner) {
    const rows = db.prepare(`SELECT units,sweep_hash AS hash,credited_at FROM balance_credits
      JOIN invoice_accounts USING(invoice_id) WHERE account_id=? ORDER BY credited_at DESC LIMIT 20`).all(owner);
    if (contracts) rows.push(...db.prepare(`SELECT units,hash,credited_at FROM contract_collections
      JOIN invoice_accounts USING(invoice_id) WHERE account_id=? AND status='confirmed'
      ORDER BY credited_at DESC LIMIT 20`).all(owner));
    return rows.map(row => ({amount:formatUnits(row.units,18),hash:row.hash,
      creditedAt:new Date(row.credited_at).toISOString()}));
  }

  function present(row) {
    const seconds = Math.max(0, Math.ceil((row.expires_at - Date.now()) / 1000));
    const paid = contracts ? BigInt(row.received) > 0n : BigInt(row.received) >= BigInt(row.units);
    const credit = (contracts && db.prepare(`SELECT units,hash AS sweep_hash FROM contract_collections
      WHERE invoice_id=? AND status='confirmed' ORDER BY rowid DESC LIMIT 1`).get(row.id))
      || db.prepare('SELECT units,sweep_hash FROM balance_credits WHERE invoice_id=?').get(row.id);
    const status = credit ? 'credited' : paid ? 'confirming' : seconds === 0 ? 'expired' : BigInt(row.received) > 0n ? 'partial' : 'pending';
    return {
      id:row.id, address:row.address, amount:formatUnits(row.units,18), hash:credit?.sweep_hash ?? null,
      received:formatUnits(row.received,18), late:formatUnits(row.late,18),
      expiresAt:new Date(row.expires_at).toISOString(), status,
      credit:credit ? { amount:formatUnits(credit.units,18), transaction:credit.sweep_hash } : null
    };
  }

  return { create, lookup, refresh, present, owns, balance, history };
}

async function readBody(request,limit=1024) {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > limit) throw new Error('Invalid request body');
  }
  return JSON.parse(text);
}

const vkApp = process.env.VK_ID_APP_ID;
const vkRedirect = process.env.VK_ID_REDIRECT_URL;
const vkOrigin = vkRedirect ? new URL(vkRedirect).origin : null;
const vkCookie = '__Host-novex-vk';
const vkEndpoint = 'https://id.vk.com';
async function vkRequest(path,params,body) {
  const url = new URL(path,vkEndpoint);
  url.search = new URLSearchParams(params);
  const response = await fetch(url,{method:'POST',body:new URLSearchParams(body),signal:AbortSignal.timeout(10000)});
  const data = await response.json();
  if (!response.ok || data.error) throw new Error('VK ID rejected authorization');
  return data;
}

async function start(campaignMode) {
  const enabled = process.env.PAYMENTS_ENABLED === 'true' && process.env.NOVEX_DB_MAINTENANCE !== 'true';
  const origin = process.env.CHECKOUT_ORIGIN;
  let invoices;
  let direct;
  let shared;
  let loadDepositDates;
  let contracts;
  let withdrawals;
  let assets;
  let paidNodes;
  let emailAccounts;
  let telegram;
  let db;
  const usdPrices = createUsdPrices();
  const pilot = process.env.CONTRACT_PILOT;
  const contractMode = process.env.PAYMENT_MODE === 'contracts';
  if (enabled) {
    if (!origin || !treasury) throw new Error('Configure CHECKOUT_ORIGIN and SWEEP_RECIPIENT before enabling payments.');
    if (!process.env.PAYMENTS_DB || !process.env.BNB_RPC_URL) throw new Error('Configure durable storage and a BNB RPC endpoint.');
    const provider = new JsonRpcProvider(process.env.BNB_RPC_URL,undefined,{batchMaxCount:1});
    if ((await provider.getNetwork()).chainId !== 56n) throw new Error('The payment RPC must be BNB Smart Chain.');
    if (!await provider.getBlock('finalized')) throw new Error('The RPC must provide finalized BNB blocks.');
    db = openLedger(process.env.PAYMENTS_DB);
    withdrawals = makeWithdrawals(db);
    assets = makeAccountAssets(db);
    paidNodes = makePaidNodes(db);
    emailAccounts = makeEmailAccounts(db);
    db.exec(`CREATE TABLE IF NOT EXISTS vk_auth_attempts (
      state TEXT PRIMARY KEY, verifier TEXT NOT NULL, destination TEXT NOT NULL, expires INTEGER NOT NULL
    )`);
    direct = directDeposits(db,provider,token,treasury.toLowerCase(),origin);
    shared = sharedInvoices(db,provider,token,treasury.toLowerCase());
    db.exec('CREATE TABLE IF NOT EXISTS deposit_block_dates (hash TEXT PRIMARY KEY, timestamp INTEGER NOT NULL)');
    const readDate = db.prepare('SELECT timestamp FROM deposit_block_dates WHERE hash=?');
    const saveDate = db.prepare('INSERT OR IGNORE INTO deposit_block_dates VALUES (?,?)');
    const pendingDates = new Map();
    loadDepositDates = deposits => deposits.map(deposit => {
      if (deposit.creditedAt || !deposit.hash) return deposit;
      const cached = readDate.get(deposit.hash);
      if (cached) return {...deposit, creditedAt:new Date(cached.timestamp).toISOString()};
      if (!pendingDates.has(deposit.hash) && pendingDates.size < 8) {
        const pending = provider.getTransactionReceipt(deposit.hash).then(async receipt => {
          if (!receipt) return;
          const block = await provider.getBlock(receipt.blockNumber);
          if (block?.hash === receipt.blockHash && Number.isFinite(block.timestamp)) {
            saveDate.run(deposit.hash,block.timestamp * 1000);
          }
        }).catch(() => {}).finally(() => pendingDates.delete(deposit.hash));
        pendingDates.set(deposit.hash,pending);
      }
      return deposit;
    });

    let checking = false;
    if (!campaignMode) setInterval(async () => {
      if (checking) return;
      checking = true;
      try { await Promise.allSettled([direct.poll(),shared.scan().catch(() => console.error('Invoice scan unavailable'))]); }
      catch { console.error('Direct payment check unavailable'); }
      finally { checking = false; }
    },15000).unref();
  }
  if (enabled && (contractMode || pilot)) {
    try {
      const provider = new JsonRpcProvider(process.env.BNB_RPC_URL,undefined,{batchMaxCount:1});
      db = openLedger(process.env.PAYMENTS_DB);
      const key = process.env.CONTRACT_RELAY_PRIVATE_KEY?.trim();
      if (!/^(0x)?[0-9a-f]{64}$/i.test(key ?? '')) {
        throw new Error('The commission wallet requires a hexadecimal private key.');
      }
      const relay = new Wallet(key);
      if (relay.address.toLowerCase() !== getAddress(process.env.CONTRACT_RELAY_ADDRESS.toLowerCase()).toLowerCase()) {
        throw new Error('Contract relay key does not match the configured commission wallet.');
      }
      contracts = await contractDeposits({
        db,provider,relay,token,factoryAddress:process.env.DEPOSIT_FACTORY,admin:process.env.DEPOSIT_ADMIN
      });
      invoices = makeInvoices(db,null,provider,contracts);
      const batch = db.prepare(`SELECT invoices.* FROM invoices JOIN contract_invoices
        ON contract_invoices.invoice_id=invoices.id WHERE address_index>? ORDER BY address_index LIMIT 25`);
      let cursor = 0;
      let checking = false;
      if (!campaignMode) setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          const rows = batch.all(cursor);
          cursor = rows.length < 25 ? 0 : rows.at(-1).address_index;
          for (const row of rows) {
            try { await invoices.refresh(row); }
            catch { console.error('Contract invoice check unavailable',row.id); }
          }
          await contracts.processCollection();
        } catch {
          console.error('Contract collection unavailable.');
        } finally {
          checking = false;
        }
      },10000).unref();
    } catch (error) {
      if (contractMode) throw error;
      console.error('Contract pilot unavailable. Check the relay key format and factory settings.');
    }
  }
  if (enabled && process.env.PAYMENT_MODE === 'dedicated') {
    const branch = HDNodeWallet.fromExtendedKey(process.env.DEPOSIT_XPUB || '');
    if (!(branch instanceof HDNodeVoidWallet)) throw new Error('Use a dedicated extended public key (xpub).');
    const provider = new JsonRpcProvider(process.env.BNB_RPC_URL);
    if ((await provider.getNetwork()).chainId !== 56n) throw new Error('The payment RPC must be BNB Smart Chain.');
    db = openLedger(process.env.PAYMENTS_DB);
    invoices = makeInvoices(db, branch, provider);

    const signerUrl = new URL(process.env.SWEEP_SIGNER_URL || 'http://invalid');
    const privateRailwaySigner = signerUrl.protocol === 'http:' && signerUrl.hostname === 'novex-signer.railway.internal';
    if ((!privateRailwaySigner && signerUrl.protocol !== 'https:') || !process.env.SWEEP_SIGNER_TOKEN) {
      throw new Error('Configure the isolated signer and the treasury before enabling payment addresses.');
    }
    async function requestSignature(url, transaction) {
      const response = await fetch(url, {
        method:'POST', signal:AbortSignal.timeout(15000),
        headers:{'Content-Type':'application/json', Authorization:'Bearer ' + process.env.SWEEP_SIGNER_TOKEN},
        body:JSON.stringify(transaction)
      });
      if (!response.ok) throw new Error('Signing service rejected the transaction.');
      return (await response.json()).raw;
    }
    const gasWalletAddress = getAddress(process.env.GAS_WALLET_ADDRESS || '');
    if (gasWalletAddress.toLowerCase() === treasury.toLowerCase()) {
      throw new Error('Use a separate BNB funding address.');
    }
    const gasFunding = makeGasFunder({
      db, provider, wallet:{
        address:gasWalletAddress,
        signTransaction:tx => requestSignature(new URL('/sign-gas',signerUrl),tx)
      }
    });
    const sweep = makeSweeper({
      db, provider, token, recipient:treasury, gasFunding,
      sign:transaction => requestSignature(signerUrl,transaction)
    });
    const returnGas = makeGasReturn({
      db, provider, treasury,
      sign:transaction => requestSignature(new URL('/sign-gas-return',signerUrl),transaction)
    });
    let checking = false;
    let cursor = 0;
    const pending = db.prepare('SELECT * FROM invoices WHERE address_index>? ORDER BY address_index LIMIT 25');
    if (!campaignMode) setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const batch = pending.all(cursor);
        cursor = batch.length < 25 ? 0 : batch.at(-1).address_index;
        for (const row of batch) {
          try { await invoices.refresh(row); }
          catch { console.error('Payment check unavailable for invoice',row.id); }
        }
        await sweep();
        await returnGas();
      } catch {
        console.error('Dedicated payment check unavailable');
      } finally {
        checking = false;
      }
    },15000).unref();
  }

  function pilotMessage(owner, window) {
    const challenge = createHmac('sha256',pilot).update(owner + ':' + window).digest('hex');
    return 'NOVEX: открыть тестовый счёт на 1 USDT BEP-20\n' + origin +
      '\nЭта подпись не переводит средства.\nКод: ' + challenge;
  }

  const cardOtp = db ? makeCardOtp(db,withdrawals) : null;
  if (db) telegram = makeTelegram(db,{
    issueCardCode:id=>cardOtp.issue(id),
    withdrawals,paidNodes,assets,availableUsdt:owner=>available(owner,'USDT'),token:campaignMode ? undefined : process.env.TELEGRAM_BOT_TOKEN,
    chats:[process.env.TELEGRAM_CHAT_1_ID,process.env.TELEGRAM_CHAT_2_ID,process.env.TELEGRAM_CHAT_3_ID]
  });

  const rejectionEmail = db ? makeWithdrawalRejectionEmail(db) : null;
  const operatorSecret = process.env.WITHDRAWAL_OPERATOR_SECRET || pilot;
  const operatorAddress = process.env.DEPOSIT_ADMIN;
  const grossAmount = owner => direct.balance(owner) + shared.balance(owner) +
    (invoices?.balance(owner) ?? 0n) + assets.quantity(owner,'USDT') + assets.bonus(owner) + paidNodes.balance(owner) + telegram.credits(owner);
  const available = (owner,asset) => asset === 'USDT' ? grossAmount(owner) - withdrawals.spent(owner) : assets.quantity(owner,asset);
  if (campaignMode) {
    if (!enabled || !db) throw new Error('Включите рабочий режим бэкенда перед запуском рассылки.');
    try {
      await runRewardCampaign(db, owner => available(owner,'USDT'), withdrawals.quote, campaignMode);
    } finally {
      db.close();
    }
    return;
  }
  if (enabled && db) {
    startRewardEmails(db, owner => {
      const units = available(owner,'USDT');
      return formatUnits(units > 0n ? units : 0n,18);
    }, withdrawals.quote);
  }
  const hashOperator = value => createHmac('sha256',operatorSecret).update(value).digest('hex');
  function operatorMessage(owner, period) {
    return 'NOVEX: доступ к ручной обработке заявок\n' + origin +
      '\nПодпись не отправляет деньги.\nКод: ' + hashOperator('challenge:' + owner + ':' + period);
  }
  function verifyOperator(request,owner) {
    const cookie = request.headers.cookie?.match(/(?:^|;\s*)__Host-novex-operator=(\d+)\.([a-f0-9]{64})(?:;|$)/);
    if (!cookie || Number(cookie[1]) <= Date.now()) return false;
    return timingSafeEqual(Buffer.from(cookie[2],'hex'),Buffer.from(hashOperator('session:' + owner + ':' + cookie[1]),'hex'));
  }

  createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    const send = (status, data) => {
      response.writeHead(status, { 'Content-Type':'application/json', 'Cache-Control':'no-store',
        ...(origin ? {'Access-Control-Allow-Origin':origin} : {}), 'Access-Control-Allow-Credentials':'true', 'Access-Control-Allow-Methods':'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers':'Content-Type' });
      response.end(data === undefined ? '' : JSON.stringify(data));
    };
    if (request.method === 'OPTIONS') return send(204);
    if (request.method === 'GET' && path === '/health') return send(200,{enabled});
    if (request.method === 'GET' && path === '/deposit-config' && contracts) {
      try { return send(200,await contracts.config()); }
      catch { return send(503,{error:'Настройки приёма временно недоступны.'}); }
    }
    if (!invoices && !direct) return send(503,{error:'Приём по счетам пока недоступен.'});
    try {
      const cookie = browserAccount(request);
      const guestOwner = cookie ? accountId(cookie) : null;
      const session = browserAccount(request,authCookie);
      const authenticatedOwner = emailAccounts.ownerFor(session,null);
      const owner = authenticatedOwner || emailAccounts.ownerFor(null,guestOwner);
      if (request.method === 'POST' && request.headers.origin !== origin && !(process.env.VK_ID_REDIRECT_URL && request.headers.origin === vkOrigin)) return send(403,{error:'Запрос отклонён.'});
      const forwarded = String(request.headers['x-vercel-forwarded-for'] ?? request.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim();
      const clientIp = isIP(forwarded) ? forwarded : null;
      const deviceCookie = '__Host-novex-browser';
      let device = browserAccount(request,deviceCookie);
      const track = path==='/balance' || (request.method==='POST' &&
        ['/basic/activate','/basic/claim','/nodes/activate','/nodes/deploy','/withdrawals','/support/messages','/presence','/auth/register','/auth/login'].includes(path));
      if (track && !device) {
        device = randomBytes(32).toString('hex');
        response.appendHeader('Set-Cookie',deviceCookie+'='+device+'; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax');
      }
      const observeRisk = account => {
        if (account) telegram.observeRisk(account,{device,ip:clientIp,
          browser:String(request.headers['user-agent'] ?? '').slice(0,256),
          language:String(request.headers['accept-language'] ?? '').slice(0,100),
          platform:String(request.headers['sec-ch-ua-platform'] ?? '').slice(0,40),
          mobile:String(request.headers['sec-ch-ua-mobile'] ?? '').slice(0,4)});
      };
      if (track && request.method==='POST' && !path.startsWith('/auth/')) observeRisk(owner);
      if (path === '/auth/vk/start' && request.method === 'POST') {
        if (!vkApp || !vkOrigin) return send(503,{error:'Вход через VK ID пока недоступен.'});
        if (request.headers.origin !== vkOrigin) {
          return send(409,{error:'Вход через VK ID станет доступен после подключения домена '+new URL(vkRedirect).hostname+'.'});
        }
        const input = await readBody(request);
        const next = input?.next;
        const destination = next==='basic' ? '/screens/22.html' : ['deposit','withdraw'].includes(next)
          ? '/screens/16.html?'+new URLSearchParams({action:next,...(input.returnToProfile===true ? {return:'profile'} : {})})
          : '/screens/35.html';
        const state = randomBytes(32).toString('hex');
        const verifier = randomBytes(48).toString('base64url');
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const now = Date.now();
        db.prepare('DELETE FROM vk_auth_attempts WHERE expires<=? OR state=?').run(now,browserAccount(request,vkCookie));
        db.prepare('INSERT INTO vk_auth_attempts VALUES (?,?,?,?)').run(state,verifier,destination,now+600000);
        response.appendHeader('Set-Cookie',vkCookie+'='+state+'; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax');
        const url = new URL('/authorize',vkEndpoint);
        url.search = new URLSearchParams({response_type:'code',client_id:vkApp,redirect_uri:vkRedirect,
          code_challenge:challenge,code_challenge_method:'S256',state,scope:''});
        return send(200,{url:url.href});
      }
      if (path === '/auth/vk/callback' && request.method === 'GET') {
        if (!vkApp || !vkOrigin) return send(503,{error:'Вход через VK ID пока недоступен.'});
        const finish = destination => {
          response.writeHead(303,{Location:new URL(destination,vkOrigin).href,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
          response.end();
        };
        const params = new URL(request.url,'http://localhost').searchParams;
        const state = browserAccount(request,vkCookie);
        const failure = '/screens/34.html?vk=error';
        if (!state || params.get('state')!==state) return finish(failure);
        response.appendHeader('Set-Cookie',vkCookie+'=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax');
        const attempt = db.prepare('DELETE FROM vk_auth_attempts WHERE state=? RETURNING *').get(state);
        const code = params.get('code'), deviceId = params.get('device_id');
        if (!attempt || attempt.expires<=Date.now() || !code || !deviceId) return finish(failure);
        try {
          const token = await vkRequest('/oauth2/auth',{
            client_id:vkApp,grant_type:'authorization_code',redirect_uri:vkRedirect,code_verifier:attempt.verifier,
            state,device_id:deviceId
          },{code});
          if (token.state!==state || !token.access_token) return finish(failure);
          const {user} = await vkRequest('/oauth2/user_info',{client_id:vkApp},{access_token:token.access_token});
          const id = String(user?.user_id ?? '');
          if (!/^\d{1,20}$/.test(id) || String(token.user_id)!==id) return finish(failure);
          const nickname = String(user.first_name ?? '').replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,24) || 'Пользователь VK';
          const result = emailAccounts.signInVk({id,nickname},guestOwner,session);
          observeRisk(result.owner);
          response.appendHeader('Set-Cookie',authCookie+'='+result.token+'; Max-Age='+sessionSeconds+'; Path=/; Secure; HttpOnly; SameSite=Lax');
          return finish(attempt.destination);
        } catch { return finish(failure); }
      }
      if (request.method === 'POST' && path.startsWith('/auth/')) {
        const setLogin = (token,age) => response.appendHeader('Set-Cookie',
          authCookie + '=' + token + '; Max-Age=' + age + '; Path=/; Secure; HttpOnly; SameSite=Lax');
        if (path === '/auth/logout') {
          emailAccounts.logout(session);
          setLogin('',0);
          return send(200,{ok:true});
        }
        if (path === '/auth/register' || path === '/auth/login') {
          const client = String(request.headers['x-forwarded-for'] || request.socket.remoteAddress || '').split(',').at(-1).trim();
          const result = await emailAccounts.signIn(await readBody(request),{
            register:path === '/auth/register',guestOwner,session,client
          });
          if (result.error) return send(result.status,{error:result.error});
          observeRisk(emailAccounts.ownerFor(result.token,null));
          setLogin(result.token,sessionSeconds);
          return send(200,{ok:true});
        }
      }
      if (request.method === 'GET' && path === '/balance') {
        if (!owner) {
          const session = randomBytes(32).toString('hex');
          response.appendHeader('Set-Cookie',accountCookie + '=' + session + '; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax');
        }
        const balances = Object.fromEntries(['USDT','ETH','SOL'].map(asset => [asset,owner ? formatUnits(available(owner,asset),18) : '0.0']));
        const amount = balances.USDT;
        const deposits = owner && shared
          ? loadDepositDates([...shared.history(owner), ...direct.history(owner), ...(invoices?.history(owner) ?? [])])
            .sort((a,b) => (b.creditedAt ?? '').localeCompare(a.creditedAt ?? '')).slice(0,20)
          : [];
        return send(200,{ amount, token:'USDT', profileId:authenticatedOwner ? accountId('profile:' + authenticatedOwner) : null, profileNickname:authenticatedOwner ? telegram.nickname(owner) || emailAccounts.defaultNickname(owner) : null, profileNicknameSaved:Boolean(authenticatedOwner && telegram.nickname(owner)), deposits:deposits.map(deposit => ({...deposit,token:'USDT'})), withdrawals:owner ? withdrawals.history(owner) : [], balances, swaps:owner ? assets.history(owner) : [], paidNodes:owner ? paidNodes.list(owner) : [], basic:assets.node(owner) });
      }
      if (path === '/nodes/check-balance' && request.method === 'GET') {
        const query = new URL(request.url,'http://localhost').searchParams;
        const plan = nodePlan(query.get('node'),query.get('configuration') ?? 'Базовая');
        if (!plan) return send(400,{error:'Проверьте параметры запуска.'});
        const {cost} = plan;
        const balance = owner ? available(owner,'USDT') : 0n;
        const missing = cost - balance;
        const cent = 10n**16n;
        const shortfall = missing > 0n ? (missing + cent - 1n) / cent : 0n;
        return send(200,{affordable:missing <= 0n,cost:formatUnits(cost,18),balance:formatUnits(balance,18),shortfall:formatUnits(shortfall,2)});
      }
      if (['/nodes/request','/nodes/activate','/nodes/deploy','/nodes/claim'].includes(path) && request.method === 'POST') {
        if (!authenticatedOwner) return send(401,{error:'Войдите в аккаунт NOVEX.'});
        const input = await readBody(request);
        try {
          if (path === '/nodes/claim') return send(200,paidNodes.claim(owner,input.id));
          if (path === '/nodes/activate') return send(200,paidNodes.activate(owner,input.id,available));
          const plan = nodePlan(input.node,input.configuration);
          if (!plan) return send(400,{error:'Проверьте параметры запуска.'});
          return send(200,paidNodes.request(owner,plan,available,path === '/nodes/deploy'));
        } catch (error) { return send(409,{error:error.message,code:error.code}); }
      }
      if (path === '/exchange/prices' && request.method === 'GET') {
        try { return send(200,await usdPrices()); }
        catch { return send(503,{error:'Курс обмена временно недоступен.'}); }
      }
      if (path === '/exchange' && request.method === 'POST') {
        if (!owner) return send(401,{error:'Обновите страницу обмена.'});
        const input = await readBody(request);
        let prices;
        try { prices = await usdPrices(); }
        catch { return send(503,{error:'Курс обмена временно недоступен.'}); }
        try { return send(201,assets.swap(owner,input,prices,available)); }
        catch (error) { return send(409,{error:error.message}); }
      }
      if (path.startsWith('/basic/') && owner) {
        const endpoint = path.slice('/basic/'.length);
        try {
          if (endpoint === 'activate' && request.method === 'POST') {
            return send(200,assets.activate(owner,'session:' + owner,false,clientIp));
          }
          if (endpoint === 'preview' && request.method === 'POST') {
            const {code} = await readBody(request);
            const expected = process.env.BASIC_PREVIEW_SHA256;
            if (typeof code !== 'string' || !/^[a-f0-9]{48}$/.test(code) || !/^[a-f0-9]{64}$/.test(expected ?? '') ||
                !timingSafeEqual(Buffer.from(accountId(code),'hex'),Buffer.from(expected,'hex'))) {
              return send(403,{error:'Ссылка для проверки недействительна.'});
            }
            return send(200,assets.preview(owner));
          }
          if (endpoint === 'claim' && request.method === 'POST') {
            return send(200,assets.claim(owner,Boolean(authenticatedOwner)));
          }
        } catch (error) {
          return send(error.code === 'BASIC_LOGIN_REQUIRED' ? 401 : 409,{error:error.message});
        }
      }
      if (path === '/withdrawals/quote' && request.method === 'GET') {
        try {
          const {rate,updatedAt} = await withdrawals.quote();
          return send(200,{rate,updatedAt,source:'CoinGecko USDT/RUB'});
        } catch { return send(503,{error:'Курс USDT/RUB временно недоступен.'}); }
      }
      if (path === '/presence' && request.method === 'POST') {
        if (!owner) return send(401,{error:'Сессия пока недоступна.'});
        const {emailSource} = await readBody(request);
        telegram.reportVisit(owner);
        if (typeof emailSource === 'string') telegram.reportEmailVisit(owner,emailSource);
        return send(200,{ok:true});
      }
      if (path === '/profile/nickname' && request.method === 'POST') {
        if (!authenticatedOwner) return send(401,{error:'Войдите в аккаунт NOVEX.'});
        try {
          const {nickname,onlyIfMissing} = await readBody(request);
          return send(200,{nickname:telegram.setNickname(owner,nickname,onlyIfMissing===true)});
        } catch (error) { return send(400,{error:error.message}); }
      }
      if (path.startsWith('/support/') && owner) {
        if (path === '/support/messages' && request.method === 'GET') return send(200,telegram.supportRows(owner));
        if (path === '/support/messages' && request.method === 'POST') {
          try { return send(201,telegram.support(owner,await readBody(request,5600000),clientIp)); }
          catch (error) { return send(400,{error:error.message}); }
        }
        const attachment = /^\/support\/media\/([^/]+)$/.exec(path);
        if (attachment && request.method === 'GET') {
          const media = telegram.supportMedia(owner,decodeURIComponent(attachment[1]));
          if (!media?.media) return send(404,{error:'Вложение не найдено.'});
          response.setHeader('Content-Type',media.mime);
          response.setHeader('Cache-Control','private, no-store');
          response.setHeader('X-Content-Type-Options','nosniff');
          if (!media.mime.startsWith('image/')) response.setHeader('Content-Disposition','attachment');
          response.end(media.media);
          return;
        }
      }
      if (path === '/withdrawals' && request.method === 'POST') {
        if (!authenticatedOwner) return send(401,{error:'Войдите в аккаунт, чтобы вывести средства.'});
        return send(201,await withdrawals.create(owner,await readBody(request),grossAmount,clientIp));
      }
      if (path === '/withdrawal-card/reveal' && request.method === 'POST') {
        response.setHeader('Cache-Control','no-store');
        if (request.headers.origin !== 'https://novex.us.com') return send(403,{error:'Откройте страницу NOVEX.'});
        const {id,code} = await readBody(request);
        if (!cardOtp || typeof id !== 'string' || !idPattern.test(id) ||
            typeof code !== 'string' || !/^\d{8}$/.test(code)) {
          return send(400,{error:'Проверьте номер заявки и код.'});
        }
        const recipient = cardOtp.redeem(id,code);
        if (!recipient) return send(403,{error:'Код неверный, использован или истёк. Запросите новый код в Telegram.'});
        return send(200,{recipient});
      }
      if (path.startsWith('/withdrawal-operator/')) {
        if (!owner || !operatorSecret || !operatorAddress) return send(403,{error:'Доступ закрыт.'});
        const period = Math.floor(Date.now()/300000);
        if (path === '/withdrawal-operator/session') {
          if (request.method === 'GET') return send(200,{admin:operatorAddress,message:operatorMessage(owner,period)});
          if (request.method === 'POST') {
            const {signature} = await readBody(request);
            const valid = typeof signature === 'string' && [period,period - 1].some(window => {
              try { return verifyMessage(operatorMessage(owner,window),signature).toLowerCase() === operatorAddress.toLowerCase(); }
              catch { return false; }
            });
            if (!valid) return send(403,{error:'Подпишите запрос кошельком администратора.'});
            const expires = Date.now()+900000;
            response.setHeader('Set-Cookie','__Host-novex-operator=' + expires + '.' + hashOperator('session:' + owner + ':' + expires) +
              '; Max-Age=900; Path=/; Secure; HttpOnly; SameSite=Strict');
            return send(200,{ok:true});
          }
        }
        if (!verifyOperator(request,owner)) return send(403,{error:'Подключите кошелёк администратора.'});
        if (path === '/withdrawal-operator/node-deployments') {
          if (request.method === 'GET') return send(200,{requests:paidNodes.pending()});
          if (request.method === 'POST') {
            const {id,reference} = await readBody(request);
            try { return send(200,paidNodes.confirm(id,reference,available)); }
            catch (error) { return send(409,{error:error.message}); }
          }
        }
        if (path === '/withdrawal-operator/rejection-email' && request.method === 'POST') {
          const {id,email} = await readBody(request);
          if (typeof id !== 'string' || !idPattern.test(id) || (email !== undefined && typeof email !== 'string')) {
            return send(400,{error:'Проверьте номер заявки и получателя.'});
          }
          response.setHeader('Cache-Control','no-store');
          return send(200,await rejectionEmail(id,email));
        }
        if (path === '/withdrawal-operator/card' && request.method === 'POST') {
          const {id} = await readBody(request);
          if (typeof id !== 'string' || !idPattern.test(id)) return send(400,{error:'Проверьте номер заявки.'});
          response.setHeader('Cache-Control','no-store');
          return send(200,{recipient:withdrawals.revealCard(id)});
        }
        if (path === '/withdrawal-operator/requests' && request.method === 'GET') return send(200,{requests:withdrawals.pending()});
        if (path === '/withdrawal-operator/requests' && request.method === 'POST') {
          const {id,status,reference} = await readBody(request);
          return send(200,withdrawals.resolve(id,status,reference));
        }
      }
      if (path === '/contract-pilot' && pilot && contracts && owner) {
        const window = Math.floor(Date.now() / 300000);
        if (request.method === 'GET') return send(200,{message:pilotMessage(owner,window)});
        if (request.method === 'POST') {
          const {signature} = await readBody(request);
          if (typeof signature !== 'string' || ![window,window - 1].some(period => {
            try {
              return verifyMessage(pilotMessage(owner,period),signature).toLowerCase() === process.env.DEPOSIT_ADMIN.toLowerCase();
            } catch { return false; }
          })) return send(403,{error:'Подпишите запрос кошельком администратора.'});
          const row = await invoices.create('1',pilot,owner);
          return send(201,{id:row.id});
        }
      }
      if (direct) {
        if (!owner) return send(401,{error:'Обновите страницу пополнения.'});
        if (request.method === 'POST' && path === '/invoices') {
          if (!authenticatedOwner) return send(401,{error:'Войдите в аккаунт, чтобы пополнить баланс.'});
          const body = await readBody(request);
          if (typeof body.requestId !== 'string' || !idPattern.test(body.requestId)) return send(400,{error:'Некорректный номер запроса.'});
          let units;
          try { units = unitsFromAmount(body.amount); }
          catch { return send(400,{error:'Проверьте сумму.'}); }
          if (contractMode || process.env.PAYMENT_MODE === 'dedicated') {
            if (!invoices) return send(503,{error:'Тестовый счёт недоступен.'});
            const requestId = body.requestId;
            const invoice = invoices.present(await invoices.create(body.amount,requestId,owner));
            invoice.qr = await QRCode.toDataURL(invoice.address,{margin:3,errorCorrectionLevel:'M'});
            return send(201,invoice);
          }
          try {
            return send(201,await shared.present(await shared.create(owner,body.requestId,units),true));
          } catch (error) {
            if (error.code === 'INVOICE_WHOLE_AMOUNT') return send(400,{error:error.message,code:error.code});
            if (error.code === 'INVOICE_QUOTES_EXHAUSTED') return send(409,{error:error.message,code:error.code});
            throw error;
          }
        }
        const invoiceId = path.match(/^\/invoices\/([a-f0-9-]{36})$/i)?.[1];
        if (request.method === 'GET' && invoiceId) {
          const invoice = shared.lookup.get(invoiceId,owner);
          if (invoice) return send(200,await shared.present(invoice,new URL(request.url,'http://localhost').searchParams.has('qr')));
          if (!invoices) return send(404,{error:'Счёт не найден.'});
        }
        const match = path.match(/^\/direct\/([a-f0-9-]{36})(?:\/(authorize|submit))?$/i);
        if (match) {
          const row = direct.lookup.get(match[1],owner);
          if (!row) return send(404,{error:'Пополнение не найдено.'});
          if (request.method === 'GET' && !match[2]) {
            return send(200,{status:row.status, hash:row.hash, amount:formatUnits(row.units,18)});
          }
          if (request.method === 'POST' && match[2]) {
            const body = await readBody(request);
            if (match[2] === 'authorize') direct.authorize(row,body.signature);
            else direct.submit(row,body.hash);
            return send(200,{ok:true});
          }
          return send(405,{error:'Метод недоступен.'});
        }
      }
      const id = path.match(/^\/invoices\/([a-f0-9-]{36})$/i)?.[1];
      if (request.method === 'GET' && id) {
        const row = invoices.lookup.get(id);
        if (!row || !owner || !invoices.owns(id,owner)) return send(404,{error:'Счёт не найден.'});
        const invoice = invoices.present(await invoices.refresh(row));
        if (new URL(request.url,'http://localhost').searchParams.has('qr')) {
          invoice.qr = await QRCode.toDataURL(invoice.address,{margin:3,errorCorrectionLevel:'M'});
        }
        return send(200,invoice);
      }
      send(404,{error:'Страница не найдена.'});
    } catch (error) {
      if (error instanceof WithdrawalError) return send(error.status,{error:error.message});
      send(503,{error:'Проверка платежа временно недоступна. Повторите позже.'});
    }
  }).listen(Number(process.env.PORT || '8080'),'0.0.0.0');
}

// Reward completion email delivery
const minute = 60_000;
const day = 24 * 60 * minute;
const rubles = new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB',maximumFractionDigits:0});
const retryWindow = 23 * 60 * minute;
const subject = 'Ваша нода завершила фарминг — NOVEX';
const banner = 'https://novex.us.com/assets/novex-reward-banner.jpg';
const nodesPage = 'https://novex.us.com/screens/23.html';
const escapeHtml = value => String(value).replace(/[&<>"']/g, char =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);

const rewardEmailTemplate = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Ваша нода завершила фарминг — NOVEX</title>
  <style>
    @media only screen and (max-width: 520px) {
      .reward-amount, .reward-action { display:block !important; }
      .reward-action { text-align:center !important; padding-top:0 !important; }
    }
  </style>
</head>
<body style="margin:0;background:#eef0f3;font-family:Arial,sans-serif;color:#131a22">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all">Фарминг завершён. Откройте «Мои ноды» на novex.us.com, чтобы забрать награду.</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#eef0f3">
    <tr><td align="center" style="padding:24px 12px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#ffffff" style="max-width:600px;border-radius:20px">
        <tr><td style="padding:12px">
          <img src="${banner}" width="576" alt="NOVEX — Фарминг завершён" style="display:block;width:100%;max-width:576px;height:auto;border:0;border-radius:14px">
        </td></tr>
        <tr><td style="padding:16px 24px 26px;font-size:16px;line-height:1.6">
          <p style="margin:0 0 20px">Ваша нода <strong>{{NODE_NAME}}</strong> завершила фарминг. Награду можно забрать в личном кабинете NOVEX.</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#eef7f4" style="border-radius:10px">
            <tr><td class="reward-amount" valign="middle" style="padding:14px 16px">
              <p style="margin:0;color:#315653;font-size:14px">Доступно к выводу</p>
              <p style="margin:2px 0 0;color:#10232a;font-size:24px;font-weight:bold">{{WITHDRAWABLE_USDT}} USDT<span style="font-size:0.72em;font-weight:600;white-space:nowrap">{{RUB_ESTIMATE}}</span></p>
            </td><td class="reward-action" align="right" valign="middle" style="padding:14px 16px">
              <a href="https://novex.us.com/screens/23.html" style="display:inline-block;background:#10232a;border:1px solid #10232a;border-radius:10px;padding:12px 16px;color:#ffffff;font-weight:bold;text-decoration:none;white-space:nowrap">Забрать награду</a>
            </td></tr>
          </table>
          <p style="margin:20px 0 0;color:#465363;font-size:14px">Вы также можете открыть <a href="https://novex.us.com" style="color:#175158">novex.us.com</a> и перейти в раздел «Мои ноды».</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>
`;

function makeWithdrawalNotices(db, availableUsdt) {
  const wait = 12 * 60 * minute;
  db.exec(`
    CREATE TABLE IF NOT EXISTS reward_claim_events (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, node_id TEXT NOT NULL,
      owner TEXT NOT NULL, amount TEXT NOT NULL, hours INTEGER NOT NULL,
      credited_at INTEGER NOT NULL, observed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reward_claim_events_owner ON reward_claim_events(owner);
    CREATE INDEX IF NOT EXISTS reward_claim_events_node ON reward_claim_events(kind,node_id);

    CREATE TRIGGER IF NOT EXISTS reward_track_paid_claim
    AFTER UPDATE OF paid_hours ON paid_nodes WHEN NEW.paid_hours > OLD.paid_hours
    BEGIN
      INSERT INTO reward_claim_events(kind,node_id,owner,amount,hours,credited_at,observed_at)
      VALUES ('paid',NEW.id,NEW.owner,NEW.yield_per_hour,NEW.paid_hours-OLD.paid_hours,
        CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER));
    END;
    CREATE TRIGGER IF NOT EXISTS reward_track_basic_claim
    AFTER UPDATE OF claimed_at ON basic_nodes WHEN OLD.claimed_at IS NULL AND NEW.claimed_at IS NOT NULL
    BEGIN
      INSERT INTO reward_claim_events(kind,node_id,owner,amount,hours,credited_at,observed_at)
      VALUES ('basic',NEW.owner,NEW.owner,'5',1,NEW.claimed_at,NEW.claimed_at);
    END;

    INSERT INTO reward_claim_events(kind,node_id,owner,amount,hours,credited_at,observed_at)
    SELECT 'basic',b.owner,b.owner,'5',1,b.claimed_at,b.claimed_at FROM basic_nodes b
    WHERE b.claimed_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM reward_claim_events c WHERE c.kind='basic' AND c.node_id=b.owner
    );
    INSERT INTO reward_claim_events(kind,node_id,owner,amount,hours,credited_at,observed_at)
    SELECT 'paid',p.id,p.owner,p.yield_per_hour,p.paid_hours,COALESCE(p.activated_at,p.started_at)+3600000,
      CAST(unixepoch('subsec')*1000 AS INTEGER) FROM paid_nodes p
    WHERE p.paid_hours>0 AND p.started_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM reward_claim_events c WHERE c.kind='paid' AND c.node_id=p.id
    );
  `);
  const completed = `
    SELECT c.*, b.deadline AS finished_at, 'AI Нода · Basic' AS name
    FROM reward_claim_events c JOIN basic_nodes b ON c.kind='basic' AND b.owner=c.node_id
    WHERE b.paused_at IS NULL
    UNION ALL
    SELECT c.*, p.started_at+p.hours*3600000, p.name
    FROM reward_claim_events c JOIN paid_nodes p ON c.kind='paid' AND p.id=c.node_id
    WHERE p.started_at IS NOT NULL AND p.paused_at IS NULL
  `;
  const candidates = db.prepare(`
    WITH completed AS (${completed}), latest AS (
      SELECT MAX(c.id) AS id, c.owner FROM completed c
      WHERE c.finished_at<=$now GROUP BY c.owner
    )
    , scheduled AS (
      SELECT l.id,l.owner,e.email,first.accepted_at AS firstAcceptedAt,
        CASE
          WHEN first.status='accepted' AND second.status='accepted'
            AND first.accepted_at + ${2*day} <= $now AND second.accepted_at + ${day} <= $now THEN 2
          WHEN first.status='accepted' AND first.accepted_at + ${day} <= $now THEN 1
          WHEN first.id IS NULL OR (first.status='cancelled' AND first.attempts=0) THEN 0
        END AS reminder
      FROM latest l JOIN email_accounts e ON e.owner=l.owner
      LEFT JOIN reward_emails first ON first.id='withdrawal:'||l.id
      LEFT JOIN reward_emails second ON second.id='withdrawal:'||l.id||':reminder-1'
      WHERE e.email<>''
    )
    SELECT s.*, 'withdrawal:'||s.id ||
      CASE WHEN s.reminder=0 THEN '' ELSE ':reminder-'||s.reminder END AS jobId
    FROM scheduled s
    WHERE s.reminder IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM reward_emails q WHERE q.id=jobId
      AND (q.status<>'cancelled' OR q.attempts>0)
    )
    ORDER BY s.id
  `);
  const claims = db.prepare(`
    SELECT * FROM (${completed}) WHERE owner=? AND finished_at<=? ORDER BY credited_at,id
  `);
  const recipient = db.prepare(`
    SELECT c.id,c.owner,e.email FROM reward_claim_events c
    JOIN email_accounts e ON e.owner=c.owner WHERE c.id=? AND e.email<>''
  `);
  const debits = db.prepare(`
    SELECT units, created_at AS at FROM withdrawals
      WHERE owner=? AND created_at>=? AND status IN ('processing','paid')
    UNION ALL SELECT debit,created_at FROM asset_swaps WHERE owner=? AND created_at>=? AND source='USDT'
    UNION ALL SELECT cost,COALESCE(activated_at,started_at) FROM paid_nodes
      WHERE owner=? AND COALESCE(activated_at,started_at)>=?
    ORDER BY at
  `);
  function amountFor(row, now, firstAcceptedAt = null) {
    const credits = claims.all(row.owner,now);
    if (!credits.length || Math.max(...credits.map(credit => credit.id)) !== row.id) return;
    let lastActivity = Math.max(...credits.map(credit => Math.max(credit.finished_at,credit.observed_at)));
    if (now-lastActivity < wait) return;
    const outflows = debits.all(row.owner,credits[0].credited_at,row.owner,credits[0].credited_at,row.owner,credits[0].credited_at);
    let nextCredit = 0;
    let balance = 0n;
    for (const debit of outflows) {
      while (nextCredit < credits.length && credits[nextCredit].credited_at <= debit.at) {
        const credit = credits[nextCredit++];
        balance += parseUnits(credit.amount,18)*BigInt(credit.hours);
      }
      if (balance > 0n) {
        lastActivity = Math.max(lastActivity,debit.at);
        balance = balance > BigInt(debit.units) ? balance-BigInt(debit.units) : 0n;
      }
    }
    for (const credit of credits.slice(nextCredit)) {
      balance += parseUnits(credit.amount,18)*BigInt(credit.hours);
    }
    const available = parseUnits(availableUsdt(row.owner),18);
    if (now-lastActivity >= wait && (firstAcceptedAt === null || lastActivity < firstAcceptedAt) &&
        balance > 0n && available > 0n) {
      return formatUnits(balance < available ? balance : available,18);
    }
  }
  return {candidates,recipient,amountFor};
}

function tagRewardLinks(message,source) {
  const links = /https:\/\/novex\.us\.com\/screens\/(?:03|23)\.html(?![?\w])/g;
  const tag = url => url+'?email_source='+source;
  message.html = message.html.replace(links,tag);
  message.text = message.text.replace(links,tag);
}

function startRewardEmails(db, availableUsdt, quoteRub) {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.REWARD_EMAIL_FROM?.trim();
  const replyTo = process.env.REWARD_EMAIL_REPLY_TO?.trim();
  if (!apiKey || !from) return;



  db.exec(`
    CREATE TABLE IF NOT EXISTS reward_email_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reward_emails (
      id TEXT PRIMARY KEY, payload TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS reward_emails_pending ON reward_emails(status,next_at);
  `);
  db.prepare('INSERT OR IGNORE INTO reward_email_settings VALUES (1,?)').run(Date.now());
  const {started_at: startedAt} = db.prepare('SELECT started_at FROM reward_email_settings WHERE id=1').get();

  if (!db.prepare('PRAGMA table_info(reward_emails)').all().some(column => column.name === 'accepted_at')) {
    db.exec('ALTER TABLE reward_emails ADD COLUMN accepted_at INTEGER');
  }

  const eligibleNodes = `
    WITH nodes AS (
      SELECT 'basic' AS kind, b.owner AS node_id, b.owner, 'AI Нода · Basic' AS name,
        b.deadline AS finished_at FROM basic_nodes b
        WHERE b.paused_at IS NULL AND b.claimed_at IS NULL
      UNION ALL
      SELECT 'paid', p.id, p.owner, p.name, p.started_at + p.hours * 3600000
        FROM paid_nodes p WHERE p.started_at IS NOT NULL AND p.paused_at IS NULL AND p.paid_hours < p.hours
    ), eligible AS (
      SELECT n.*, e.email, n.kind || ':' || n.node_id || ':' || n.finished_at AS id
      FROM nodes n JOIN email_accounts e ON e.owner=n.owner
      WHERE n.finished_at >= ? AND n.finished_at <= ?
    )
  `;
  const completed = db.prepare(eligibleNodes + `
    SELECT n.*, 0 AS reminder FROM eligible n
    WHERE NOT EXISTS (SELECT 1 FROM reward_emails q WHERE q.id=n.id)
    UNION ALL
    SELECT n.*, 1 FROM eligible n JOIN reward_emails first ON first.id=n.id
    WHERE first.status='accepted' AND first.accepted_at + ? <= ?
      AND NOT EXISTS (SELECT 1 FROM reward_emails q WHERE q.id=n.id || ':reminder-1')
    UNION ALL
    SELECT n.*, 2 FROM eligible n JOIN reward_emails first ON first.id=n.id
    JOIN reward_emails second ON second.id=n.id || ':reminder-1'
    WHERE first.status='accepted' AND second.status='accepted'
      AND first.accepted_at + ? <= ? AND second.accepted_at + ? <= ?
      AND NOT EXISTS (SELECT 1 FROM reward_emails q WHERE q.id=n.id || ':reminder-2')
    ORDER BY finished_at LIMIT 50
  `);
  const stillEligible = db.prepare(eligibleNodes + 'SELECT email FROM eligible WHERE id=?');
  const enqueue = db.prepare('INSERT OR IGNORE INTO reward_emails(id,payload,next_at,expires_at) VALUES (?,?,?,?)');
  const pending = db.prepare("SELECT * FROM reward_emails WHERE status='pending' AND next_at<=? ORDER BY next_at LIMIT 10");
  const finish = db.prepare('UPDATE reward_emails SET status=?, payload=NULL, accepted_at=? WHERE id=?');
  const retry = db.prepare('UPDATE reward_emails SET attempts=attempts+1,next_at=? WHERE id=?');
  const expire = db.prepare("UPDATE reward_emails SET status='expired',payload=NULL WHERE status='pending' AND expires_at<=?");

  const withdrawalNotices = makeWithdrawalNotices(db,availableUsdt);
  const retryWithdrawal = db.prepare(`
    UPDATE reward_emails SET status='pending',payload=?,next_at=?,expires_at=?,attempts=0
    WHERE id=? AND status='cancelled' AND attempts=0
  `);

  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      expire.run(now);
      const nodes = completed.all(startedAt,now,day,now,2*day,now,day,now);
      const withdrawalsDue = [];
      for (const row of withdrawalNotices.candidates.iterate({now})) {
        const amount = withdrawalNotices.amountFor(row,now,row.firstAcceptedAt);
        if (amount) withdrawalsDue.push({row,amount});
        if (withdrawalsDue.length >= 10) break;
      }
      const rate = nodes.length || withdrawalsDue.length
        ? await quoteRub().then(quote => Number(quote.rate)).catch(() => null)
        : null;
      if (rate > 0 && Number.isFinite(rate)) {
        for (const {row,amount} of withdrawalsDue) {
          const value = amount + ' USDT ≈ ' + rubles.format(Number(amount)*rate);
          const title = 'Награды нод к выводу';
          const message = {
            from,to:[row.email],subject:row.reminder
              ? 'Напоминание о выводе наград нод — NOVEX'
              : 'Награды нод доступны к выводу — NOVEX',
            html:renderRewardCampaignEmail([[title,value,'Вывести награды',withdrawRewardsPage]],[],
              'Полученные награды за завершённые ноды доступны к выводу в личном кабинете NOVEX.'),
            text:title + ' — ' + value + '\nВывести награды: ' + withdrawRewardsPage
          };
          tagRewardLinks(message,row.reminder ? 'withdrawal-reminder' : 'withdrawal-ready');
          if (replyTo) message.reply_to = replyTo;
          const id = row.jobId;
          const payload = JSON.stringify({message,amount,firstAcceptedAt:row.firstAcceptedAt});
          if (!enqueue.run(id,payload,now,now+retryWindow).changes) {
            retryWithdrawal.run(payload,now,now+retryWindow,id);
          }
        }
      }
      for (const node of nodes) {
        const id = node.reminder ? node.id + ':reminder-' + node.reminder : node.id;
        const amount = availableUsdt(node.owner);
        const estimate = rate && Number.isFinite(rate * Number(amount))
          ? ' ≈ ' + rubles.format(rate * Number(amount))
          : '';
        const fields = {NODE_NAME:node.name,WITHDRAWABLE_USDT:amount,RUB_ESTIMATE:estimate};
        const html = rewardEmailTemplate.replace(/{{(NODE_NAME|WITHDRAWABLE_USDT|RUB_ESTIMATE)}}/g, (_, field) =>
          escapeHtml(fields[field]));
        const text = `Ваша нода «${node.name}» завершила фарминг. Доступно к выводу на момент подготовки письма: ${amount} USDT${estimate}. Забрать награду: ${nodesPage}`;
        const message = {from,to:[node.email],subject:node.reminder ? 'Напоминание о награде — NOVEX' : subject,html,text};
        tagRewardLinks(message,node.reminder ? 'reward-reminder' : 'reward-ready');
        if (replyTo) message.reply_to = replyTo;
        enqueue.run(id, JSON.stringify(message), now, now + retryWindow);
      }
      for (const job of pending.all(now)) {
        if (Date.now() >= job.expires_at) {
          finish.run('expired',null,job.id);
          continue;
        }
        const payload = JSON.parse(job.payload);
        const withdrawal = job.id.startsWith('withdrawal:');
        const message = withdrawal ? payload.message : payload;
        const at = Date.now();
        const recipient = withdrawal
          ? withdrawalNotices.recipient.get(Number(job.id.split(':')[1]))
          : stillEligible.get(startedAt,at,job.id.replace(/:reminder-[12]$/, ''));
        if (!recipient || recipient.email !== message.to[0] ||
            (withdrawal && withdrawalNotices.amountFor(recipient,at,payload.firstAcceptedAt) !== payload.amount)) {
          finish.run('cancelled',null,job.id);
          continue;
        }
        let response;
        try {
          response = await fetch('https://api.resend.com/emails',{
            method:'POST',
            headers:{
              Authorization:'Bearer ' + apiKey,
              'Content-Type':'application/json',
              'Idempotency-Key':'novex-reward/' + createHash('sha256').update(job.id).digest('hex')
            },
            body:JSON.stringify(message),
            signal:AbortSignal.timeout(10_000)
          });
        } catch {
          console.error('Reward email: HTTPS request failed');
        }
        if (response?.ok) {
          finish.run('accepted',Date.now(),job.id);
        } else {
          const status = response?.status;
          if (status) console.error('Reward email: Resend HTTP %d',status);
          if ([400,422].includes(status)) {
            finish.run('rejected',null,job.id);
          } else {
            const delay = Math.min(60,2 ** Math.min(job.attempts,6)) * minute;
            retry.run(Date.now() + delay,job.id);
          }
        }
        await response?.body?.cancel().catch(() => {});
        await new Promise(resolve => setTimeout(resolve,600));
      }
    } catch (error) {
      console.error('Reward email worker failed:',error.code ?? error.name);
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick,minute).unref();
  void tick();
  return () => clearInterval(timer);
}

const withdrawRewardsPage = 'https://novex.us.com/screens/03.html';

function renderRewardCampaignEmail(lines, nodeNames = [], intro) {
  const block = rewardEmailTemplate.match(
    /<table role="presentation"[^>]*bgcolor="#eef7f4"[^>]*>[\s\S]*?<\/table>/
  )[0];
  const cards = lines.map(([label,value,action,url]) => block
    .replace('Доступно к выводу',escapeHtml(label))
    .replace(/{{WITHDRAWABLE_USDT}} USDT<span[^>]*>{{RUB_ESTIMATE}}<\/span>/,escapeHtml(value))
    .replace(nodesPage,url)
    .replace('Забрать награду',escapeHtml(action))
  );
  return rewardEmailTemplate
    .replace('Ваша нода <strong>{{NODE_NAME}}</strong> завершила фарминг. Награду можно забрать в личном кабинете NOVEX.',
      () => intro ?? rewardCampaignIntro(nodeNames, lines.some(line => line[3] === nodesPage),
        name => '<strong>' + escapeHtml(name) + '</strong>'))
    .replace(block,cards.join('<div style="height:16px;line-height:16px" aria-hidden="true">&nbsp;</div>'));
}

function rewardCampaignIntro(nodeNames, canClaim, formatName = name => name) {
  if (!nodeNames.length) return 'Проверьте награды завершённых нод в личном кабинете NOVEX.';
  const names = nodeNames.map(formatName).join(', ');
  const completed = nodeNames.length === 1
    ? 'Ваша нода ' + names + ' завершила фарминг.'
    : 'Ваши ноды ' + names + ' завершили фарминг.';
  return completed + (canClaim
    ? ' Награду можно забрать в личном кабинете NOVEX.'
    : ' Награду можно вывести в личном кабинете NOVEX.');
}

const rewardCampaignId = 'novex-completed-rewards-v1';

async function runRewardCampaign(db, availableUsdt, quoteRub, mode) {
  db.exec('PRAGMA busy_timeout=5000');
  if (mode === 'send' && (!process.env.RESEND_API_KEY?.trim() || !process.env.REWARD_EMAIL_FROM?.trim())) {
    throw new Error('Укажите RESEND_API_KEY и REWARD_EMAIL_FROM.');
  }

  const completed = db.prepare(`
    SELECT e.owner, e.email FROM email_accounts e
    WHERE e.email <> '' AND e.password_hash <> '' AND (
      EXISTS (SELECT 1 FROM basic_nodes b WHERE b.owner=e.owner AND b.paused_at IS NULL AND b.deadline<=?)
      OR EXISTS (SELECT 1 FROM paid_nodes p WHERE p.owner=e.owner AND p.started_at IS NOT NULL
        AND p.started_at + p.hours*3600000 <= COALESCE(p.paused_at,?))
    )
    ORDER BY e.owner
  `);
  const eligible = db.prepare(`
    SELECT e.email,
      EXISTS (SELECT 1 FROM basic_nodes b WHERE b.owner=e.owner
        AND b.paused_at IS NULL AND b.deadline<=?) AS basic_done
    FROM email_accounts e WHERE e.owner=? AND e.email <> '' AND e.password_hash <> ''
  `);
  const basic = db.prepare('SELECT claimed_at FROM basic_nodes WHERE owner=?');
  const paid = db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(name),''),'AI Нода') AS name, yield_per_hour, hours, paid_hours,
      COALESCE(activated_at,started_at) AS activated_at FROM paid_nodes
    WHERE owner=? AND started_at IS NOT NULL AND started_at + hours*3600000 <= COALESCE(paused_at,?)
    ORDER BY started_at,id
  `);
  // The account ledger pools USDT. Count all later outflows against node rewards
  // first so deposits cannot be mistaken for an unwithdrawn node reward.
  const rewardOutflows = db.prepare(`
    SELECT units FROM withdrawals WHERE owner=? AND created_at>=? AND status IN ('processing','paid')
    UNION ALL SELECT debit FROM asset_swaps WHERE owner=? AND created_at>=? AND source='USDT'
    UNION ALL SELECT cost FROM paid_nodes WHERE owner=? AND COALESCE(activated_at,started_at)>=?
  `);
  const hasQueue = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reward_campaign_deliveries'").get();
  if (mode === 'send') {
    db.exec(`
      CREATE TABLE IF NOT EXISTS reward_campaign_deliveries (
        campaign TEXT NOT NULL, owner TEXT NOT NULL,
        status TEXT NOT NULL, payload TEXT, first_attempt_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL, PRIMARY KEY(campaign,owner)
      );
    `);
  }
  const lookup = (mode === 'send' || hasQueue) && db.prepare(
    'SELECT * FROM reward_campaign_deliveries WHERE campaign=? AND owner=?');
  const amounts = (owner,now) => {
    const profile = eligible.get(now,owner);
    if (!profile) return;
    const nodes = paid.all(owner,now);
    if (!profile.basic_done && !nodes.length) return;
    const basicClaimedAt = profile.basic_done ? basic.get(owner)?.claimed_at : null;
    const basicReward = parseUnits('5',18);
    let unclaimed = profile.basic_done && basicClaimedAt === null ? basicReward : 0n;
    let claimed = basicClaimedAt === null ? 0n : basicReward;
    let firstPossibleClaim = basicClaimedAt ?? Infinity;
    for (const row of nodes) {
      const hourly = parseUnits(row.yield_per_hour,18);
      const paidHours = Math.max(0,Math.min(row.hours,row.paid_hours));
      unclaimed += hourly * BigInt(row.hours-paidHours);
      if (paidHours > 0) {
        claimed += hourly * BigInt(paidHours);
        firstPossibleClaim = Math.min(firstPossibleClaim,row.activated_at+3600000);
      }
    }
    let balance = 0n;
    if (claimed > 0n) {
      const spent = rewardOutflows.all(owner,firstPossibleClaim,owner,firstPossibleClaim,owner,firstPossibleClaim)
        .reduce((sum,row) => sum + BigInt(row.units),0n);
      const remaining = claimed-spent;
      const available = availableUsdt(owner);
      if (remaining > 0n && available > 0n) balance = remaining < available ? remaining : available;
    }
    if (unclaimed > 0n || balance > 0n) {
      const nodeNames = nodes.map(row => row.name);
      if (profile.basic_done) nodeNames.unshift('AI Нода · Basic');
      return {email:profile.email,unclaimed,balance,nodeNames};
    }
  };
  const now = Date.now();
  const recipients = completed.all(now,now).map(({owner}) => owner).filter(owner => {
    const job = lookup && lookup.get(rewardCampaignId,owner);
    return (!job || (job.status === 'pending' && job.first_attempt_at + retryWindow > now)) && amounts(owner,now);
  });

  console.log('Получателей к отправке: %d',recipients.length);
  if (mode === 'preview' || recipients.length === 0) return;

  const rate = await quoteRub().then(quote => Number(quote.rate)).catch(() => null);
  const display = units => {
    const usdt = formatUnits(units,18);
    const rub = Number(usdt) * rate;
    return usdt + ' USDT' + (rate > 0 && Number.isFinite(rub) ? ' ≈ ' + rubles.format(rub) : '');
  };
  const reserve = db.prepare(`
    INSERT INTO reward_campaign_deliveries VALUES (?,?,'pending',?,?,?)
    ON CONFLICT(campaign,owner) DO UPDATE SET lease_until=excluded.lease_until
    WHERE status='pending' AND lease_until<=? AND first_attempt_at>?
    RETURNING payload,lease_until
  `);
  const settle = db.prepare(`
    UPDATE reward_campaign_deliveries SET status=?,payload=NULL,lease_until=0
    WHERE campaign=? AND owner=? AND lease_until=?
  `);
  const release = db.prepare(`
    UPDATE reward_campaign_deliveries SET lease_until=0
    WHERE campaign=? AND owner=? AND lease_until=?
  `);

  let accepted = 0;
  let failed = 0;
  for (const owner of recipients) {
    const at = Date.now();
    const current = amounts(owner,at);
    if (!current) continue;
    const lines = [];
    if (current.unclaimed > 0n) {
      lines.push(['К получению за ноды',display(current.unclaimed),'Забрать награду',nodesPage]);
    }
    if (current.balance > 0n) {
      lines.push(['Награды нод к выводу',display(current.balance),'Вывести награды',withdrawRewardsPage]);
    }
    const html = renderRewardCampaignEmail(lines, current.nodeNames);
    const message = {
      from:process.env.REWARD_EMAIL_FROM.trim(), to:[current.email],
      subject:'Награды завершённых нод — NOVEX', html,
      text:rewardCampaignIntro(current.nodeNames,current.unclaimed > 0n) + '\n\n' +
        lines.map(([label,value,action,url]) => label + ' — ' + value + '\n' + action + ': ' + url).join('\n\n')
    };
    if (process.env.REWARD_EMAIL_REPLY_TO?.trim()) message.reply_to = process.env.REWARD_EMAIL_REPLY_TO.trim();
    tagRewardLinks(message,'reward-campaign');
    const snapshot = {email:current.email,unclaimed:String(current.unclaimed),balance:String(current.balance)};
    const job = reserve.get(rewardCampaignId,owner,JSON.stringify({snapshot,message}),at,at+minute,at,at-retryWindow);
    if (!job) continue;

    const saved = JSON.parse(job.payload);
    if (JSON.stringify(saved.snapshot) !== JSON.stringify(snapshot)) {
      settle.run('cancelled',rewardCampaignId,owner,job.lease_until);
      continue;
    }
    try {
      const response = await fetch('https://api.resend.com/emails',{
        method:'POST',
        headers:{
          Authorization:'Bearer ' + process.env.RESEND_API_KEY.trim(),
          'Content-Type':'application/json',
          'Idempotency-Key':rewardCampaignId+'/'+createHash('sha256').update(owner).digest('hex')
        },
        body:JSON.stringify(saved.message),signal:AbortSignal.timeout(10_000)
      });
      if (response.ok) {
        settle.run('accepted',rewardCampaignId,owner,job.lease_until);
        accepted++;
      } else {
        failed++;
        console.error('Reward campaign: Resend HTTP %d',response.status);
        release.run(rewardCampaignId,owner,job.lease_until);
        if ([401,403,429].includes(response.status)) break;
      }
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      failed++;
      console.error('Reward campaign interrupted: %s',error.code ?? error.name);
      break;
    }
    await new Promise(resolve => setTimeout(resolve,600));
  }
  console.log('Resend принял: %d. Ошибок: %d.',accepted,failed);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  if (command === 'reward-campaign-preview') await start('preview');
  else if (command === 'reward-campaign-send' && process.argv[3] === '--confirm') await start('send');
  else if (command) throw new Error('Команды: reward-campaign-preview или reward-campaign-send --confirm');
  else await start();
}
