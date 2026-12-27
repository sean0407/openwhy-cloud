// 和 Google 之間：要信任誰、送使用者去登入、拿授權碼換 id_token 並檢查。
// 規則照 https://developers.google.com/identity/openid-connect/openid-connect
import { ApiError } from '../contract.ts';
import { clockOf, hash, limit, same, type AuthEnv } from './common.ts';
import { databaseOk } from './db.ts';
import type { GoogleUser } from './signins.ts';

const GOOGLE = {
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  jwks: 'https://www.googleapis.com/oauth2/v3/certs',
};
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;
/** 簽發時間最多可以比我們的時鐘快多少 */
const SKEW_MS = 5 * 60 * 1000;
const MAX_KEYS_MS = 24 * 60 * 60 * 1000;

/** 設定不對就是 null：登入不能用，不改用另一邊 */
function trusted(env: AuthEnv): typeof GOOGLE | null {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !databaseOk(env)) return null;
  const test = env.TEST_ISSUER;
  if (!test) return GOOGLE;
  if (env.ENVIRONMENT !== 'development' || !LOCAL.test(test)) return null;
  return { issuers: [test], authorize: `${test}/authorize`, token: `${test}/token`, jwks: `${test}/jwks` };
}

type Key = JsonWebKey & { kid?: string };
type Json = Record<string, unknown>;
const refuse = () => new ApiError('bad_request');

function decode(part: string): Json {
  let v: unknown;
  try { v = JSON.parse(Buffer.from(part, 'base64url').toString()); } catch { throw refuse(); }
  if (typeof v !== 'object' || v === null) throw refuse();
  return v as Json;
}

export function makeGoogle(env: AuthEnv) {
  const urls = trusted(env), now = clockOf(env), id = env.GOOGLE_CLIENT_ID ?? '';
  let cached: { keys: Key[]; until: number } | undefined; // 只是公開金鑰，每台 Worker 各記各的

  const trust = () => { if (!urls) throw new ApiError('unavailable'); return urls; };

  /** 連不上、回 5xx、內容不是 JSON 都算 Google 不行；對方的原始錯誤不往外帶 */
  async function call(by: number, url: string, init?: RequestInit): Promise<{ res: Response; body: Json }> {
    try {
      const signal = AbortSignal.timeout(Math.min(10_000, Math.max(0, by - Date.now())));
      const res = await (env.deps?.fetch ?? fetch)(url, { ...init, redirect: 'manual', signal });
      if (!res.ok && res.status !== 400) throw new Error();
      const body = await limit(by, res.json()) as Json | null;
      if (typeof body !== 'object' || body === null) throw new Error();
      return { res, body };
    } catch { throw new ApiError('unavailable'); }
  }

  async function key(kid: string, by: number): Promise<Key> {
    const find = () => cached?.keys.find((k) => k.kid === kid);
    const known = cached && cached.until > now() ? find() : undefined;
    if (known) return known;
    const { res, body } = await call(by, trust().jwks);
    if (!res.ok || !Array.isArray(body.keys)) throw new ApiError('unavailable');
    const age = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 0) - Number(res.headers.get('age') ?? 0);
    cached = { keys: body.keys as Key[], until: now() + Math.min(age * 1000 || 0, MAX_KEYS_MS) };
    const found = find();
    if (!found) throw refuse();
    return found;
  }

  async function verify(token: unknown, nonce: string, by: number): Promise<GoogleUser> {
    if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw refuse();
    const [head, body, signature] = token.split('.') as [string, string, string];
    // 演算法寫死，標頭只用來找 kid；標頭自帶的金鑰或網址一律不看
    const { alg, kid, crit } = decode(head), c = decode(body);
    if (alg !== 'RS256' || typeof kid !== 'string' || crit !== undefined) throw refuse();
    const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, { kty, n, e } = await key(kid, by);
    const publicKey = await crypto.subtle.importKey('jwk', { kty, n, e }, rsa, false, ['verify']).catch(() => { throw new ApiError('unavailable'); });
    if (!await crypto.subtle.verify(rsa, publicKey, Buffer.from(signature, 'base64url'), Buffer.from(`${head}.${body}`))) throw refuse();

    const ok = trust().issuers.includes(c.iss as string) && c.aud === id && (c.azp === undefined || c.azp === id)
      && typeof c.exp === 'number' && c.exp * 1000 > now() && typeof c.iat === 'number' && c.iat * 1000 <= now() + SKEW_MS
      && typeof c.nonce === 'string' && same(c.nonce, nonce) && c.email_verified === true;
    if (!ok || typeof c.sub !== 'string' || !c.sub || typeof c.email !== 'string' || !c.email) throw refuse();
    return { sub: c.sub, email: c.email };
  }

  return {
    /** 送使用者去的網址；verifier 只送雜湊（PKCE） */
    authorize(redirect_uri: string, state: string, nonce: string, verifier: string): URL {
      const to = new URL(trust().authorize);
      to.search = new URLSearchParams({ client_id: id, redirect_uri, response_type: 'code', scope: 'openid email', state, nonce, code_challenge: hash(verifier), code_challenge_method: 'S256' }).toString();
      return to;
    },
    async user(code: string, redirect_uri: string, nonce: string, verifier: string, by: number): Promise<GoogleUser> {
      const form = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri, client_id: id, client_secret: env.GOOGLE_CLIENT_SECRET ?? '' });
      const { res, body } = await call(by, trust().token, { method: 'POST', body: form });
      if (!res.ok) throw refuse(); // 400：授權碼不對、用過或過期
      return verify(body.id_token, nonce, by);
    },
  };
}
