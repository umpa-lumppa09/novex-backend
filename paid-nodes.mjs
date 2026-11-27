import {randomUUID} from 'node:crypto';
import {formatUnits,parseUnits} from 'ethers';

const hour = 3600000;
const plans = new Map([
  ['Relay Node S1',['17','1.29',18]],['Relay Node S2',['36.8','1.99',24]],
  ['Relay Node S3',['72.7','3.27',28]],['Relay Node S4',['145','4.02',36]],
  ['Compute Node C1',['280','13.3',24]],['Compute Node C2',['569','21.63',32]],['Compute Node C3',['1150','29.5',48]],
  ['Validator Node V1',['1875','48.6',48]],['Validator Node V2',['3400','60.5',72]],['Validator Node V3',['7999','105.7',96]]
]);

export function nodePlan(name,configuration='Базовая') {
  const key = typeof name === 'string' ? name.replace(' Nodes ',' Node ').replace(' С',' C') : '';
  const plan = plans.get(key);
  const level = ['Базовая','Продвинутая','Максимальная'].indexOf(configuration)+1;
  if (!plan || !level) return null;
  const [price,yieldPerHour,hours] = plan;
  return {name:key,cost:parseUnits(price,18)*BigInt(level),yieldPerHour,hours};
}

export function makePaidNodes(db, now = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS paid_nodes (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, cost TEXT NOT NULL, yield_per_hour TEXT NOT NULL,
    hours INTEGER NOT NULL, started_at INTEGER, paid_hours INTEGER NOT NULL DEFAULT 0,
    provision_reference TEXT UNIQUE, paused_at INTEGER, created_at INTEGER NOT NULL,
    UNIQUE(owner,name)
  );`);
  if (!db.prepare('PRAGMA table_info(paid_nodes)').all().some(column => column.name === 'activated_at')) {
    db.exec('ALTER TABLE paid_nodes ADD COLUMN activated_at INTEGER');
    db.exec('UPDATE paid_nodes SET activated_at=started_at WHERE started_at IS NOT NULL');
  }
  const byId = db.prepare('SELECT * FROM paid_nodes WHERE id=?');
  const byName = db.prepare('SELECT * FROM paid_nodes WHERE owner=? AND name=?');
  const ownRows = db.prepare('SELECT * FROM paid_nodes WHERE owner=? ORDER BY created_at DESC');
  function tx(run) {
    db.exec('BEGIN IMMEDIATE');
    try { const result=run(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  function show(row,at=now()) {
    const endAt = row.started_at === null ? null : row.started_at + row.hours*hour;
    const elapsed = endAt === null ? 0 : Math.max(0,Math.min(row.hours,Math.floor(((row.paused_at ?? at)-row.started_at)/hour)));
    const earnings = parseUnits(row.yield_per_hour,18);
    return {
      id:row.id,name:row.name,cost:formatUnits(row.cost,18),hourly:row.yield_per_hour,hours:row.hours,
      activatedAt:row.activated_at,startAt:row.started_at,endAt,pausedAt:row.paused_at,internal:row.started_at !== null && row.provision_reference === null,
      status:endAt === null ? 'pending' : elapsed >= row.hours ? 'done' : row.paused_at ? 'inactive' : 'active',
      earned:formatUnits(earnings*BigInt(elapsed),18),
      claimable:formatUnits(earnings*BigInt(elapsed-row.paid_hours),18),
      paidHours:row.paid_hours,elapsed
    };
  }
  function request(owner,plan,available,deploy=false) {
    return tx(() => {
      const old = byName.get(owner,plan.name);
      if (old) return deploy ? start(old,null,available) : show(old);
      if (!deploy && available(owner,'USDT') < plan.cost) throw new Error('Недостаточно средств для запуска ноды.');
      const id = randomUUID();
      db.prepare('INSERT INTO paid_nodes (id,owner,name,cost,yield_per_hour,hours,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(id,owner,plan.name,String(plan.cost),plan.yieldPerHour,plan.hours,now());
      const row = byId.get(id);
      return deploy ? start(row,null,available) : show(row);
    });
  }
  function start(row,reference,available) {
    if (row.started_at !== null) return show(row);
    if (available(row.owner,'USDT') < BigInt(row.cost)) {
      const error = new Error('На балансе пользователя недостаточно средств.');
      error.code = 'NODE_INSUFFICIENT_BALANCE';
      throw error;
    }
    const activatedAt = now();
    db.prepare('UPDATE paid_nodes SET started_at=?,activated_at=?,provision_reference=? WHERE id=?')
      .run(activatedAt,activatedAt,reference,row.id);
    return show(byId.get(row.id));
  }

  function activate(owner,id,available) {
    return tx(() => {
      const row = byId.get(id);
      if (!row || row.owner !== owner) throw new Error('Заявка не найдена.');
      return start(row,null,available);
    });
  }

  function confirm(id,reference,available) {
    return tx(() => {
      const row = byId.get(id);
      if (!row) throw new Error('Заявка не найдена.');
      if (row.started_at !== null) return show(row);
      if (typeof reference !== 'string' || reference.trim().length < 4 || reference.length > 128) throw new Error('Укажите идентификатор развёрнутого ресурса.');
      return start(row,reference.trim(),available);
    });
  }
  function claim(owner,id) {
    return tx(() => {
      const row = byId.get(id);
      if (row?.owner !== owner || row.started_at === null) throw new Error('Активированная нода не найдена.');
      const summary = show(row);
      if (summary.elapsed > row.paid_hours) {
        db.prepare('UPDATE paid_nodes SET paid_hours=? WHERE id=?').run(summary.elapsed,id);
      }
      return show(byId.get(id));
    });
  }
  function setPaused(owner,id,pause) {
    return tx(() => {
      const row = byId.get(id);
      if (!row || row.owner !== owner || row.started_at === null) throw new Error('Нода не найдена.');
      const at = now();
      const status = show(row,at).status;
      if (status === 'done') throw new Error('Нода завершена.');
      if (pause && status === 'active') db.prepare('UPDATE paid_nodes SET paused_at=? WHERE id=?').run(at,id);
      if (!pause && status === 'inactive') {
        db.prepare('UPDATE paid_nodes SET started_at=started_at+?,paused_at=NULL WHERE id=?').run(at-row.paused_at,id);
      }
      return show(byId.get(id),at);
    });
  }
  return {
    setPaused,request,activate,confirm,claim,
    list:owner=>ownRows.all(owner).map(row=>show(row)),
    pending:()=>db.prepare('SELECT * FROM paid_nodes WHERE started_at IS NULL ORDER BY created_at').all().map(row=>show(row)),
    balance:owner=>ownRows.all(owner).reduce((sum,row)=>row.started_at === null ? sum :
      sum - BigInt(row.cost) + parseUnits(row.yield_per_hour,18)*BigInt(row.paid_hours),0n)
  };
}
