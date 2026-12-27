// 開始登入不留任何東西：要記得的都加密（AES-256-GCM，被改就解不開）放在給 Google 的 state 裡，callback 時再解開。
// 金鑰都由 GOOGLE_CLIENT_SECRET 推導，一種用途一把；換掉密鑰時，進行到一半的登入要重新開始。
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { ApiError, AUTH_STATE_MS } from '../contract.ts';
import { clockOf, type AuthEnv } from './common.ts';

/** challenge、state、port 是 App 給的；at：開始的時間；random：每次不同，nonce 和 PKCE verifier 由它推導 */
export type Start = { challenge: string; state: string; port: number; at: number; random: string };

const IV = 12, TAG = 16;
const keyFor = (env: AuthEnv, use: string) => Buffer.from(hkdfSync('sha256', env.GOOGLE_CLIENT_SECRET ?? '', '', `openwhy auth ${use}`, 32));

/** 只有拿得到密鑰的人算得出來 */
export const derive = (env: AuthEnv, use: 'nonce' | 'verifier' | 'account', from: string) => createHmac('sha256', keyFor(env, use)).update(from, 'utf8').digest('base64url');

export function seal(env: AuthEnv, from: Start): string {
  const iv = randomBytes(IV), cipher = createCipheriv('aes-256-gcm', keyFor(env, 'state'), iv, { authTagLength: TAG });
  const body = cipher.update(JSON.stringify(from), 'utf8'); // workerd 一定要寫編碼
  return Buffer.concat([iv, body, cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

/** 不是自己發的、被改過、過期，一律 bad_request */
export function unseal(env: AuthEnv, sealed: string): Start {
  try {
    const raw = Buffer.from(sealed, 'base64url');
    if (raw.length < IV + TAG) throw new Error(); // workerd 不檢查驗證碼有沒有被截短
    if (raw.toString('base64url') !== sealed) throw new Error(); // 同一份內容只收一種寫法
    const open = createDecipheriv('aes-256-gcm', keyFor(env, 'state'), raw.subarray(0, IV), { authTagLength: TAG }).setAuthTag(raw.subarray(-TAG));
    const from = JSON.parse(Buffer.concat([open.update(raw.subarray(IV, -TAG)), open.final()]).toString()) as Start;
    if (from.at + AUTH_STATE_MS > clockOf(env)()) return from;
  } catch { /* 原因不往外說 */ }
  throw new ApiError('bad_request');
}
