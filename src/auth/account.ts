// 一個帳號的登入狀態（帳號物件裡登入這一半）。每次請求只查這裡的記憶體，不查資料庫。
// 會改登入狀態的資料庫工作都在 #queue 排隊，所以刪除、停用、登入、換新一定有先後。
// 儲存只用一個鍵 a:state；鬧鐘只提早，不刪不延後（和扣場那一半共用）。
import { randomUUID } from 'node:crypto';
import { ApiError, REFRESH_MS, type Account } from '../contract.ts';
import { BACKGROUND_MS, answer, clockOf, deadline, hash, limit, same, secret, signins, type AccountState, type AuthEnv, type Ctx } from './common.ts';
import { Db, isGone, type Tx } from './db.ts';
import type { Ticket } from './signins.ts';

const ACCESS_MS = 15 * 60 * 1000;
const RETRY_MS = 60 * 1000;
/** 扣場最多等這麼久，之後交給鬧鐘 */
const NOTIFY_MS = 5000;
/** 刪除的交易提早這麼久放棄，留時間再查一次 */
const RECHECK_MS = 3000;
const KEY = 'a:state';

/** access：最近兩張的雜湊；until：refresh 的期限 */
type Device = { until: number; access: { hash: string; until: number }[] };
type State = {
  id: string;
  email: string;
  /** 登入中的裝置，鍵是 family */
  devices: Record<string, Device>;
  /** 已經登出、還沒寫進資料庫的 family */
  out: string[];
  /** 還要照資料庫對一次狀態並通知扣場 */
  sync: boolean;
  /** 刪除已經送出、還不知道成不成：查清楚之前，舊憑證一律不認 */
  doubt: boolean;
};
type Row = { disabled_at: Date | null; google_sub: string; families: string[] };
export type Tokens = { access: string; access_expires_at: number; refresh: string };

/** 刪除的提交可能還在路上：刪除和補查都先拿這把鎖，等它有結果才讀。拿著時不去拿扣場的 quota: 鎖 */
const settled = (tx: Tx, id: string) => tx`select pg_advisory_xact_lock(hashtextextended(${`auth:${id}`}, 0))`;

export class AccountHalf {
  #ctx: Ctx;
  #env: AuthEnv;
  #now: () => number;
  #db: Db;
  #s: State = { id: '', email: '', devices: {}, out: [], sync: false, doubt: false };
  #tail: Promise<unknown> = Promise.resolve();

  constructor(ctx: Ctx, env: AuthEnv) {
    this.#ctx = ctx;
    this.#env = env;
    this.#now = clockOf(env);
    this.#db = new Db(env, 1, 0.3); // 每個帳號各有一條連線，做完很快就還，免得占滿資料庫
    void ctx.blockConcurrencyWhile(async () => { this.#s = await ctx.storage.get(KEY) ?? this.#s; });
  }

  /** access 是雜湊 */
  identify(access: string) { return answer(async () => this.#who(access)?.account ?? null); }

  me(access: string, by: number) {
    return answer(async () => {
      const who = this.#who(access);
      if (!who) throw new ApiError('signed_out');
      const [row] = await this.#db.run(who.account.id, by, (tx) => tx`
        select (select coalesce(sum(delta), 0)::int from ow.credits where account_id = a.id) as n from ow.accounts a where a.id = ${who.account.id}`);
      if (!row) throw new ApiError('signed_out');
      return { ...who.account, interviews_left: row.n as number };
    });
  }

  /** 換碼的後半：帳號已經找到，登入一台新裝置 */
  enter(ticket: Ticket, by: number) {
    return answer(() => this.#queue(by, async () => {
      const { id } = ticket, family = randomUUID(), next = this.#mint(id);
      await this.#settle(by);
      await signins(this.#env, by, (s) => s.current(ticket)); // 排隊時可能剛被刪除或停用
      const email = await this.#db.run(id, by, async (tx) => {
        const [row] = await tx`select email, disabled_at from ow.accounts where id = ${id}`;
        if (!row) throw new ApiError('bad_request');
        if (row.disabled_at) throw new ApiError('signed_out');
        await this.#addLogin(tx, id, family, next.refresh);
        await tx`insert into ow.audit (account_id, action) values (${id}, 'login')`;
        return row.email as string;
      }).catch((e) => { throw isGone(e) ? new ApiError('bad_request') : e; });
      Object.assign(this.#s, { id, email });
      this.#s.devices[family] = { until: 0, access: [] };
      return this.#give(family, next);
    }));
  }

  refresh(id: string, old: string, by: number) {
    return answer(() => this.#queue(by, async () => {
      const next = this.#mint(id);
      await this.#settle(by);
      if (!Object.keys(this.#s.devices).length) throw new ApiError('signed_out');
      const { family, reused } = await this.#db.run(id, by, async (tx) => {
        const [row] = await tx`
          select l.family, l.created_at, l.revoked_at, a.disabled_at
          from ow.logins l join ow.accounts a on a.id = l.account_id where l.refresh_hash = ${old}`;
        // 登出可能還沒補寫進資料庫，所以也要看裝置還在不在
        if (!row || !this.#s.devices[row.family]) throw new ApiError('signed_out');
        if (row.revoked_at) return { family: row.family as string, reused: true };
        if (row.disabled_at || this.#now() >= row.created_at.getTime() + REFRESH_MS) throw new ApiError('signed_out');
        // 先新增（鎖帳號）再作廢舊的，和刪除帳號同一個順序，才不會互相卡死
        await this.#addLogin(tx, id, row.family, next.refresh);
        const { count } = await tx`update ow.logins set revoked_at = ${new Date(this.#now())} where refresh_hash = ${old} and revoked_at is null`;
        if (count !== 1) throw new ApiError('signed_out');
        return { family: row.family as string, reused: false };
      }).catch((e) => { throw isGone(e) ? new ApiError('signed_out') : e; });
      if (reused) {
        await this.#leave(family, await this.#ctx.storage.getAlarm());
        await this.#writeOut(by).catch(() => {}); // 鬧鐘會補
      }
      // 等資料庫的時候可能已經登出；剛新增的那一筆由登出的補寫作廢
      if (reused || !this.#s.devices[family]) throw new ApiError('signed_out');
      return this.#give(family, next);
    }));
  }

  /** 立即失效，不排隊也不等資料庫；寫不成由鬧鐘補 */
  logout(access: string) {
    return answer(async () => {
      const set = await this.#ctx.storage.getAlarm(), who = this.#who(access);
      if (!who) throw new ApiError('signed_out');
      await this.#leave(who.family, set);
      const by = deadline();
      this.#ctx.waitUntil(this.#queue(by, () => this.#writeOut(by)).catch(() => {}));
      return null;
    });
  }

  /** 照資料庫重讀。扣場沒收到就回 unavailable，登入這一半照樣改好了，鬧鐘會補送 */
  reload(id: string, by: number) {
    return answer(() => this.#queue(by, async () => {
      await this.#owe(id);
      await this.#apply(by, await this.#read(by));
      if (this.#s.sync) throw new ApiError('unavailable');
      return null;
    }));
  }

  remove(id: string, by: number) {
    return answer(() => this.#queue(by, async () => {
      await this.#owe(id); // 先記下來：提交後、清掉狀態前就中斷的話，鬧鐘會照資料庫收尾
      const stop = by - RECHECK_MS;
      let over = false;
      await this.#db.run(id, stop, async (tx) => {
        await settled(tx, id);
        const [row] = await tx`select google_sub from ow.accounts where id = ${id}`;
        if (!row) return;
        await signins(this.#env, stop, (s) => s.cut(row.google_sub)); // 在刪除之前，之後才建得出來的帳號都會被它擋下
        if (over) throw new ApiError('unavailable'); // 等的時候已經放棄了
        await this.#suspect(true); // 送出之前先存，中斷了也不會放過舊憑證
        await tx`select ow.delete_account()`;
      }).catch(async (e) => {
        over = true;
        if (!this.#s.doubt) throw e;
        if (!await this.#read(by)) return; // 其實提交了，只是回應遺失
        await this.#suspect(false);
        throw e;
      });
      await this.#apply(by);
      return null;
    }));
  }

  /** 自己接住錯誤並排好下一次：外層不會替這一半重試 */
  async alarm() {
    if (!this.#s.sync && !this.#s.out.length) return;
    await this.#arm(await this.#ctx.storage.getAlarm()).catch(() => {});
    const by = deadline(BACKGROUND_MS);
    await this.#queue(by, async () => {
      await this.#writeOut(by).catch(() => {});
      if (this.#s.sync) await this.#apply(by, await this.#read(by));
    }).catch(() => {});
  }

  /** 輪到時已經過了時限就不做：對方早就收到 503 */
  #queue<T>(by: number, work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(() => { if (Date.now() >= by) throw new ApiError('unavailable'); return work(); });
    this.#tail = run.catch(() => {});
    return run;
  }

  #who(access: string): { account: Account; family: string } | null {
    if (this.#s.doubt) return null;
    for (const [family, device] of Object.entries(this.#s.devices)) {
      if (device.access.some((a) => same(a.hash, access) && a.until > this.#now())) return { account: { id: this.#s.id, email: this.#s.email }, family };
    }
    return null;
  }

  /** 前段的帳號編號用來找到帳號物件，不是秘密 */
  #mint(id: string): Tokens {
    return { access: `${id}.${secret()}`, access_expires_at: this.#now() + ACCESS_MS, refresh: `${id}.${secret()}` };
  }

  #addLogin(tx: Tx, id: string, family: string, refresh: string) {
    return tx`insert into ow.logins (refresh_hash, account_id, family, created_at) values (${hash(refresh)}, ${id}, ${family}, ${new Date(this.#now())})`;
  }

  async #give(family: string, next: Tokens): Promise<Tokens> {
    const device = this.#s.devices[family]!;
    device.until = this.#now() + REFRESH_MS;
    device.access = [...device.access.slice(-1), { hash: hash(next.access), until: next.access_expires_at }];
    await this.#save();
    return next;
  }

  /** set＝這一步開始前讀到的鬧鐘。待辦和鬧鐘同一步送出，中間不等待：隔開的話，剛好當掉就會待辦在、鬧鐘不在 */
  async #leave(family: string, set: number | null) {
    delete this.#s.devices[family];
    this.#s.out.push(family);
    await Promise.all([this.#save(), this.#arm(set)]);
  }

  async #writeOut(by: number) {
    for (const family of [...this.#s.out]) {
      const { id } = this.#s;
      await this.#db.run(id, by, async (tx) => {
        // 已經作廢過（管理指令、上次其實寫成了）就不多記一筆
        if (!(await tx`select 1 from ow.logins where family = ${family} and revoked_at is null limit 1`).length) return;
        await tx`insert into ow.audit (account_id, action) values (${id}, 'logout')`; // 先鎖帳號，順序同上
        await tx`update ow.logins set revoked_at = ${new Date(this.#now())} where family = ${family} and revoked_at is null`;
      }).catch((e) => { if (!isGone(e)) throw e; });
      this.#s.out = this.#s.out.filter((f) => f !== family);
      await this.#save();
    }
  }

  async #owe(id: string) {
    const set = await this.#ctx.storage.getAlarm();
    Object.assign(this.#s, { id, sync: true });
    await Promise.all([this.#save(), this.#arm(set)]); // 同一步，理由同 #leave
  }

  async #suspect(doubt: boolean) {
    this.#s.doubt = doubt;
    await this.#save();
  }

  /** 上次刪除不知道成不成：先查清楚 */
  async #settle(by: number) { if (this.#s.doubt) await this.#apply(by, await this.#read(by)); }

  async #read(by: number): Promise<Row | undefined> {
    const { id } = this.#s;
    return this.#db.run(id, by, async (tx) => {
      await settled(tx, id);
      const [row] = await tx<Row[]>`
        select disabled_at, google_sub, array(select distinct family::text from ow.logins where account_id = a.id and revoked_at is null) as families
        from ow.accounts a where id = ${id}`;
      return row;
    });
  }

  /** 讓記憶體和扣場跟上資料庫；沒有 row＝帳號已刪除。只在排隊中呼叫 */
  async #apply(by: number, row?: Row) {
    const state: AccountState = !row ? 'deleted' : row.disabled_at ? 'disabled' : 'active';
    this.#s.doubt = false;
    if (!row) this.#s.out = [];
    for (const family of Object.keys(this.#s.devices)) if (state !== 'active' || !row!.families.includes(family)) delete this.#s.devices[family];
    await this.#save();
    if (row && state === 'disabled') await signins(this.#env, by, (s) => s.cut(row.google_sub));
    try { await limit(Math.min(by, Date.now() + NOTIFY_MS), (async () => this.#env.quota?.(this.#s.id).setState(state))()); } catch { return; } // sync 還在，鬧鐘會再送
    this.#s.sync = false;
    await this.#save();
  }

  /** 沒有裝置就不留 Email；沒有待補就整個不留 */
  async #save() {
    const s = this.#s;
    for (const [family, d] of Object.entries(s.devices)) if (d.until <= this.#now()) delete s.devices[family];
    if (!Object.keys(s.devices).length) s.email = '';
    if (s.email || s.out.length || s.sync) await this.#ctx.storage.put({ [KEY]: s });
    else await this.#ctx.storage.delete(KEY);
  }

  async #arm(set: number | null) {
    const at = this.#now() + RETRY_MS;
    if (set === null || set > at) await this.#ctx.storage.setAlarm(at);
  }
}
