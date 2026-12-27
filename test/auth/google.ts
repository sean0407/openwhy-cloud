// 假的 Google：自己產生的金鑰。後端所有對外連線都走這裡的 fetch，連到清單以外的地方就失敗，不會真的連出去。
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { GoogleUser } from '../contract/harness.ts';

export const CLIENT_ID = 'test-client-id.apps.example.com';
export const CLIENT_SECRET = 'test-client-secret-not-real-24680';
/** 正式設定只信任這一組，寫死在程式裡 */
export const REAL = {
  iss: 'https://accounts.google.com',
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  jwks: 'https://www.googleapis.com/oauth2/v3/certs',
};
/** 測試簽發者的網址都由簽發者推出來 */
export const testUrls = (issuer: string): typeof REAL => ({ iss: issuer, authorize: `${issuer}/authorize`, token: `${issuer}/token`, jwks: `${issuer}/jwks` });
export const TEST_ISSUER = 'http://127.0.0.1:8788';

export type Key = { kid: string; private: KeyObject; public: KeyObject };
export const newKey = (kid = randomBytes(8).toString('hex')): Key => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, private: privateKey, public: publicKey };
};
export const pem = (k: Key) => k.public.export({ type: 'spki', format: 'pem' }) as string;
export const jwk = (k: Key) => ({ ...k.public.export({ format: 'jwk' }), kid: k.kid, alg: 'RS256', use: 'sig' });

export type Token = { header: Record<string, unknown>; claims: Record<string, unknown>; key: Key };
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const unsigned = (t: Token) => `${b64(t.header)}.${b64(t.claims)}`;
export function encode(t: Token): string {
  const body = unsigned(t);
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), t.key.private).toString('base64url')}`;
}
export function encodeHmac(t: Token, secret: string): string {
  const body = unsigned(t);
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}
export const encodeUnsigned = (t: Token) => `${unsigned(t)}.`;

type Begun = { nonce: string; redirect: string; challenge: string | null };
type Issued = { user: GoogleUser } & Partial<Begun>;
export type Seen = { url: string; method: string; body: string; authorization: string };

const firstKey = newKey(); // 產生金鑰很慢，同一個測試檔共用第一把

export type FakeGoogle = {
  urls: typeof REAL;
  /** 簽 id_token 用的那一把 */
  key: Key;
  /** 公開清單上的 */
  published: Key[];
  /** 改寫接下來發的 id_token；回傳什麼就原樣送出，undefined＝不帶 id_token */
  bend(t: Token): unknown;
  /** 換掉某個網址的回應；回傳 undefined 就照常 */
  override(r: Request): Promise<Response | undefined>;
  seen: Seen[];
  /** 連到清單以外的地方 */
  strays: string[];
  /** 發出過的授權碼與憑證，用來檢查有沒有寫進紀錄 */
  secrets: Set<string>;
  count(url: string): number;
  /** 後端把使用者送來的網址：記下 state 對應的 nonce 和 PKCE */
  begin(location: string): void;
  /** 發一個授權碼；還不知道是哪次登入，到 callback 時由 bind 補上 nonce */
  issue(user: GoogleUser): string;
  bind(code: string, state: string): void;
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
};

export function fakeGoogle(now: () => number, urls: typeof REAL): FakeGoogle {
  const codes = new Map<string, Issued>(), begun = new Map<string, Begun>();

  function token(r: Request, body: string): Response {
    const f = new URLSearchParams(body), basic = r.headers.get('authorization');
    const [id, secret] = basic
      ? Buffer.from(basic.replace(/^Basic /i, ''), 'base64').toString().split(':').map(decodeURIComponent)
      : [f.get('client_id'), f.get('client_secret')];
    const code = f.get('code') ?? '', issued = codes.get(code);
    const bad = (error: string, status = 400) => Response.json({ error, error_description: `GOOGLE-INTERNAL ${error}` }, { status });
    if (r.method !== 'POST' || !(r.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) return bad('invalid_request');
    if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return bad('invalid_client', 401);
    codes.delete(code);
    if (f.get('grant_type') !== 'authorization_code' || !issued || f.get('redirect_uri') !== issued.redirect) return bad('invalid_grant');
    // 開始時有帶 PKCE，換的時候就一定要對；一定要帶由 google.test.ts 檢查
    if (issued.challenge && createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== issued.challenge) return bad('invalid_grant');
    const s = Math.floor(now() / 1000);
    const id_token = g.bend({
      header: { alg: 'RS256', kid: g.key.kid, typ: 'JWT' }, key: g.key,
      claims: { iss: urls.iss, aud: CLIENT_ID, azp: CLIENT_ID, sub: issued.user.sub, email: issued.user.email, email_verified: true, nonce: issued.nonce, iat: s, exp: s + 3600 },
    });
    const access_token = `ya29.${randomBytes(24).toString('base64url')}`;
    g.secrets.add(access_token);
    if (typeof id_token === 'string' && id_token.length > 20) g.secrets.add(id_token);
    return Response.json({ access_token, id_token, token_type: 'Bearer', expires_in: 3599, scope: 'openid email' });
  }

  const g: FakeGoogle = {
    urls, key: firstKey, published: [firstKey], bend: encode, override: async () => undefined,
    seen: [], strays: [], secrets: new Set(),
    count: (url) => g.seen.filter((s) => s.url.split('?')[0] === url).length,
    begin(location) {
      const u = new URL(location), q = u.searchParams;
      if (u.origin + u.pathname !== urls.authorize) return;
      begun.set(q.get('state') ?? '', { nonce: q.get('nonce') ?? '', redirect: q.get('redirect_uri') ?? '', challenge: q.get('code_challenge_method') === 'S256' ? q.get('code_challenge') : null });
    },
    issue(user) {
      const code = `4/${randomBytes(24).toString('base64url')}`;
      codes.set(code, { user });
      g.secrets.add(code);
      return code;
    },
    bind(code, state) {
      const issued = codes.get(code), from = begun.get(state);
      if (issued && issued.nonce === undefined && from) Object.assign(issued, from);
    },
    async fetch(input, init) {
      const r = new Request(input, init), url = r.url.split('?')[0]!, body = await r.clone().text();
      g.seen.push({ url: r.url, method: r.method, body, authorization: r.headers.get('authorization') ?? '' });
      if (url !== urls.token && url !== urls.jwks) {
        g.strays.push(r.url);
        throw new TypeError('fetch failed');
      }
      const other = await g.override(r);
      if (other) return other;
      if (url === urls.jwks) return Response.json({ keys: g.published.map(jwk) }, { headers: { 'cache-control': 'public, max-age=3600' } });
      return token(r, body);
    },
  };
  return g;
}
