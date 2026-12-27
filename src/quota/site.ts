// 全站共用的那一個 Durable Object：今天全站的費用與在途的預扣。
import { CALL_MS, SPEND_GLOBAL_DAY_MICROS } from '../contract.ts';
import { DB_WAIT_MS, dayOf, no, ok, RETRY_MS, transact, within, type Bill, type Common, type SiteObject } from './common.ts';

type Reserved = { at: number; micros: number };
type Today = { day: string; micros: number };

export function makeSite({ store, sql, now, globalMicros = SPEND_GLOBAL_DAY_MICROS }: Common & { globalMicros?: number }): SiteObject {
  /** null＝儲存是空的，還沒從資料庫算過 */
  let today: Today | null = null;
  const reserved = new Map<string, Reserved>();
  /** 今天算過的題，補送重複時用來擋 */
  const done = new Set<string>();
  let booting: Promise<void> | undefined, loading: Promise<void> | undefined;

  const boot = () => booting ??= (async () => {
    const [saved, r, d] = await Promise.all([store.get<Today>('today'), store.list<Reserved>({ prefix: 'r:' }), store.list<string>({ prefix: 'd:' })]);
    for (const [k, v] of r) reserved.set(k.slice(2), v);
    for (const k of d.keys()) done.add(k.slice(2));
    today = saved ?? null;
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

  /** 換日就歸零；在途的預扣留著。日期只往前走：帳號物件的時鐘可能快一點點 */
  function roll(t: Today, day: string, writes: Promise<unknown>[]) {
    if (day <= t.day) return;
    t.day = day;
    t.micros = 0;
    for (const key of done) writes.push(store.delete(`d:${key}`));
    done.clear();
    writes.push(store.put('today', t));
  }

  // 下面兩個方法從檢查到寫入之間都沒有 await：別的請求插不進來，儲存也是一次寫完
  return {
    async reserve(key, micros) {
      await boot();
      if (!today) { void load(); return no('unavailable'); }
      const writes: Promise<unknown>[] = [], at = now();
      roll(today, dayOf(at), writes);
      let held = 0;
      for (const [k, r] of reserved) {
        if (at < r.at + CALL_MS) held += r.micros;
        else { reserved.delete(k); writes.push(store.delete(`r:${k}`)); }
      }
      const passed = today.micros + held + micros <= globalMicros;
      if (passed && !done.has(key)) {
        reserved.set(key, { at, micros });
        writes.push(store.put(`r:${key}`, { at, micros }));
      }
      await Promise.all(writes);
      return passed ? ok(null) : no('spend_limit');
    },

    async settle(bills: Bill[]) {
      await boot();
      if (!today) { void load(); return no('unavailable'); }
      const writes: Promise<unknown>[] = [];
      roll(today, dayOf(now()), writes);
      for (const { key, micros, day } of bills) {
        roll(today, day, writes);
        if (reserved.delete(key)) writes.push(store.delete(`r:${key}`));
        // 隔天才補到的屬於原本那天，不占今天的額度
        if (!micros || day !== today.day || done.has(key)) continue;
        done.add(key);
        today.micros += micros;
        writes.push(store.put(`d:${key}`, day), store.put('today', today));
      }
      await Promise.all(writes);
      return ok(null);
    },

    async flush() {
      await boot();
      if (!today) await load();
    },
  };
}
