// 走一次完整的登入：start → Google → 127.0.0.1 → token
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ApproveGoogle, GoogleUser, Versions } from './harness.ts';

export const BASE = 'https://api.example.com';
export type Send = (request: Request) => Promise<Response>;
export type Tokens = { access: string; access_expires_at: number; refresh: string };

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

export const newUser = (): GoogleUser => {
  const id = randomUUID();
  return { sub: `sub-${id}`, email: `${id.slice(0, 8)}@example.com` };
};

/** 說明與條款的版本，都是編的：[舊的, 現行的]。形狀和真的一樣，43 個 base64url 的字 */
const version = (name: string) => createHash('sha256').update(`made-up ${name}`).digest('base64url');
export const VERSIONS = { privacy: [version('privacy 1'), version('privacy 2')], terms: [version('terms 1'), version('terms 2')] } satisfies Versions;
export const IN_FORCE = { privacy: VERSIONS.privacy.at(-1)!, terms: VERSIONS.terms.at(-1)! };
/** 給後端的設定 */
export const VERSION_ENV = { PRIVACY_VERSIONS: VERSIONS.privacy.join(','), TERMS_VERSIONS: VERSIONS.terms.join(',') };
/** 登入之後同意現行的版本：其他檢查要開場就先做這一步，都走這裡。404＝還沒有這條路；沒記到的話，開場會是 403 */
export async function agree(send: Send, access: string) {
  const r = await send(post('/v1/agreements', IN_FORCE, access));
  assert.ok([204, 404].includes(r.status), `同意：${r.status} ${await r.text()}`);
}

export const post = (path: string, body?: unknown, access?: string) => new Request(BASE + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(access ? { authorization: `Bearer ${access}` } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

export const startUrl = (q: Record<string, string>) => `${BASE}/v1/auth/start?${new URLSearchParams(q)}`;

/** 做到拿到一次性 code 為止 */
export async function getCode(send: Send, approve: ApproveGoogle, user: GoogleUser, port = 51234) {
  const { verifier, challenge } = pkce(), state = randomBytes(12).toString('base64url');
  const start = await send(new Request(startUrl({ challenge, port: String(port), state }), { redirect: 'manual' }));
  assert.equal(start.status, 302, await start.clone().text());
  const done = await approve(start.headers.get('location')!, user);
  assert.equal(done.status, 302);
  const back = new URL(done.headers.get('location')!);
  return { code: back.searchParams.get('code')!, verifier, state, back };
}

export async function tokens(res: Response): Promise<Tokens> {
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as Tokens;
  assert.deepEqual(Object.keys(body).sort(), ['access', 'access_expires_at', 'refresh']);
  assert.ok(typeof body.access === 'string' && body.access.length >= 20);
  assert.ok(typeof body.refresh === 'string' && body.refresh.length >= 20);
  assert.ok(Number.isInteger(body.access_expires_at));
  return body;
}

export async function signIn(send: Send, approve: ApproveGoogle, user: GoogleUser = newUser()) {
  const { code, verifier } = await getCode(send, approve, user);
  return tokens(await send(post('/v1/auth/token', { code, verifier })));
}
