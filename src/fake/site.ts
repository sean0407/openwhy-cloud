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

/** done：今天算過的題，補送重複時用來擋 */
type State = DaySpend & { reserved: Map<string, Reserved>; done: Set<string> };

/**
 * account 是帳號端：
 * counted＝手上還沒送到、但費用已經寫進資料庫的題（從資料庫重算時已經包含）；ready＝可以補送了。
 */
export function makeSite(db: Db, now: Now, limit: number, account: { counted(): string[]; ready(): void }) {
  /** 重啟後還在的儲存；memory 是它讀進來的樣子，每次改完都要存回去 */
  let storage: State | null = null, memory: State | null = null;
  let down = false, loading: Promise<void> | undefined;

  const save = () => { storage = structuredClone(memory); };

  /** 儲存是空的才會用到；失敗了等下一次再試 */
  function load(): Promise<void> {
    return loading ??= (async () => {
      await db.flush(); // 已經算過、還沒寫進資料庫的費用要先寫，加總才不會漏
      await db.query(() => {
        const day = dayOf(now());
        memory = { day, micros: db.siteSpent(day), reserved: new Map(), done: new Set(account.counted()) };
        save();
      });
      account.ready();
    })().catch(() => {}).finally(() => { loading = undefined; });
  }

  function reach(): State {
    if (down || !memory) throw new ApiError('unavailable');
    const today = dayOf(now());
    if (memory.day !== today) Object.assign(memory, { day: today, micros: 0, done: new Set() });
    return memory;
  }

  return {
    held: () => storage,
    load: async () => { if (!memory) await load(); },
    async reserve(key: string, micros: number) {
      // 資料庫正常時馬上就算好；沒好就不等，直接回 503
      if (!down && !memory) await Promise.race([load(), new Promise((ok) => { setTimeout(ok, 0); })]);
      const s = reach();
      for (const [k, r] of s.reserved) if (now() >= r.at + CALL_MS) s.reserved.delete(k);
      if (s.micros + reservedIn(s.reserved.values(), now()) + micros > limit) throw new ApiError('spend_limit');
      s.reserved.set(key, { at: now(), micros });
      save();
    },
    /** day：這筆費用是哪一天的；隔天才補送到的不算進今天 */
    settle(key: string, micros: number, day: string) {
      const s = reach();
      s.reserved.delete(key);
      if (day === s.day && !s.done.has(key)) {
        s.done.add(key);
        s.micros += micros;
      }
      save();
    },
    setDown(v: boolean) {
      down = v;
      if (!down) account.ready();
    },
    async restart() { memory = structuredClone(storage); },
    async reset() {
      storage = memory = null;
      void load();
    },
  };
}
