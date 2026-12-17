import {createHmac,randomInt} from 'node:crypto';
import {WithdrawalError} from './withdrawals.mjs';

export function makeCardOtp(db,withdrawals) {
  db.exec(`CREATE TABLE IF NOT EXISTS withdrawal_card_codes (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL
  )`);
  const put = db.prepare('INSERT OR REPLACE INTO withdrawal_card_codes VALUES (?,?,?,0)');
  const clearExpired = db.prepare('DELETE FROM withdrawal_card_codes WHERE expires<=?');
  const get = db.prepare('SELECT digest,expires,attempts FROM withdrawal_card_codes WHERE id=?');
  const fail = db.prepare('UPDATE withdrawal_card_codes SET attempts=attempts+1 WHERE id=?');
  const remove = db.prepare('DELETE FROM withdrawal_card_codes WHERE id=?');
  const eligible = db.prepare("SELECT 1 FROM withdrawals WHERE id=? AND method='card' AND status='processing'");
  function digest(id,code) {
    const key = process.env.WITHDRAWAL_CARD_KEY?.trim() ?? '';
    if (!/^[0-9a-f]{64}$/i.test(key)) throw new WithdrawalError('Просмотр карты недоступен.',503);
    return createHmac('sha256',Buffer.from(key,'hex')).update('withdrawal-otp:'+id+':'+code).digest('hex');
  }
  return {
    issue(id) {
      if (!eligible.get(id)) throw new WithdrawalError('Заявка на карту уже закрыта или не найдена.',404);
      const now = Date.now();
      const code = String(randomInt(100000000)).padStart(8,'0');
      clearExpired.run(now);
      put.run(id,digest(id,code),now+120000);
      return code;
    },
    redeem(id,code) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = get.get(id);
        let recipient;
        if (row && row.expires>Date.now() && row.attempts<5) {
          if (row.digest===digest(id,code) && eligible.get(id)) {
            recipient = withdrawals.revealCard(id);
            remove.run(id);
          } else {
            fail.run(id);
          }
        }
        db.exec('COMMIT');
        return recipient;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}
