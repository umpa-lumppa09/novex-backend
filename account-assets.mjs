import {formatUnits,parseUnits} from 'ethers';

const scale = 10n ** 18n;
const validAssets = new Set(['USDT','ETH','SOL']);

export function makeAccountAssets(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS asset_swaps (
    owner TEXT NOT NULL, request_id TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
    debit TEXT NOT NULL, credit TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(owner,request_id)
  );
  CREATE TABLE IF NOT EXISTS basic_nodes (
    owner TEXT PRIMARY KEY,wallet TEXT NOT NULL UNIQUE, deadline INTEGER NOT NULL, claimed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS basic_preview (
    id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL
  );`);
  if (!db.prepare('PRAGMA table_info(basic_nodes)').all().some(column => column.name === 'paused_at')) {
    db.exec('ALTER TABLE basic_nodes ADD COLUMN paused_at INTEGER');
  }
  if (!db.prepare('PRAGMA table_info(basic_nodes)').all().some(column => column.name === 'activated_at')) {
    db.exec('ALTER TABLE basic_nodes ADD COLUMN activated_at INTEGER');
    db.exec('UPDATE basic_nodes SET activated_at=deadline-43200000');
  }
  if (!db.prepare('PRAGMA table_info(basic_nodes)').all().some(column => column.name === 'activation_ip')) {
    db.exec('ALTER TABLE basic_nodes ADD COLUMN activation_ip TEXT');
  }
  const ownNode = db.prepare('SELECT deadline,claimed_at,wallet,paused_at,activated_at FROM basic_nodes WHERE owner=?');

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function quantity(owner, asset) {
    return db.prepare('SELECT source,target,debit,credit FROM asset_swaps WHERE owner=? AND (source=? OR target=?)')
      .all(owner,asset,asset).reduce((sum,row) => sum + (row.target === asset ? BigInt(row.credit) : -BigInt(row.debit)),0n);
  }

  function present(row) {
    return {from:formatUnits(row.debit,18)+' '+row.source,to:formatUnits(row.credit,18)+' '+row.target,date:new Date(row.created_at).toISOString()};
  }

  function swap(owner,input,prices,balance) {
    const {from,to,amount,requestId}=input;
    if (!validAssets.has(from) || !validAssets.has(to) || from === to ||
        typeof amount !== 'string' || !/^\d{1,12}(?:\.\d{1,18})?$/.test(amount) ||
        typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId)) throw new Error('Проверьте параметры обмена.');
    const debit = parseUnits(amount,18);
    if (debit <= 0n) throw new Error('Введите сумму обмена.');
    return transaction(() => {
      const prior = db.prepare('SELECT * FROM asset_swaps WHERE owner=? AND request_id=?').get(owner,requestId);
      if (prior) {
        if (prior.source !== from || prior.target !== to || BigInt(prior.debit) !== debit) throw new Error('Номер обмена уже использован.');
        return present(prior);
      }
      if (debit > balance(owner,from)) throw new Error('Недостаточно средств для обмена.');
      const credit = debit * parseUnits(prices[from],8) * 997n / (parseUnits(prices[to],8) * 1000n);
      if (credit <= 0n) throw new Error('Сумма обмена слишком мала.');
      if (typeof input.minimum !== 'string' || !/^\d{1,12}(?:\.\d{1,18})?$/.test(input.minimum) ||
          credit < parseUnits(input.minimum,18)) throw new Error('Курс изменился. Проверьте новую сумму обмена.');
      const createdAt = Date.now();
      db.prepare('INSERT INTO asset_swaps VALUES (?,?,?,?,?,?,?)').run(owner,requestId,from,to,String(debit),String(credit),createdAt);
      return present({source:from,target:to,debit:String(debit),credit:String(credit),created_at:createdAt});
    });
  }

  function node(owner) {
    const row = ownNode.get(owner);
    return {activatedAt:row?.activated_at ?? null,deadline:row?.deadline ?? null,pausedAt:row?.paused_at ?? null,claimed:Boolean(row?.claimed_at),requiresAccount:Boolean(row?.wallet.startsWith('session:')) && !isPreview(owner),available:Math.max(0,88 - db.prepare('SELECT COUNT(*) AS n FROM basic_nodes').get().n)};
  }

  function activate(owner,wallet,skip,ip=null) {
    return transaction(() => {
      const old = ownNode.get(owner);
      if (old) {
        if (skip && !old.claimed_at) db.prepare('UPDATE basic_nodes SET deadline=? WHERE owner=? AND wallet=?').run(Date.now(),owner,wallet);
        return node(owner);
      }
      if (!node(owner).available) throw new Error('Все AI-ноды Basic уже активированы.');
      if (db.prepare('SELECT 1 FROM basic_nodes WHERE wallet=?').get(wallet)) throw new Error('Этот кошелёк уже активировал ноду.');
      const activatedAt = Date.now();
      db.prepare('INSERT INTO basic_nodes (owner,wallet,deadline,claimed_at,activated_at,activation_ip) VALUES (?,?,?,NULL,?,?)')
        .run(owner,wallet,activatedAt + (skip ? 0 : 43200000),activatedAt,ip);
      return node(owner);
    });
  }

  function isPreview(owner) {
    return db.prepare('SELECT 1 FROM basic_preview WHERE id=1 AND owner=?').get(owner) !== undefined;
  }

  function preview(owner) {
    return transaction(() => {
      const existing = db.prepare('SELECT owner FROM basic_preview WHERE id=1').get();
      if (existing && existing.owner !== owner) throw new Error('Ссылка уже использована.');
      const row = ownNode.get(owner);
      if (!row) {
        if (!node(owner).available) throw new Error('Все AI-ноды Basic уже активированы.');
        const activatedAt = Date.now();
        db.prepare('INSERT INTO basic_nodes (owner,wallet,deadline,claimed_at,activated_at) VALUES (?,?,?,NULL,?)')
          .run(owner,'session:' + owner,activatedAt,activatedAt);
      } else if (!row.claimed_at) {
        db.prepare('UPDATE basic_nodes SET deadline=? WHERE owner=?').run(Date.now(),owner);
      }
      db.prepare('INSERT OR IGNORE INTO basic_preview VALUES (1,?)').run(owner);
      return node(owner);
    });
  }

  function claim(owner, authenticated) {
    return transaction(() => {
      const row = ownNode.get(owner);
      if (!row || row.paused_at || row.deadline > Date.now()) throw new Error('Награда ещё недоступна.');
      if (row.claimed_at) return node(owner);
      if (!authenticated && row.wallet.startsWith('session:') && !isPreview(owner)) {
        const error = new Error('Войдите в аккаунт NOVEX, чтобы получить награду.');
        error.code = 'BASIC_LOGIN_REQUIRED';
        throw error;
      }
      db.prepare('UPDATE basic_nodes SET claimed_at=? WHERE owner=?').run(Date.now(),owner);
      return node(owner);
    });
  }

  function setPaused(owner,pause) {
    return transaction(() => {
      const row = ownNode.get(owner);
      const at = Date.now();
      if (!row || row.deadline <= (row.paused_at ?? at) || row.claimed_at) throw new Error('Нода недоступна или завершена.');
      if (pause && !row.paused_at) db.prepare('UPDATE basic_nodes SET paused_at=? WHERE owner=?').run(at,owner);
      if (!pause && row.paused_at) {
        db.prepare('UPDATE basic_nodes SET deadline=deadline+?,paused_at=NULL WHERE owner=?').run(at-row.paused_at,owner);
      }
      return node(owner);
    });
  }

  return {setPaused,quantity,swap,node,activate,preview,claim,
    bonus:owner=>ownNode.get(owner)?.claimed_at ? 5n*scale : 0n,
    history:owner=>db.prepare('SELECT * FROM asset_swaps WHERE owner=? ORDER BY created_at DESC LIMIT 30').all(owner).map(present)
  };
}

export function createUsdPrices(fetchPrice = fetch) {
  let cached;
  let pending;
  return function prices() {
    if (cached && Date.now()-cached.at < 60000) return Promise.resolve(cached.values);
    pending ??= (async () => {
      const response = await fetchPrice('https://api.coingecko.com/api/v3/simple/price?ids=tether,ethereum,solana&vs_currencies=usd&include_last_updated_at=true',{signal:AbortSignal.timeout(5000)});
      if (!response.ok) throw new Error('Курс обмена временно недоступен.');
      const data = await response.json();
      const entries = Object.entries({USDT:'tether',ETH:'ethereum',SOL:'solana'}).map(([asset,id]) => {
        const price = data[id];
        if (!Number.isFinite(price?.usd) || price.usd <= 0 || !price.last_updated_at ||
            Math.abs(Date.now() - price.last_updated_at*1000) > 600000) {
          throw new Error('Курс обмена временно недоступен.');
        }
        return [asset,price.usd.toFixed(8)];
      });
      cached = {at:Date.now(),values:Object.fromEntries(entries)};
      return cached.values;
    })().finally(() => {pending = undefined;});
    return pending;
  };
}
