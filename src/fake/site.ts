// 全站共用的那一個 Durable Object：今天全站的費用與在途的預扣。
import { ApiError, CALL_MS } from '../contract.ts';
import type { Now } from '../../test/contract/harness.ts';
import { dayOf, type DaySpend, type Db, type Reserved } from './db.ts';

export const todayOf = (s: DaySpend, now: number) => (s.day === dayOf(now) ? s.micros : 0);
export function addTo(s: DaySpend, now: number, micros: number) {
  s.micros = todayOf(s, now) + micros;
  s.day = dayOf(now);
}
/** 還沒被 10 分鐘釋放的預扣合計 */
export function reservedIn(all: Iterable<Reserved>, now: number): number {
  let sum = 0;
  for (const r of all) if (now < r.at + CALL_MS) sum += r.micros;
  return sum;
}

export function makeSite(db: Db, now: Now, limit: number) {
  const spend: DaySpend = { day: '', micros: 0 }, reserved = new Map<string, Reserved>();
  /** 連不上時沒送到的 settle，恢復後補上 */
  const owed: { key: string; micros: number }[] = [];
  let down = false, loaded = true;

  async function load() {
    await db.flush(); // 還沒寫進資料庫的費用要先寫，重算才不會漏
    await db.query(() => {
      if (loaded) return;
      spend.day = dayOf(now());
      spend.micros = db.siteSpent(spend.day);
      loaded = true;
    });
  }

  function apply(key: string, micros: number) {
    reserved.delete(key);
    if (loaded) addTo(spend, now(), micros); // 沒載入時不加：之後從資料庫重算就包含它
  }

  return {
    held: { spend, reserved, owed },
    async reserve(key: string, micros: number) {
      if (down) throw new ApiError('unavailable');
      if (!loaded) await load();
      for (const [k, r] of reserved) if (now() >= r.at + CALL_MS) reserved.delete(k);
      if (!(todayOf(spend, now()) + reservedIn(reserved.values(), now()) + micros <= limit)) throw new ApiError('spend_limit');
      reserved.set(key, { at: now(), micros });
    },
    settle(key: string, micros: number) {
      if (down) owed.push({ key, micros }); else apply(key, micros);
    },
    setDown(v: boolean) {
      down = v;
      if (!down) for (const o of owed.splice(0)) apply(o.key, o.micros);
    },
    async restart() {
      loaded = false;
      reserved.clear();
      owed.length = 0;
      await load().catch(() => {}); // 資料庫也壞了就等下一題再試，載入前不放行
    },
  };
}
