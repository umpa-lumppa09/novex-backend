import {createHash, randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';

const derive = promisify(scrypt);
const digest = token => createHash('sha256').update(token).digest('hex');
export const authCookie = '__Host-novex-login';
export const sessionSeconds = 60 * 60 * 24 * 30;
const fakeSalt = randomBytes(16).toString('hex');
const fakeHash = Buffer.alloc(64);
const passwordHash = (password, salt) => derive(password, salt, 64, {N:32768,r:8,p:3,maxmem:64*1024*1024});

export function makeEmailAccounts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS email_accounts (
    owner TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS vk_accounts (
    owner TEXT PRIMARY KEY, vk_id TEXT NOT NULL UNIQUE, nickname TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS email_sessions (
    token_hash TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS email_attempts (
    attempt_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL
  );`);
  const findEmail = db.prepare('SELECT * FROM email_accounts WHERE email=?');
  const findOwner = db.prepare('SELECT email FROM email_accounts WHERE owner=?');
  const findVkOwner = db.prepare('SELECT nickname FROM vk_accounts WHERE owner=?');
  const findVkId = db.prepare('SELECT owner FROM vk_accounts WHERE vk_id=?');
  const findSession = db.prepare('SELECT owner FROM email_sessions WHERE token_hash=? AND expires_at>?');
  const forgetSession = db.prepare('DELETE FROM email_sessions WHERE token_hash=?');
  const updateAttempts = db.prepare(`INSERT INTO email_attempts VALUES (?,?,1)
    ON CONFLICT(attempt_key) DO UPDATE SET attempts=attempts+1 RETURNING attempts`);
  let activeChecks = 0;

  function ownerFor(session, guestOwner) {
    const authenticated = session && findSession.get(digest(session),Date.now())?.owner;
    return authenticated || (guestOwner && !findOwner.get(guestOwner) && !findVkOwner.get(guestOwner) ? guestOwner : null);
  }

  async function signIn(input, {register,guestOwner,session,client}) {
    const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
    const password = input?.password;
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof password !== 'string' || Buffer.byteLength(password) > 256 || password.length < (register ? 8 : 1)) {
      return {status:400,error:register ? 'Укажите корректную почту и пароль от 8 символов.' : 'Проверьте почту и пароль.'};
    }
    if (register && input.consent !== true) return {status:400,error:'Подтвердите согласие с условиями.'};

    const now = Date.now();
    db.prepare('DELETE FROM email_attempts WHERE expires_at<=?').run(now);
    const emailAttempts = updateAttempts.get('email:' + digest(email),now+900000).attempts;
    const clientAttempts = updateAttempts.get('client:' + digest(client),now+900000).attempts;
    if (emailAttempts > 10 || clientAttempts > 40 || activeChecks >= 4) {
      return {status:429,error:'Слишком много попыток. Повторите позже.'};
    }

    const account = findEmail.get(email);
    const salt = register ? randomBytes(16).toString('hex') : account?.salt ?? fakeSalt;
    let hash;
    activeChecks++;
    try { hash = await passwordHash(password,salt); }
    finally { activeChecks--; }

    const owner = register ? ownerFor(null,guestOwner) || randomBytes(32).toString('hex') : account?.owner;
    if (!register && (!timingSafeEqual(hash,account ? Buffer.from(account.password_hash,'hex') : fakeHash) || !owner)) {
      return {status:401,error:'Неверная почта или пароль.'};
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      if (register) {
        const result = db.prepare('INSERT OR IGNORE INTO email_accounts VALUES (?,?,?,?)').run(owner,email,salt,hash.toString('hex'));
        if (!result.changes) {
          db.exec('ROLLBACK');
          return {status:409,error:'Аккаунт уже существует. Войдите с почтой и паролем.'};
        }
      }
      if (session) forgetSession.run(digest(session));
      db.prepare('DELETE FROM email_sessions WHERE expires_at<=?').run(now);
      const token = randomBytes(32).toString('hex');
      db.prepare('INSERT INTO email_sessions VALUES (?,?,?)').run(digest(token),owner,now+sessionSeconds*1000);
      db.exec('COMMIT');
      return {status:200,token};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function signInVk({id,nickname},guestOwner,session) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const known = findVkId.get(id);
      const owner = known?.owner ?? (ownerFor(null,guestOwner) || randomBytes(32).toString('hex'));
      if (!known) db.prepare('INSERT INTO vk_accounts VALUES (?,?,?)').run(owner,id,nickname);
      if (session) forgetSession.run(digest(session));
      const token = randomBytes(32).toString('hex');
      db.prepare('INSERT INTO email_sessions VALUES (?,?,?)').run(digest(token),owner,Date.now()+sessionSeconds*1000);
      db.exec('COMMIT');
      return {owner,token};
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function defaultNickname(owner) {
    const email = findOwner.get(owner)?.email;
    return email?.split('@',1)[0].slice(0,24) || findVkOwner.get(owner)?.nickname || 'Пользователь NOVEX';
  }

  return {ownerFor,signIn,signInVk,defaultNickname,logout:session=>session && forgetSession.run(digest(session))};
}
