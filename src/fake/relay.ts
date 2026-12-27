import { ApiError, STREAM_ERROR, type Usage } from '../contract.ts';
import type { MakeRelay } from '../../test/contract/harness.ts';

/** 每個 token 幾 micros。只給替身用的假價格，正式價格由 src/relay/ 決定。 */
const PRICE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

type AiUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
type AiEvent = { type?: string; message?: { usage?: AiUsage }; usage?: AiUsage; delta?: { type?: string; text?: string } };

function parse(event: string): AiEvent {
  if (/^event: ?error\r?$/m.test(event)) return { type: 'error' };
  const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
  try { return (JSON.parse(data) as AiEvent | null) ?? {}; } catch { return {}; }
}

export const makeRelay: MakeRelay = async ({ quota, fetch, apiKey }) => ({
  async send(g, body, signal) {
    const stop = new AbortController(), abort = () => stop.abort();
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });

    const ask = async () => fetch(new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
      signal: stop.signal,
    }));
    const asked = ask().catch(() => null); // 原始錯誤可能帶金鑰或題目，不往外傳
    try { await quota.allow(g); } catch (e) { abort(); throw e; }
    const answer = await asked;
    if (!answer?.ok || !answer.body) { abort(); throw new ApiError('ai_failed'); }

    const reader = answer.body.getReader(), decoder = new TextDecoder('utf-8', { ignoreBOM: true }), encoder = new TextEncoder();
    const usage: Usage = { model: body.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, micros: 0 };
    let rest = '', complete = false, texted = false, settled = false;

    const learn = (u: AiUsage = {}) => {
      usage.input = u.input_tokens ?? usage.input;
      usage.output = u.output_tokens ?? usage.output;
      usage.cacheRead = u.cache_read_input_tokens ?? usage.cacheRead;
      usage.cacheWrite = u.cache_creation_input_tokens ?? usage.cacheWrite;
    };
    /** 正常結束、出錯、斷線都走這裡，只算一次 */
    const finish = () => {
      if (settled) return;
      settled = true;
      abort();
      reader.cancel().catch(() => {});
      for (const f of [abort, finish]) signal.removeEventListener('abort', f);
      usage.micros = Math.ceil(usage.input * PRICE.input + usage.output * PRICE.output + usage.cacheRead * PRICE.cacheRead + usage.cacheWrite * PRICE.cacheWrite);
      quota.settle(g, usage).catch(() => {});
    };
    if (signal.aborted) finish(); else signal.addEventListener('abort', finish, { once: true });

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const close = () => {
          if (!complete) controller.enqueue(encoder.encode(STREAM_ERROR));
          finish();
          controller.close();
        };
        for (let sent = false; !sent;) {
          const chunk = await reader.read().catch(() => null);
          if (!chunk || chunk.done) return close();
          rest += decoder.decode(chunk.value, { stream: true });
          // 收齊整個事件才轉送，AI 自己的 error 事件才不會漏出半段
          for (let end; (end = /\r?\n\r?\n/.exec(rest)); sent = true) {
            const cut = end.index + end[0].length, event = rest.slice(0, cut), data = parse(event);
            rest = rest.slice(cut);
            if (data.type === 'error') return close();
            learn(data.message?.usage);
            learn(data.usage);
            if (data.type === 'message_stop') complete = true;
            if (!texted && data.type === 'content_block_delta' && data.delta?.type === 'text_delta' && data.delta.text) {
              texted = true;
              quota.firstText(g).catch(() => {});
            }
            controller.enqueue(encoder.encode(event));
          }
        }
      },
      cancel: finish,
    }, { highWaterMark: 0 }); // 不預先讀：App 沒來拿的文字不算送出

    return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' } });
  },
});
