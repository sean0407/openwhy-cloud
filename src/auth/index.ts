// 帳號與登入：/v1/auth/*、/v1/me、管理用的 reload。約定見 CONTRACT.md。
// 狀態都在兩種 Durable Object：Signins（還沒換的登入碼，全站一個）、AccountHalf（登入中的裝置，一個帳號一個）。
import { ApiError, STATE_PATTERN, type Account, type Auth } from '../contract.ts';
import { AccountHalf } from './account.ts';
import { UUID, account, bearer, clockOf, deadline, empty, failure, hash, json, limit, readObject, redirect, same, secret, signins, type AuthEnv } from './common.ts';
import { makeGoogle } from './google.ts';
import { Signins } from './signins.ts';
import { derive, seal, unseal, type Start } from './state.ts';

export { withAccount } from './db.ts';
export type { AuthEnv } from './common.ts';
/** 鍵是綁定名稱。ACCOUNTS 只是登入這一半，外層類別在 src/index.ts */
export const objects = { ACCOUNTS: AccountHalf, SIGNINS: Signins };

const RELOAD = /^\/v1\/admin\/accounts\/([^/]+)\/reload$/;
const CALLBACK = '/v1/auth/callback';

/** 憑證前段是帳號編號，用來找到帳號物件；格式不對是 null */
function parse(token: string): { id: string; hashed: string } | null {
  const id = token.split('.')[0]!;
  return UUID.test(id) ? { id, hashed: hash(token) } : null;
}
/** 請求帶的憑證；沒帶或格式不對丟 signed_out */
export function session(request: Request) {
  const s = parse(bearer(request));
  if (!s) throw new ApiError('signed_out');
  return s;
}

export function createAuth(env: AuthEnv) {
  const google = makeGoogle(env);

  async function identify(request: Request, by = deadline()): Promise<Account | null> {
    const s = parse(bearer(request));
    return s && account(env, s.id, by, (a) => a.identify(s.hashed));
  }

  async function reload(accountId: string, by = deadline()) {
    const id = accountId.toLowerCase();
    if (!UUID.test(id)) throw new ApiError('not_found');
    await account(env, id, by, (a) => a.reload(id, by));
  }

  async function remove(id: string, by = deadline()) { await account(env, id, by, (a) => a.remove(id, by)); }

  /** 不用登入就能叫，所以什麼都不存、不呼叫任何物件 */
  function start({ origin, searchParams: q }: URL): Response {
    const challenge = q.get('challenge') ?? '', port = q.get('port') ?? '', state = q.get('state') ?? '';
    if (!/^[\w-]{43}$/.test(challenge) || !/^[1-9]\d{3,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535 || !STATE_PATTERN.test(state)) throw new ApiError('bad_request');
    const from: Start = { challenge, state, port: Number(port), at: clockOf(env)(), random: secret() };
    return redirect(google.authorize(origin + CALLBACK, seal(env, from), derive(env, 'nonce', from.random), derive(env, 'verifier', from.random)));
  }

  async function callback({ origin, searchParams: q }: URL, by: number): Promise<Response> {
    const given = q.get('code'), sealed = q.get('state');
    if (!given || !sealed) throw new ApiError('bad_request');
    const from = unseal(env, sealed);
    const user = await google.user(given, origin + CALLBACK, derive(env, 'nonce', from.random), derive(env, 'verifier', from.random), by);
    const code = await signins(env, by, (s) => s.issue(from, user));
    const back = new URL(`http://127.0.0.1:${from.port}/`);
    back.search = new URLSearchParams({ code, state: from.state }).toString();
    return redirect(back);
  }

  async function token(request: Request, by: number): Promise<Response> {
    const { code, verifier } = await readObject(request);
    if (typeof code !== 'string') throw new ApiError('bad_request');
    // verifier 沒帶或型別不對也要送過去，讓那個 code 作廢
    return json(await signins(env, by, (s) => s.exchange(code, typeof verifier === 'string' ? hash(verifier) : '', by)));
  }

  async function refresh(request: Request, by: number): Promise<Response> {
    const { refresh: old } = await readObject(request);
    if (typeof old !== 'string') throw new ApiError('bad_request');
    const s = parse(old);
    if (!s) throw new ApiError('signed_out');
    return json(await account(env, s.id, by, (a) => a.refresh(s.id, s.hashed, by)));
  }

  async function removeMe(request: Request, by: number): Promise<Response> {
    const me = await identify(request, by);
    if (!me) throw new ApiError('signed_out');
    if ((await readObject(request)).confirm !== me.email) throw new ApiError('bad_request');
    await remove(me.id, by);
    return empty();
  }

  async function route(request: Request, by: number): Promise<Response> {
    const url = new URL(request.url), target = request.method === 'POST' && RELOAD.exec(url.pathname)?.[1];
    if (target) {
      if (!env.ADMIN_KEY || !same(bearer(request), env.ADMIN_KEY)) throw new ApiError('not_found');
      await reload(target, by);
      return empty();
    }
    switch (`${request.method} ${url.pathname}`) {
      case 'GET /v1/auth/start': return start(url);
      case `GET ${CALLBACK}`: return callback(url, by);
      case 'POST /v1/auth/token': return token(request, by);
      case 'POST /v1/auth/refresh': return refresh(request, by);
      case 'POST /v1/auth/logout': {
        const { id, hashed } = session(request);
        await account(env, id, by, (a) => a.logout(hashed));
        return empty();
      }
      case 'GET /v1/me': {
        const { id, hashed } = session(request);
        return json(await account(env, id, by, (a) => a.me(hashed, by)));
      }
      case 'DELETE /v1/me': return removeMe(request, by);
      default: throw new ApiError('not_found');
    }
  }

  /** 每一步都有時限，外面再包一層，連收內容卡住也算在內 */
  const handle = (request: Request) => { const by = deadline(); return limit(by + 1000, route(request, by)).catch(failure); };
  return { auth: { identify: (r) => identify(r), reload: (id) => reload(id) } satisfies Auth, handle, remove: (id: string) => remove(id) };
}
