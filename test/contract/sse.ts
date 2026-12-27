// 假的 AI：照 Claude Messages API 的 SSE 回話，由測試控制每一段何時送出
import { deferred, within } from './harness.ts';

export const ev = (type: string, data: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

export const startWith = (input: number, cacheRead: number, cacheWrite: number) =>
  ev('message_start', { message: { model: 'claude-sonnet-5-6', usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: 1 } } });
export const start = startWith(111, 222, 333);
export const textDelta = (text: string) => ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
export const thinkingDelta = (thinking: string) => ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking } });
export const done = ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 444 } }) + ev('message_stop');

export function upstream(o: { silent?: boolean } = {}) {
  const called = deferred<Request>(), gone = deferred();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const state = { requests: [] as Request[], bodies: [] as string[] };
  const body = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel() { gone.resolve(); },
  });
  return {
    state,
    called: called.promise,
    /** 後端放掉了這個請求（中止 signal 或取消 body） */
    aborted: () => within(gone.promise, '後端中止送往 AI 的請求'),
    fetch: async (request: Request) => {
      state.requests.push(request);
      state.bodies.push(await request.clone().text());
      const abort = () => { gone.resolve(); try { controller.error(new DOMException('aborted', 'AbortError')); } catch { /* 已關閉 */ } };
      if (request.signal.aborted) abort(); else request.signal.addEventListener('abort', abort, { once: true });
      called.resolve(request);
      // silent：AI 一直還沒回應標頭，只有中止 signal 才結束
      if (o.silent) return new Promise<Response>((_, no) => {
        const stop = () => no(new DOMException('aborted', 'AbortError'));
        if (request.signal.aborted) stop(); else request.signal.addEventListener('abort', stop, { once: true });
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
    push: (s: string | Uint8Array) => controller.enqueue(typeof s === 'string' ? new TextEncoder().encode(s) : s),
    close: () => controller.close(),
    fail: (e: Error) => controller.error(e),
  };
}

export function reading(res: Response) {
  const reader = res.body!.getReader(), decoder = new TextDecoder();
  let text = '', pending: ReturnType<typeof reader.read> | null = null;
  const next = async (ms = 1000) => {
    pending ??= reader.read();
    const r = await within(pending, '下一段回應', ms);
    pending = null;
    if (!r.done) text += decoder.decode(r.value, { stream: true });
    return !r.done;
  };
  return {
    reader,
    text: () => text,
    /** 讀到收齊 want 為止 */
    async until(want: string) { while (!text.includes(want)) if (!await next()) throw new Error(`串流結束了還沒看到 ${want}：${text}`); },
    async all() { while (await next()); return text; },
  };
}

/** 收走 console 的輸出，確認沒有金鑰和內容 */
export function captureLogs() {
  const names = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const, old = names.map((n) => console[n]);
  const lines: string[] = [];
  const show = (a: unknown) => a instanceof Error ? `${a.message} ${a.stack} ${String(a.cause ?? '')}` : typeof a === 'string' ? a : JSON.stringify(a) ?? String(a);
  for (const n of names) console[n] = (...a: unknown[]) => { lines.push(a.map(show).join(' ')); };
  return { text: () => lines.join('\n'), restore: () => names.forEach((n, i) => { console[n] = old[i]!; }) };
}
