// Worker 端：把約定的 Quota 轉成對帳號物件的遠端呼叫。
import { ApiError, type Quota } from '../contract.ts';
import { within, type AccountObject, type Reply } from './common.ts';

export { makeAccount } from './account.ts';
export { makeSite } from './site.ts';
export type { AccountObject, SiteObject, Store } from './common.ts';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** 資料庫的 uuid 一律小寫；App 可能送大寫，不統一會變成兩場 */
function uuid(id: string): string {
  const low = id.toLowerCase();
  if (!UUID.test(low)) throw new ApiError('not_found');
  return low;
}

/** 物件重開時，重送也不會重複算的呼叫要再試，不然費用會漏。每次都重新拿代理：斷過的不能再用 */
const AGAIN_MS = [50, 300, 1500];
/** 扣場與結算漏了就救不回來，而且沒有人在等：多試幾次。平台在回答結束後最多再等 30 秒，所以等待合計約 22 秒就停 */
const LAST_MS = [...AGAIN_MS, 5000, 15_000];
/** 物件到 by 就會回答，這裡多等一下才放棄 */
const GRACE_MS = 500;

/** by：這個請求最晚什麼時候要回答。扣場與結算不受它限制：那時回答已經開始了 */
export function makeQuota(at: (accountId: string) => AccountObject, by?: number): Quota {
  async function call<T>(account: string, work: (o: AccountObject) => Promise<T>, waits: number[] = [], until = Infinity): Promise<T> {
    if (Date.now() >= until) throw new ApiError('unavailable'); // 過了時限就不再開始
    for (let i = 0; ; i++) {
      try { const asked = work(at(account)); return await (until === Infinity ? asked : within(until + GRACE_MS - Date.now(), asked)); } catch {
        // 原始錯誤可能帶內部訊息，不往外傳
        if (i >= waits.length || Date.now() + waits[i]! >= until) throw new ApiError('unavailable');
        await new Promise((next) => { setTimeout(next, waits[i]); });
      }
    }
  }
  function unwrap<T>(r: Reply<T>): T {
    if (!r.ok) throw new ApiError(r.code, undefined, r.retryAfter);
    return r.value;
  }
  return {
    async open(a, id, kind) { const i = uuid(id); return unwrap(await call(a.id, (o) => o.open(i, kind, by), [], by)); },
    async grant(a, id) { const i = uuid(id); return unwrap(await call(a.id, (o) => o.grant(i), AGAIN_MS, by)); },
    async allow(g, id, reserve) { const i = uuid(g.interview); unwrap(await call(g.account, (o) => o.allow(i, g.kind, id, reserve, by), [], by)); },
    async firstText(g) { const i = uuid(g.interview); await call(g.account, (o) => o.firstText(i), LAST_MS); },
    async settle(g, id, usage, texted) { const i = uuid(g.interview); await call(g.account, (o) => o.settle(i, id, usage, texted), LAST_MS); },
    async end(a, id) { const i = uuid(id); return unwrap(await call(a.id, (o) => o.end(i, by), AGAIN_MS, by)); },
  };
}
