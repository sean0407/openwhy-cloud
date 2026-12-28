// 全站共用的那一個 Durable Object：今天全站的費用與在途的預扣。
import { CALL_MS, SPEND_GLOBAL_DAY_MICROS } from '../contract.ts';
import { DB_WAIT_MS, dayOf, dueDay, no, ok, RETRY_MS, SWITCH_WAIT_MS, transact, upTo, within, type Bill, type Common, type SiteObject } from './common.ts';

type Reserved = { at: number; micros: number; day: string };
type Today = { day: string; micros: number };

/** aiOn：問資料庫 AI 有沒有開著；沒給就沒有這個開關 */
export function makeSite({ store, sql, now, globalMicros = SPEND_GLOBAL_DAY_MICROS, aiOn }: Common & { globalMicros?: number; aiOn?: () => Promise<boolean> }): SiteObject {
  /** null＝儲存是空的，還沒從資料庫算過 */
  let today: Today | null = null;
  const reserved = new Map<string, Reserved>();
  /** 今天算過的題和算了多少，補送重複時用來擋 */
  const done = new Map<string, number>();
  /** 上次讀到的停止開關；null＝從來沒讀到過，不放行 */
  let on: boolean | null = null;
  /** 第幾次讀，和現在這個值是哪一次的：較早開始的晚回來，不能蓋掉較新的 */
  let reads = 0, latest = 0;
  let booting: Promise<void> | undefined, loading: Promise<void> | undefined, learning: Promise<void> | undefined;

  const boot = () => booting ??= (async () => {
    const [saved, r, d, ai] = await Promise.all([store.get<Today>('today'), store.list<Reserved>({ prefix: 'r:' }), store.list<number>({ prefix: 'd:' }), store.get<boolean>('ai')]);
    for (const [k, v] of r) reserved.set(k.slice(2), v);
    for (const [k, v] of d) done.set(k.slice(2), v);
    today = saved ?? null;
    on = aiOn ? ai ?? null : true;
  })().catch((e: unknown) => { booting = undefined; throw e; });

  /** 只有儲存是空的才會查資料庫；失敗了由鬧鐘或下一次請求再試 */
  const load = () => loading ??= (async () => {
    await store.setAlarm(now() + RETRY_MS);
    const read = await within(DB_WAIT_MS, transact(sql, '', async (tx) => {
      const day = dayOf(now()), [row] = await tx`select ow.spend_total(${day}::text::date) as micros`;
      return { day, micros: Number(row!.micros) };
    }));
    today = read;
    await Promise.all([store.put('today', read), store.deleteAlarm()]);
  })().catch(() => {}).finally(() => { loading = undefined; });

  /** 每次都重新讀，不搭別人的：較早開始的可能讀到停止之前的 */
  async function look(ask: () => Promise<boolean>) {
    const n = ++reads, value = await within(DB_WAIT_MS, ask());
    if (n < latest) return;
    latest = n;
    on = value;
    await store.put('ai', value);
  }
  /** 從來沒讀到過才用，同時來的共用一次；失敗了由鬧鐘或下一次請求再試 */
  const learn = () => learning ??= (async () => {
    await store.setAlarm(now() + RETRY_MS);
    if (aiOn) await look(aiOn);
  })().catch(() => {}).finally(() => { learning = undefined; });

  /** 換日就歸零；在途的預扣留著。只看自己的時鐘，而且只往前走 */
  function roll(t: Today, writes: Promise<unknown>[]) {
    const day = dayOf(now());
    if (day <= t.day) return;
    t.day = day;
    t.micros = 0;
    for (const key of done.keys()) writes.push(store.delete(`d:${key}`));
    done.clear();
    writes.push(store.put('today', t));
  }
  /** 記一題的費用。算過的只補多出來的：這裡可能已經照預扣記過。昨天以前的不占今天；時鐘稍快的算今天 */
  function count(t: Today, { key, micros, day }: Bill, writes: Promise<unknown>[]) {
    const more = micros - (done.get(key) ?? 0);
    if (day < t.day || more <= 0) return;
    done.set(key, micros);
    t.micros += more;
    writes.push(store.put(`d:${key}`, micros), store.put('today', t));
  }

  // reserve 和 settle 從檢查到寫入之間都沒有 await：別的請求插不進來，儲存也是一次寫完
  return {
    async reserve(key, micros) {
      await boot();
      if (!today) void load();
      if (on === null) {
        const first = learn();
        if (today) await upTo(Date.now() + SWITCH_WAIT_MS, first); // 今天的費用還沒算好就不必等，反正不放行
      }
      if (on === false) return no('ai_stopped');
      if (!today || on === null) return no('unavailable');
      const writes: Promise<unknown>[] = [], at = now();
      roll(today, writes);
      let held = 0;
      for (const [k, r] of reserved) {
        if (at < r.at + CALL_MS) held += r.micros;
        else {
          // 一直沒結算：照預扣記，不等帳號端
          reserved.delete(k);
          writes.push(store.delete(`r:${k}`));
          count(today, { key: k, micros: r.micros, day: dueDay(r.at, r.day) }, writes);
        }
      }
      const passed = today.micros + held + micros <= globalMicros;
      if (passed && !done.has(key)) {
        const r = { at, micros, day: today.day };
        reserved.set(key, r);
        writes.push(store.put(`r:${key}`, r));
      }
      await Promise.all(writes);
      return passed ? ok(null) : no('spend_limit');
    },

    async settle(bills: Bill[]) {
      await boot();
      if (!today) { void load(); return no('unavailable'); }
      const writes: Promise<unknown>[] = [];
      roll(today, writes);
      for (const bill of bills) {
        if (reserved.delete(bill.key)) writes.push(store.delete(`r:${bill.key}`));
        count(today, bill, writes);
      }
      await Promise.all(writes);
      return ok(null);
    },

    async flush() {
      await boot();
      await Promise.all([today ? null : load(), on === null ? learn() : null]);
    },

    async reload() {
      try {
        await boot();
        if (aiOn) await look(aiOn);
        return ok(null);
      } catch { return no('unavailable'); }
    },
  };
}
