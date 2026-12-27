// 走一次完整的登入：start → Google → 127.0.0.1 → token
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ApproveGoogle, GoogleUser } from './harness.ts';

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
