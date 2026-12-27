// 替身共用的 HTTP 小工具
import { ApiError, MAX_BODY_BYTES, type ErrorBody } from '../contract.ts';

export function errorResponse(e: unknown): Response {
  // 約定沒有「後端自己壞掉」的代碼；502 是唯一不會讓 App 誤以為要重新登入或改內容的
  const known = e instanceof ApiError ? e : new ApiError('ai_failed', '暫時連不上，請再試一次。');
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
