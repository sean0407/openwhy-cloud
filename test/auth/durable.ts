// 在 Node 裡代替 Cloudflare 的 Durable Object。刻意比真的嚴格：
// - 跨物件的呼叫，參數與結果都經過 structuredClone；丟出的錯誤只剩 message（ApiError 的 code 傳不過去）。
// - evict() 之後記憶體全沒了，只剩 storage；每個 storage 動作都在同一輪做完，和真的「讀寫 storage 時不插隊」相近。
// - 鬧鐘照測試的時鐘，由 runAlarms() 觸發。
// 支援：stub.fetch()、stub.<方法>()、idFromName、idFromString、newUniqueId、get、getByName；
// ctx.id、ctx.waitUntil、ctx.blockConcurrencyWhile、ctx.storage 的 get/put/delete/list/deleteAll/transaction/鬧鐘。
// put、delete 一次最多 128 個鍵，和真的一樣。
// 沒有 storage.sql、storage.kv；要用的話先在這裡補上。
// - 代理（stub）只要有一次呼叫失敗就壞了，之後都失敗，要重拿。
// - 綁定 SHARED 的物件和扣場模組共用儲存與鬧鐘：這裡模擬外層物件和扣場那一半（儲存鍵 q:、自己的鬧鐘），
//   登入這一半碰到別人的東西就記進 trespasses。
import { createHash, randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { inspect } from 'node:util';

// 讓 `import { DurableObject } from 'cloudflare:workers'` 在 Node 裡也能用
const STUB = `data:text/javascript,${encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')}`;
registerHooks({ resolve: (name, context, next) => (name === 'cloudflare:workers' ? { url: STUB, format: 'module', shortCircuit: true } : next(name, context)) });

type Class = new (ctx: any, env: any) => any;
type Live = { object: any; ready: Promise<unknown> };
type Room = { binding: string; id: string; name: string | undefined; data: Map<string, unknown>; alarm: number | null; due: number | null; live: Live | undefined };
/** 和扣場模組共用的綁定；一個帳號編號一個，用 idFromName(帳號編號) */
export const SHARED = 'ACCOUNTS';
/** 物件剛好在時限前做完時，回程多花的時間 */
const LATE_MS = 100;
type Id = { toString(): string; name: string | undefined };

const idOf = (binding: string, name: string) => createHash('sha256').update(`${binding}:${name}`).digest('hex');
const tick = () => new Promise<void>((ok) => { setImmediate(ok); });

export function durable(objects: Record<string, Class>, env: Record<string, unknown>, now: () => number) {
  const rooms = new Map<string, Room>(), background = new Set<Promise<unknown>>();
  const trespasses: string[] = [];
  const rings: { binding: string; at: number }[] = [];
  /** 每個綁定被呼叫、被寫入（含設鬧鐘）幾次 */
  const traffic = { calls: {} as Record<string, number>, writes: {} as Record<string, number> };
  const add = (to: Record<string, number>, binding: string) => { to[binding] = (to[binding] ?? 0) + 1; };
  let slow = 0, crash = false, hang = false, late = false, delivered = 0, largest = 0;
  /** 呼叫在路上的時間；平常只隔一輪，jitter 之後去程和回程各有一半機會隨機慢一點（差得夠大，先後才會真的對調） */
  const travel = async () => { await tick(); if (slow && Math.random() < 0.5) await new Promise((ok) => { setTimeout(ok, Math.random() * slow); }); };

  /** 扣場那一半要在 room.due 做事：鬧鐘只提早、不延後 */
  function arm(room: Room) { if (room.due !== null && (room.alarm === null || room.alarm > room.due)) room.alarm = room.due; }

  function storage(room: Room) {
    const shared = room.binding === SHARED;
    const mine = (k: string) => { if (shared && !k.startsWith('a:')) trespasses.push(`寫或刪了不是 a: 開頭的鍵 ${k}`); };
    const api = {
      async get(k: string | string[]) {
        if (Array.isArray(k)) return new Map(k.filter((x) => room.data.has(x)).map((x) => [x, structuredClone(room.data.get(x))]));
        return structuredClone(room.data.get(k));
      },
      async put(k: string | Record<string, unknown>, v?: unknown) {
        add(traffic.writes, room.binding);
        if (typeof k !== 'string' && Object.keys(k).length > 128) throw new RangeError('一次最多 128 個鍵');
        for (const [key, value] of typeof k === 'string' ? [[k, v] as const] : Object.entries(k)) { mine(key); room.data.set(key, structuredClone(value)); }
      },
      async delete(k: string | string[]) {
        add(traffic.writes, room.binding);
        if (Array.isArray(k) && k.length > 128) throw new RangeError('一次最多 128 個鍵');
        for (const key of [k].flat()) mine(key);
        if (!Array.isArray(k)) return room.data.delete(k);
        return k.filter((x) => room.data.delete(x)).length;
      },
      async list(o: { prefix?: string; limit?: number; start?: string; startAfter?: string; end?: string; reverse?: boolean } = {}) {
        const keys = [...room.data.keys()].filter((k) => k.startsWith(o.prefix ?? '') && (o.start === undefined || k >= o.start)
          && (o.startAfter === undefined || k > o.startAfter) && (o.end === undefined || k < o.end)).sort();
        if (o.reverse) keys.reverse();
        if (o.limit !== undefined) keys.length = Math.min(keys.length, o.limit);
        largest = Math.max(largest, keys.length);
        return new Map(keys.map((k) => [k, structuredClone(room.data.get(k))]));
      },
      async deleteAll() { if (shared) trespasses.push('用了 deleteAll()'); room.data.clear(); },
      async setAlarm(at: number | Date) {
        add(traffic.writes, room.binding);
        if (shared && room.alarm !== null && Number(at) > room.alarm) trespasses.push('把鬧鐘延後');
        room.alarm = Number(at);
      },
      async getAlarm() { return room.alarm; },
      async deleteAlarm() { if (shared && room.alarm !== null) trespasses.push('刪掉鬧鐘'); room.alarm = null; },
      async sync() {},
      async transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
        const before = structuredClone(room.data);
        try { return await work(api); } catch (e) { room.data = before; throw e; }
      },
    };
    return api;
  }

  function wake(room: Room): Live {
    if (room.live) return room.live;
    const live: Live = { object: undefined, ready: Promise.resolve() };
    room.live = live;
    if (room.binding === SHARED && !room.data.has('q:state')) room.data.set('q:state', 'active'); // 扣場那一半的資料
    const ctx = {
      id: { toString: () => room.id, name: room.name },
      storage: storage(room),
      waitUntil(p: Promise<unknown>) {
        const job: Promise<unknown> = Promise.resolve(p).catch(() => {}).finally(() => background.delete(job));
        background.add(job);
      },
      blockConcurrencyWhile<T>(work: () => Promise<T>) {
        const p = work();
        live.ready = Promise.all([live.ready, p]);
        live.ready.catch(() => {});
        return p;
      },
    };
    live.object = new objects[room.binding]!(ctx, env);
    return live;
  }

  const plain = (v: unknown) => (v instanceof Response || v instanceof Request ? v : structuredClone(v));
  async function call(room: Room, method: string, args: unknown[]) {
    add(traffic.calls, room.binding);
    const sent = args.map(plain), start = Date.now();
    await travel();
    if (hang) await new Promise(() => {}); // 對方一直不回
    try {
      if (crash) { crash = false; throw new Error('Durable Object reset because its code was updated.'); }
      const { object, ready } = wake(room);
      await ready;
      if (typeof object[method] !== 'function') throw new Error(`${room.binding} 沒有方法 ${method}`);
      const got = plain(await object[method](...sent));
      if (slow) await travel();
      // 參數裡的時限（真的時間）；物件在時限前做完，結果過了時限才送到
      const by = late ? args.find((a): a is number => typeof a === 'number' && a > start && a < start + 60_000) : undefined;
      if (by !== undefined) { await new Promise((ok) => { setTimeout(ok, by + LATE_MS - Date.now()); }); delivered++; }
      return got;
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
  }

  for (const binding of Object.keys(objects)) {
    const id = (hex: string, name?: string): Id => ({ toString: () => hex, name });
    const get = (i: Id) => {
      const key = `${binding}/${i}`;
      const room = () => {
        let r = rooms.get(key);
        if (!r) rooms.set(key, r = { binding, id: String(i), name: i.name, data: new Map(), alarm: null, due: null, live: undefined });
        return r;
      };
      let broken = false;
      const once = async (method: string, args: unknown[]) => {
        if (broken) throw new Error('這個代理已經出過錯，要重拿');
        try { return await call(room(), method, args); } catch (e) { broken = true; throw e; }
      };
      return new Proxy({}, {
        get: (_, p) => {
          if (typeof p !== 'string' || p === 'then') return undefined;
          if (p === 'id') return i;
          if (p === 'name') return i.name;
          return p === 'fetch'
            ? (input: Request | string, init?: RequestInit) => once('fetch', [new Request(input, init)])
            : (...args: unknown[]) => once(p, args);
        },
      });
    };
    const idFromName = (name: string) => id(idOf(binding, name), name);
    env[binding] = {
      idFromName, get, getByName: (name: string) => get(idFromName(name)),
      newUniqueId: () => id(randomBytes(32).toString('hex')),
      idFromString: (hex: string) => {
        if (!/^[\da-f]{64}$/.test(hex)) throw new TypeError('Invalid Durable Object ID');
        return id(hex);
      },
    };
  }

  return {
    jitter(ms: number) { slow = ms; },
    /** 下一次呼叫任何物件時失敗一次，像剛好重新部署 */
    crashOnce() { crash = true; },
    /** 開著的時候，呼叫任何物件都永遠等不到回應 */
    hang(on: boolean) { hang = on; },
    /** 開著的時候，帶時限的呼叫都照常做完，但結果剛過時限才送回 */
    late(on: boolean) { late = on; },
    /** 這樣晚送的有幾次 */
    delivered: () => delivered,
    /** 響過的鬧鐘 */
    rings,
    /** 到目前為止的次數 */
    traffic: () => structuredClone(traffic),
    /** 一次 list 最多拿過幾筆 */
    largest: () => largest,
    /** 等 ctx.waitUntil 的工作做完，最多兩秒 */
    async idle() {
      const end = Date.now() + 2000;
      while (background.size && Date.now() < end) await Promise.race([Promise.all(background), new Promise((ok) => { setTimeout(ok, 50); })]);
    },
    trespasses,
    /** 扣場那一半在這個帳號的物件排了工作；做完是 null */
    other: {
      plan(account: string, at: number) { const r = rooms.get(`${SHARED}/${idOf(SHARED, account)}`)!; r.due = at; arm(r); },
      due: (account: string) => rooms.get(`${SHARED}/${idOf(SHARED, account)}`)!.due,
    },
    /** 所有物件的記憶體都沒了（重新部署、閒置回收），storage 還在 */
    evict() { for (const r of rooms.values()) r.live = undefined; },
    /** 觸發照 now 已經到期的鬧鐘。失敗的留到下一次，和真的會重試一樣 */
    async runAlarms() {
      for (let round = 0; round < 5; round++) {
        await tick();
        while (background.size) await Promise.all(background);
        const due = [...rooms.values()].filter((r) => r.alarm !== null && r.alarm <= now());
        if (!due.length) return;
        const again: Room[] = [];
        for (const r of due) {
          r.alarm = null;
          rings.push({ binding: r.binding, at: now() });
          try {
            const { object, ready } = wake(r);
            await ready;
            await object.alarm({ isRetry: false, retryCount: 0 });
          } catch { if (r.binding !== SHARED) again.push(r); } // 共用的物件由外層接住錯誤，不會自動重試，要自己排下一次
          if (r.due !== null && r.due <= now()) r.due = null;
          arm(r);
        }
        for (const r of again) r.alarm ??= now();
      }
    },
    /** 所有 storage 的內容，不含扣場那一半。沒東西的物件不列 */
    dump: () => {
      const full = [...rooms.values()].map((r) => ({ binding: r.binding, data: new Map([...r.data].filter(([k]) => r.binding !== SHARED || !k.startsWith('q:'))) })).filter((r) => r.data.size);
      return full.length ? inspect(full, { depth: null, maxArrayLength: null, maxStringLength: null, breakLength: Infinity }) : '';
    },
  };
}
