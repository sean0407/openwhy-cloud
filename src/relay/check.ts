// App 送來的 messages 內容：讀進來、檢查、量大小。只放行 CONTRACT.md 列出的東西。
import {
  ApiError, IMAGE_MEDIA_TYPES, MAX_BODY_BYTES, MAX_IMAGES, MAX_TEXT_BYTES, MAX_TOKENS, MESSAGE_FIELDS, MODELS, THINKING_TYPES, type Checked, type Kind,
} from '../contract.ts';

/** sent＝實際送往 AI 的內容；textBytes＝扣掉圖片 base64 後的位元組數 */
export type Measured = { sent: string; textBytes: number; images: number };

/** 是物件，而且沒有清單以外的欄位。每一層都這樣查，巢狀的東西就藏不進來。 */
const only = (v: unknown, ...keys: string[]): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k));
const optional = (v: unknown, type: 'string' | 'object') => v === undefined || (typeof v === type && v !== null);

/** 找不合法的字，不用「整串都合法」的寫法：幾 MB 的圖片才不會吃掉大量記憶體 */
function isBase64(s: unknown): s is string {
  if (typeof s !== 'string' || !s.length || s.length % 4) return false;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return !/[^A-Za-z0-9+/]/.test(pad ? s.slice(0, -pad) : s);
}

const isCache = (v: unknown) => v === undefined || v === null || (only(v, 'type') && v.type === 'ephemeral');
const isText = (b: unknown) => only(b, 'type', 'text', 'cache_control') && b.type === 'text' && typeof b.text === 'string' && isCache(b.cache_control);
const isImage = (b: unknown) => only(b, 'type', 'source', 'cache_control') && b.type === 'image' && isCache(b.cache_control)
  && only(b.source, 'type', 'media_type', 'data') && b.source.type === 'base64'
  && IMAGE_MEDIA_TYPES.includes(b.source.media_type as string) && isBase64(b.source.data);
const isMessage = (m: unknown) => only(m, 'role', 'content') && typeof m.role === 'string'
  && (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.every((b) => isText(b) || isImage(b))));
const isSystem = (v: unknown) => v === undefined || typeof v === 'string' || (Array.isArray(v) && v.every(isText));
const isThinking = (v: unknown) => v === undefined
  || (only(v, 'type', 'display') && THINKING_TYPES.includes(v.type as string) && optional(v.display, 'string'));
const isOutput = (v: unknown) => v === undefined || (only(v, 'effort', 'format') && optional(v.effort, 'string') && optional(v.format, 'object'));

const isChecked = (body: unknown, kind: Kind): body is Checked => only(body, ...MESSAGE_FIELDS)
  && body.stream === true && MODELS.includes(body.model as string)
  && Number.isInteger(body.max_tokens) && (body.max_tokens as number) >= 1 && (body.max_tokens as number) <= MAX_TOKENS[kind]
  && Array.isArray(body.messages) && body.messages.every(isMessage)
  && isSystem(body.system) && isThinking(body.thinking) && isOutput(body.output_config);

/** body 要先通過檢查：圖片只會在 messages 的內容區塊裡，別處長得像的照文字算 */
export function measure(body: Checked): Measured {
  const sent = JSON.stringify(body);
  let images = 0, base64 = 0;
  for (const { content } of body.messages as { content: string | { type: string; source?: { data: string } }[] }[]) {
    if (typeof content === 'string') continue;
    for (const b of content) if (b.type === 'image') { images++; base64 += b.source!.data.length; }
  }
  return { sent, textBytes: new TextEncoder().encode(sent).length - base64, images };
}

/** 上傳整個最多這麼久；這麼久完全沒有新資料就提早停。慢的網路傳 6 MB 截圖也要傳得完 */
export const UPLOAD_MS = 60_000, STALL_MS = 15_000;
/** 邊讀邊算，超過上限、太慢或 App 斷線就停，不全部收下 */
async function readText(request: Request): Promise<string> {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw new ApiError('too_large');
  const reader = request.body?.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  if (!reader) throw new ApiError('bad_request');
  let text = '', size = 0;
  let stop!: () => void;
  const late = new Promise<never>((_, no) => { stop = () => no(new ApiError('unavailable')); });
  const whole = setTimeout(stop, UPLOAD_MS), { signal } = request;
  signal.addEventListener('abort', stop);
  if (signal.aborted) stop();
  try {
    for (;;) {
      const stall = setTimeout(stop, STALL_MS), { done, value } = await Promise.race([reader.read(), late]).finally(() => clearTimeout(stall));
      if (done) return text + decoder.decode();
      if ((size += value.byteLength) > MAX_BODY_BYTES) throw new ApiError('too_large');
      text += decoder.decode(value, { stream: true });
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  } finally { clearTimeout(whole); signal.removeEventListener('abort', stop); }
}

/** 送往 AI 的是解析後重新寫出的內容，所以同一個欄位寫兩次時，沒檢查到的那個值不會跟著出去 */
export async function readChecked(request: Request, kind: Kind): Promise<{ body: Checked; measured: Measured }> {
  let body: unknown, measured: Measured;
  try {
    body = JSON.parse(await readText(request));
    if (!isChecked(body, kind)) throw new ApiError('bad_request');
    measured = measure(body); // 巢狀太深也會在這裡失敗
  } catch (e) {
    throw e instanceof ApiError ? e : new ApiError('bad_request'); // 原始錯誤會帶出內容，不往外傳
  }
  if (measured.images > MAX_IMAGES) throw new ApiError('bad_request');
  if (measured.textBytes > MAX_TEXT_BYTES) throw new ApiError('too_large');
  return { body, measured };
}
