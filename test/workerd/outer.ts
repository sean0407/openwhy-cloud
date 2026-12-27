// 外層接線的範例：只給 smoke.test.ts 打包進 workerd 用。正式的接線在 src/index.ts，由總控寫。
// 跨物件呼叫（RPC）只找得到「繼承 DurableObject 的類別、寫在原型上的方法」，所以登入那一半要包一層。
// @ts-ignore 專案還沒引入 Cloudflare 的全域型別；只有 workerd 裡有這個模組
import { DurableObject } from 'cloudflare:workers';
import { createAuth, objects, type AuthEnv } from '../../src/auth/index.ts';

type State = 'active' | 'disabled' | 'deleted';
type Env = AuthEnv;
const accounts = (env: Env, id: string): any => env.ACCOUNTS.get(env.ACCOUNTS.idFromName(id));

/** 設定裡只有文字和綁定，扣場的代理在這裡補上；每次都重拿，不留著用。帳號物件通知扣場時，叫的就是它自己：workerd 裡要真的走得通 */
const wire = (env: Env): AuthEnv => ({ ...env, quota: (id) => accounts(env, id) });

/** 把一半的公開方法接到外層的原型上；alarm 由外層自己寫 */
function expose(outer: { prototype: any }, half: { prototype: any }) {
  for (const name of Object.getOwnPropertyNames(half.prototype)) {
    if (name !== 'constructor' && name !== 'alarm') outer.prototype[name] = function (...args: unknown[]) { return this.auth[name](...args); };
  }
}

export class Accounts extends DurableObject {
  auth: any;
  storage: any;
  constructor(ctx: any, env: any) {
    super(ctx, env);
    this.storage = ctx.storage;
    this.auth = new objects.ACCOUNTS(ctx, wire(env));
  }
  // 扣場那一半的替身：正式的是 makeAccount(…) 的 setState 和 flush
  async setState(state: State) { await this.storage.put('q:state', state); }
  async quotaState() { return await this.storage.get('q:state') ?? null; }
  async flush() {}
  /** 兩半共用一個鬧鐘：同時跑，各自接住錯誤（包括還沒回傳 Promise 就丟的），一方出錯或很慢都不擋另一方 */
  async alarm() { await Promise.allSettled([(async () => this.auth.alarm())(), (async () => this.flush())()]); }
}
expose(Accounts, objects.ACCOUNTS);

export class Signins extends DurableObject {
  auth: any;
  storage: any;
  constructor(ctx: any, env: any) {
    super(ctx, env);
    this.storage = ctx.storage;
    this.auth = new objects.SIGNINS(ctx, wire(env));
  }
  async stored() { return [...(await this.storage.list()).keys()]; }
  async alarm() { await this.auth.alarm(); }
}
expose(Signins, objects.SIGNINS);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = /^\/test\/quota\/(.+)$/.exec(new URL(request.url).pathname)?.[1]; // 只給檢查看扣場收到什麼
    if (id) return Response.json(await accounts(env, id).quotaState());
    if (new URL(request.url).pathname === '/test/signins') return Response.json(await (env.SIGNINS.get(env.SIGNINS.idFromName('all')) as any).stored());
    return createAuth(wire(env)).handle(request);
  },
};
