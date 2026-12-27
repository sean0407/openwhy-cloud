import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ApiError, AUTH_STATE_MS, CODE_MS, REFRESH_MS, STATE_PATTERN, type Account, type Auth } from '../contract.ts';
import type { GoogleUser, MakeAuth, Now } from '../../test/contract/harness.ts';
import { makeDb, type Db, type Memory } from './db.ts';
import { bearer, errorResponse, readObject, sameSecret } from './http.ts';

const ACCESS_MS = 15 * 60 * 1000;

const secret = () => randomBytes(32).toString('base64url');
const hash = (s: string) => createHash('sha256').update(s).digest('base64url');

function dropExpired(map: Map<string, { expiresAt: number }>, now: number) {
  for (const [k, v] of map) if (v.expiresAt <= now) map.delete(k);
}

export function authOn(db: Db, now: Now) {
  /** turn：開始登入與作廢的先後。用序號不用時間，同一毫秒也分得出來 */
  const starts = new Map<string, { challenge: string; port: number; state: string; turn: number; expiresAt: number }>();
  /** 假的 Google 發出、還沒拿來用的授權碼；不是後端保存的東西 */
  const googleCodes = new Map<string, GoogleUser>();
  /** user 是 null＝已作廢 */
  type Code = { user: GoogleUser | null; challenge: string; expiresAt: number };
  const codes = new Map<string, Code>();
  /** 已經取出、正在等資料庫的登入碼 */
  const exchanging = new Set<Code>();
  /** 剛刪除或停用的 Google 帳號：在那之前開始、還沒走到 callback 的登入也不算。只留加了隨機鹽的雜湊，留到那些登入過期為止。 */
  const cut = new Map<string, { turn: number; expiresAt: number }>();
  const salt = secret();
  let turn = 0;

  function sweep() {
    for (const map of [starts, codes, cut]) dropExpired(map, now());
  }
  /** 不靠下一次登入：放進東西時就排好到期清理 */
  function sweepIn(ms: number) {
    setTimeout(sweep, ms + 1).unref?.();
  }

  db.onGone((sub) => {
    for (const [key, c] of codes) if (c.user?.sub === sub) codes.delete(key);
    for (const c of exchanging) if (c.user?.sub === sub) c.user = null;
    cut.set(hash(salt + sub), { turn: ++turn, expiresAt: now() + AUTH_STATE_MS });
    sweepIn(AUTH_STATE_MS);
  });

  function start(url: URL): Response {
    const q = url.searchParams, challenge = q.get('challenge') ?? '', port = q.get('port') ?? '', state = q.get('state') ?? '';
    if (!/^[\w-]{43}$/.test(challenge) || !/^[1-9]\d{3,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535 || !STATE_PATTERN.test(state)) throw new ApiError('bad_request');
    const id = secret();
    starts.set(id, { challenge, port: Number(port), state, turn: ++turn, expiresAt: now() + AUTH_STATE_MS });
    sweepIn(AUTH_STATE_MS);
    const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    google.search = new URLSearchParams({ client_id: 'fake', redirect_uri: `${url.origin}/v1/auth/callback`, response_type: 'code', scope: 'openid email', state: id }).toString();
    return new Response(null, { status: 302, headers: { location: google.href } });
  }

  async function googleCode(user: GoogleUser): Promise<string> {
    const code = secret();
    googleCodes.set(code, user);
    return code;
  }

  async function approveGoogle(location: string, user: GoogleUser): Promise<Response> {
    const q = new URL(location).searchParams, back = new URL(q.get('redirect_uri')!);
    back.search = new URLSearchParams({ code: await googleCode(user), state: q.get('state')! }).toString();
    return handle(new Request(back, { redirect: 'manual' }));
  }

  function callback(url: URL): Response {
    const given = url.searchParams.get('code'), id = url.searchParams.get('state');
    if (!given || !id) throw new ApiError('bad_request');
    const from = starts.get(id);
    starts.delete(id);
    if (!from || from.expiresAt <= now()) throw new ApiError('bad_request');
    const user = googleCodes.get(given);
    googleCodes.delete(given);
    if (!user || from.turn < (cut.get(hash(salt + user.sub))?.turn ?? 0)) throw new ApiError('bad_request');
    const code = secret();
    codes.set(hash(code), { user, challenge: from.challenge, expiresAt: now() + CODE_MS });
    sweepIn(CODE_MS);
    const back = new URL(`http://127.0.0.1:${from.port}/`);
    back.search = new URLSearchParams({ code, state: from.state }).toString();
    return new Response(null, { status: 302, headers: { location: back.href } });
  }

  /** 在 query 裡呼叫：資料表和記憶體要一起換 */
  function issue(account: string, family: string) {
    // 前段的帳號是為了找到那個帳號的記憶體狀態，不用查資料庫
    const access = `${account}.${secret()}`, refresh = secret(), access_expires_at = now() + ACCESS_MS;
    const device = db.memory.get(account)!.devices.get(family)!;
    for (const [k, expires] of device) if (expires <= now()) device.delete(k);
    device.set(hash(access), access_expires_at);
    db.tables.logins.push({ account, refreshHash: hash(refresh), family, createdAt: now(), revokedAt: null });
    return { access, access_expires_at, refresh };
  }

  async function token(request: Request): Promise<Response> {
    const { code, verifier } = await readObject(request);
    if (typeof code !== 'string') throw new ApiError('bad_request');
    // 先拿掉再檢查：verifier 沒帶、型別不對或猜錯，這個 code 都不能再用
    const found = codes.get(hash(code));
    codes.delete(hash(code));
    if (!found || found.expiresAt <= now() || typeof verifier !== 'string' || !sameSecret(hash(verifier), found.challenge)) throw new ApiError('bad_request');
    exchanging.add(found);
    return Response.json(await db.query(() => {
      if (!found.user) throw new ApiError('bad_request'); // 等資料庫的時候帳號被刪除或停用
      const { sub, email } = found.user;
      const id = [...db.tables.accounts].find(([, a]) => a.googleSub === sub)?.[0] ?? db.createAccount(email, sub);
      const m = db.memory.get(id)!, row = db.tables.accounts.get(id)!, family = randomUUID();
      if (m.disabled || row.disabledAt !== null) throw new ApiError('signed_out');
      m.email = row.email = email;
      m.devices.set(family, new Map());
      db.tables.audit.push({ account: id, action: 'login' });
      return issue(id, family);
    }).finally(() => exchanging.delete(found)));
  }

  async function refresh(request: Request): Promise<Response> {
    const { refresh: old } = await readObject(request);
    if (typeof old !== 'string') throw new ApiError('bad_request');
    const next = await db.query(() => {
      const row = db.tables.logins.find((l) => l.refreshHash === hash(old));
      // 登出時資料表可能還沒補寫，所以也要看記憶體裡裝置還在不在
      if (!row || !db.memory.get(row.account)?.devices.has(row.family)) return null;
      if (row.revokedAt !== null) return row;
      if (now() >= row.createdAt + REFRESH_MS || db.tables.accounts.get(row.account)!.disabledAt !== null) return null;
      row.revokedAt = now();
      return issue(row.account, row.family);
    });
    if (next && 'family' in next) await signOut(next.account, next.family);
    if (!next || 'family' in next) throw new ApiError('signed_out');
    return Response.json(next);
  }

  async function signOut(account: string, family: string) {
    if (!db.memory.get(account)?.devices.delete(family)) return;
    await db.write(account, () => {
      for (const l of db.tables.logins) if (l.family === family) l.revokedAt ??= now();
      db.tables.audit.push({ account, action: 'logout' });
    });
  }

  function session(request: Request): { id: string; family: string; memory: Memory } | null {
    const access = bearer(request), id = access.split('.')[0]!, memory = db.memory.get(id);
    if (!memory || memory.disabled) return null;
    for (const [family, device] of memory.devices) {
      if ((device.get(hash(access)) ?? 0) > now()) return { id, family, memory };
    }
    return null;
  }

  async function route(request: Request): Promise<Response> {
    sweep();
    const url = new URL(request.url);
    switch (`${request.method} ${url.pathname}`) {
      case 'GET /v1/auth/start': return start(url);
      case 'GET /v1/auth/callback': return callback(url);
      case 'POST /v1/auth/token': return token(request);
      case 'POST /v1/auth/refresh': return refresh(request);
      case 'POST /v1/auth/logout': {
        const s = session(request);
        if (!s) throw new ApiError('signed_out');
        await signOut(s.id, s.family);
        return new Response(null, { status: 204 });
      }
      default: throw new ApiError('not_found');
    }
  }

  const handle = (request: Request) => route(request).catch(errorResponse);

  const auth: Auth = {
    async identify(request): Promise<Account | null> {
      const s = session(request);
      return s && { id: s.id, email: s.memory.email };
    },
    reload: db.reload,
  };

  return {
    auth, handle, approveGoogle, googleCode, sweep,
    /** 給 dump 用 */
    held: { starts, codes, exchanging, cut },
  };
}

export const makeAuth: MakeAuth = async ({ now }) => {
  const db = makeDb(now), { auth, handle, approveGoogle, googleCode } = authOn(db, now);
  return {
    auth, handle, approveGoogle, googleCode, disable: db.disable, remove: db.remove,
    dbDisable: db.dbDisable, dbSignOut: db.dbSignOut, audit: db.audit, db: db.control,
  };
};
