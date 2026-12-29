// 把真的 src/relay 接上替身的登入、額度與資料庫，組成整個後端，給 HTTP 層的檢查用。
// src/relay/index.ts 要提供 makeRelay 與 makeMessages（形狀見 RelayModule）。
import { existsSync } from 'node:fs';
import { ApiError, MAX_TOKENS, type Auth, type Kind, type Quota, type Relay } from '../../src/contract.ts';
import { agreementsOn } from '../../src/fake/agreements.ts';
import { authOn } from '../../src/fake/auth.ts';
import { makeDb } from '../../src/fake/db.ts';
import { bearer, errorResponse, readObject, sameSecret } from '../../src/fake/http.ts';
import { quotaOn } from '../../src/fake/quota.ts';
import { within, type AiFetch, type MakeApp, type Now } from '../contract/harness.ts';

export type RelayOptions = {
  now: Now;
  quota: Quota;
  fetch: AiFetch;
  apiKey: string;
  /** Workers 上傳 (p) => ctx.waitUntil(p)，每個請求各自一個。allow 一通過就登記，到 firstText、settle 都做完才結束 */
  waitUntil?: (work: Promise<unknown>) => void;
};
export type RelayModule = {
  makeRelay(o: RelayOptions): Relay | Promise<Relay>;
  /** 處理 POST /v1/interviews/<uuid>/messages：登入 → 場次 → 檢查內容 → 轉送。錯誤也用 Response 回，不丟例外 */
  makeMessages(o: RelayOptions & { auth: Auth }): (request: Request, interview: string) => Promise<Response>;
};

const file = new URL('../../src/relay/index.ts', import.meta.url);

/** 用到時才載入：功能還沒寫時，失敗會落在每一條檢查上，而不是整個檔案載入失敗 */
export async function relayModule(): Promise<RelayModule> {
  if (!existsSync(file)) throw new Error('還沒有 src/relay/index.ts');
  return await import(file.href) as RelayModule;
}

const INTERVIEW = /^\/v1\/interviews\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(\/messages|\/end)?$/i;
const RELOAD = /^\/v1\/admin\/accounts\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/reload$/i;

/** 除了 messages 交給真的 src/relay，其他路徑和 src/fake/app.ts 相同 */
export const makeRelayApp: MakeApp = async (o) => {
  const { makeMessages } = await relayModule();
  const db = makeDb(o.now), login = authOn(db, o.now), { agree, agreed } = agreementsOn(db, o.versions), { quota, site, flush, held } = quotaOn(db, { ...o, agreed });
  await site.load();
  /** 交給平台等的事。answering：allow 過了、還沒開始結帳，也就是還在回答；這時本來就等不完 */
  type Job = { done: Promise<unknown>; request: { answering: boolean } };
  const later = new Set<Job>();
  /** 收尾：已經開始結帳（或沒通過 allow）的請求，平台還在等的事 */
  const wrappingUp = () => [...later].filter((j) => !j.request.answering).map((j) => j.done);

  /** 和 Workers 上一樣，每個請求各做一個 */
  const messages: ReturnType<typeof makeMessages> = (request, interview) => {
    const state = { answering: false };
    const waitUntil = (work: Promise<unknown>) => {
      const job: Job = { request: state, done: work.then(() => {}, () => {}).finally(() => later.delete(job)) };
      later.add(job);
    };
    const watched: Quota = {
      ...quota,
      allow: async (...a) => { await quota.allow(...a); state.answering = true; },
      settle: (...a) => { state.answering = false; return quota.settle(...a); },
    };
    return makeMessages({ now: o.now, auth: login.auth, quota: watched, fetch: o.fetch, apiKey: o.apiKey, waitUntil })(request, interview);
  };

  async function route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url), { method } = request;
    if (pathname.startsWith('/v1/auth/')) return login.handle(request);
    const target = method === 'POST' && RELOAD.exec(pathname)?.[1];
    if (target) {
      if (!o.adminKey || !sameSecret(bearer(request), o.adminKey)) throw new ApiError('not_found');
      await login.auth.reload(target.toLowerCase());
      return new Response(null, { status: 204 });
    }
    const [, rawId, tail = ''] = INTERVIEW.exec(pathname) ?? [], id = rawId?.toLowerCase();
    const action = `${method} ${id ? `interview${tail}` : pathname}`;
    if (action === 'POST interview/messages') return messages(request, id!);
    if (!['GET /v1/me', 'DELETE /v1/me', 'POST /v1/agreements', 'PUT interview', 'POST interview/end'].includes(action)) throw new ApiError('not_found');
    const me = await login.auth.identify(request);
    if (!me) throw new ApiError('signed_out');
    if (action === 'POST /v1/agreements') {
      await agree(me.id, await readObject(request));
      return new Response(null, { status: 204 });
    }
    if (!id) {
      if (method === 'GET') return Response.json({ ...me, interviews_left: await db.query(() => db.left(me.id)) });
      if ((await readObject(request)).confirm !== me.email) throw new ApiError('bad_request');
      await db.remove(me.id);
      return new Response(null, { status: 204 });
    }
    if (tail === '/end') return Response.json({ id, state: 'ended', ...await quota.end(me, id) });
    const { kind } = await readObject(request);
    if (typeof kind !== 'string' || !Object.hasOwn(MAX_TOKENS, kind)) throw new ApiError('bad_request');
    const { charged } = await quota.open(me, id, kind as Kind);
    return Response.json({ id, kind, state: 'open', charged });
  }

  return {
    fetch: (request) => route(request).catch(errorResponse),
    approveGoogle: login.approveGoogle,
    addCredits: (account, delta) => db.query(() => {
      db.tables.credits.push({ account, delta, interview: null });
      db.tables.audit.push({ account, action: 'admin' });
    }),
    disable: db.disable, dbDisable: db.dbDisable,
    spent: async (account) => db.spent(account),
    audit: db.audit,
    dump: async () => JSON.stringify({ tables: db.tables, memory: db.memory, login: login.held, quota: held() }, (_, v) => (v instanceof Map || v instanceof Set ? [...v] : v)),
    flush: async () => {
      login.sweep();
      await flush();
      for (let jobs; (jobs = wrappingUp()).length;) await within(Promise.all(jobs), '結帳開始了，交給 waitUntil 的事卻一直沒做完', 5000);
      await flush();
    },
    db: db.control,
  };
};
