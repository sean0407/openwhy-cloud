// AI 轉送：App 的題目經過這裡送往 AI，回答逐段轉回。內容只經過，不保存、不記錄。
import { ApiError, ERRORS, type Auth, type ErrorBody, type Grant, type Relay } from '../contract.ts';
import { measure, readChecked } from './check.ts';
import { sendTo, type RelayOptions } from './send.ts';

export type { RelayOptions } from './send.ts';

export const makeRelay = (o: RelayOptions): Relay => ({
  send: async (g, body, signal) => sendTo(o, g, body, measure(body), signal),
});

/** 只用代碼表的那一句話：錯誤物件裡的訊息可能帶有內部資訊 */
function errorResponse(e: unknown): Response {
  const code = e instanceof ApiError ? e.code : 'unavailable', { status, message } = ERRORS[code];
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (e instanceof ApiError && e.retryAfter !== undefined) headers.set('retry-after', String(e.retryAfter));
  return Response.json({ error: { code, message } } satisfies ErrorBody, { status, headers });
}

/** 處理 POST /v1/interviews/<uuid>/messages。每個請求各做一個，waitUntil 傳 (p) => ctx.waitUntil(p)。
 * admit：認人和找場次一趟做完；沒給就分兩次 */
export function makeMessages(o: RelayOptions & { auth: Auth; admit?: (request: Request, interview: string) => Promise<Grant> }) {
  const admit = o.admit ?? (async (request, interview) => {
    const me = await o.auth.identify(request);
    if (!me) throw new ApiError('signed_out');
    return o.quota.grant(me, interview);
  });
  return async (request: Request, interview: string): Promise<Response> => {
    try {
      // 身分與場次都確認後才讀內容
      const grant = await admit(request, interview);
      const { body, measured } = await readChecked(request, grant.kind);
      return await sendTo(o, grant, body, measured, request.signal);
    } catch (e) {
      return errorResponse(e);
    }
  };
}
