import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,createWriteStream} from 'node:fs';
import {access,rename,rm} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {backup,DatabaseSync} from 'node:sqlite';

process.umask(0o077);
const [command,input,expectedHash] = process.argv.slice(2);
const database = process.env.PAYMENTS_DB;
if (!database || !isAbsolute(database)) throw new Error('Укажите абсолютный путь PAYMENTS_DB.');
const target = resolve(database);

function verify(path) {
  const db = new DatabaseSync(path,{readOnly:true});
  try {
    if (db.prepare('PRAGMA integrity_check').all().some(row=>row.integrity_check!=='ok')) throw new Error('Ошибка целостности SQLite.');
    for (const table of ['settings','invoices','email_accounts','paid_nodes','withdrawals','telegram_events','support_messages']) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        throw new Error('В копии нет таблицы: '+table);
      }
    }
  } finally { db.close(); }
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function snapshot(from,to) {
  const db = new DatabaseSync(from,{readOnly:true});
  try { await backup(db,to); } finally { db.close(); }
  verify(to);
}

async function exists(path) {
  try { await access(path); return true; }
  catch (error) { if (error.code==='ENOENT') return false; throw error; }
}

async function restore(source) {
  if (resolve(source)===target) throw new Error('Источник должен отличаться от PAYMENTS_DB.');
  verify(source);
  if (!/^[a-f0-9]{64}$/i.test(expectedHash ?? '') || await sha256(source)!==expectedHash.toLowerCase()) {
    throw new Error('SHA-256 резервной копии не совпадает либо не указан.');
  }
  const staged = target+'.restore-'+randomUUID();
  try {
    await snapshot(source,staged);
    if (await exists(target)) {
      const safetyCopy = target+'.before-restore-'+randomUUID();
      await snapshot(target,safetyCopy);
      const db = new DatabaseSync(target);
      try {
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint.busy) throw new Error('База занята.');
      } finally { db.close(); }
      console.log('Предыдущая база сохранена: '+safetyCopy);
    }
    for (const suffix of ['-wal','-shm']) {
      if (await exists(target+suffix)) throw new Error('Обнаружен открытый WAL/SHM. Остановите все процессы, работающие с базой.');
    }
    await rename(staged,target);
    verify(target);
    console.log('База восстановлена: '+target);
  } finally { await rm(staged,{force:true}); }
}

if (command==='backup' && input) {
  const destination = resolve(input);
  if (await exists(destination)) throw new Error('Файл назначения уже существует.');
  const temporary = destination+'.tmp-'+randomUUID();
  try {
    await snapshot(target,temporary);
    await rename(temporary,destination);
    console.log(await sha256(destination));
  } finally { await rm(temporary,{force:true}); }
} else if (command==='verify' && input) {
  verify(resolve(input));
  console.log(await sha256(resolve(input)));
} else if ((command==='restore' || command==='restore-url') && input) {
  if (process.env.NOVEX_DB_MAINTENANCE!=='true') throw new Error('Включите NOVEX_DB_MAINTENANCE=true и дождитесь запуска сервиса в режиме обслуживания.');
  if (command==='restore') await restore(resolve(input));
  else {
    const url = new URL(input);
    if (url.protocol!=='https:') throw new Error('Для загрузки копии нужен HTTPS.');
    const temporary = target+'.download-'+randomUUID();
    try {
      const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(300000)});
      if (!response.ok || !response.body) throw new Error('Не удалось скачать копию, HTTP '+response.status);
      await pipeline(Readable.fromWeb(response.body),createWriteStream(temporary,{flags:'wx',mode:0o600}));
      await restore(temporary);
    } finally { await rm(temporary,{force:true}); }
  }
} else {
  throw new Error('Команды: backup <файл>, verify <файл>, restore <файл> <sha256>, restore-url <HTTPS URL> <sha256>.');
}
