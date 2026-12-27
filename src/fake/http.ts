// 替身共用的 HTTP 小工具
import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError, MAX_BODY_BYTES, type ErrorBody } from '../contract.ts';

/** Authorization: Bearer 後面那一段，沒有就是空字串 */
export const bearer = (request: Request) => /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';

/** 比對密鑰，花的時間和差在第幾個字無關；先雜湊是為了長度不同也能比 */
export function sameSecret(a: string, b: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function errorResponse(e: unknown): Response {
  const known = e instanceof ApiError ? e : new ApiError('unavailable');
  const body: ErrorBody = { error: { code: known.code, message: known.message } };
  const headers: Record<string, string> = known.retryAfter === undefined ? {} : { 'retry-after': String(known.retryAfter) };
  return Response.json(body, { status: known.status, headers });
}

/** 內容一定要是 JSON 物件 */
export async function readObject(request: Request): Promise<Record<string, unknown>> {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw new ApiError('too_large');
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) throw new ApiError('too_large');
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new ApiError('bad_request'); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ApiError('bad_request');
  return value as Record<string, unknown>;
}
