import { randomUUID } from 'node:crypto';
import { ApiError, costMicros, ESTIMATE_BYTES_PER_TOKEN, ESTIMATE_IMAGE_TOKENS, IMAGE_MEDIA_TYPES, PRICES, SEND_MS, STREAM_ERROR, type Checked, type Usage } from '../contract.ts';
import type { MakeRelay } from '../../test/contract/harness.ts';

type AiUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
type AiEvent = { type?: string; message?: { usage?: AiUsage }; usage?: AiUsage; delta?: { type?: string; text?: string; thinking?: string; partial_json?: string } };
type Source = { type?: unknown; media_type?: unknown; data?: unknown };
type Block = { type?: string; source?: Source } | null;

function parse(event: string): AiEvent {
  if (/^event: ?error\r?$/m.test(event)) return { type: 'error' };
  const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
  try { return (JSON.parse(data) as AiEvent | null) ?? {}; } catch { return {}; }
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** 收的圖片：列出的型別，而且真的是 base64 */
export const isImageSource = (s: Source | undefined): s is { type: 'base64'; media_type: string; data: string } =>
  s?.type === 'base64' && IMAGE_MEDIA_TYPES.includes(s.media_type as string)
  && typeof s.data === 'string' && s.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s.data);

/** 實際要送的內容、扣掉圖片 base64 後的位元組數、圖片張數。圖片只會在 messages 的內容區塊裡，別處長得像的照文字算。 */
export function measure(body: Checked) {
  const sent = JSON.stringify(body);
  const images = (body.messages as ({ content?: unknown } | null)[])
    .flatMap((m) => (Array.isArray(m?.content) ? (m.content as Block[]) : [])).filter((b) => b?.type === 'image');
  const base64 = images.reduce((n, b) => n + (isImageSource(b?.source) ? b.source.data.length : 0), 0);
  return { sent, textBytes: bytes(sent) - base64, images: images.length };
}

/** 一題最多花多少：輸入全算最貴的快取寫入。atMost 是輸入 token 的上界（一個位元組最多一個 token），可能跨過長文門檻就先用長文單價。 */
function mostMicros(model: string, input: number, atMost: number, output: number): number {
  const base = PRICES[model]!, p = base.long && atMost >= base.long.from ? base.long : base;
  const n = (price: number) => Math.round(price * 1000); // 和 costMicros 一樣先放大成整數，避免浮點誤差
  return Math.ceil((input * n(p.cacheWrite) + output * n(p.output)) / 1000);
}

export const makeRelay: MakeRelay = async ({ quota, fetch, apiKey }) => ({
  async send(g, body, signal) {
    const { sent, textBytes, images } = measure(body), call = randomUUID();
    const estimated = Math.ceil(textBytes / ESTIMATE_BYTES_PER_TOKEN) + images * ESTIMATE_IMAGE_TOKENS;
    const usage: Usage = { model: body.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, micros: 0 };

    try {
      await quota.allow(g, call, mostMicros(body.model, estimated, textBytes + images * ESTIMATE_IMAGE_TOKENS, body.max_tokens));
      if (signal.aborted) throw new ApiError('ai_failed');
    } catch (e) {
      quota.settle(g, call, null, false).catch(() => {}); // 還沒送出，不記費用
      throw e;
    }

    const stop = new AbortController(), abort = () => stop.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, SEND_MS);
    timer.unref?.();
    let inputKnown = false, outputKnown = false, complete = false, received = 0, texted = false, settled = false;
    /** 每次送出都剛好 settle 一次；refused＝AI 明確拒絕，不記費用，但仍要告訴 quota 這一題結束了 */
    const settle = (refused = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (!inputKnown) usage.input = estimated;
      // 只封頂估算的部分，AI 回報的照收
      if (!complete || !outputKnown) usage.output = Math.max(usage.output, Math.min(body.max_tokens, Math.ceil(received / ESTIMATE_BYTES_PER_TOKEN)));
      usage.micros = costMicros(usage.model, usage);
      quota.settle(g, call, refused ? null : { ...usage }, texted).catch(() => {});
    };

    const ask = async () => fetch(new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: sent,
      signal: stop.signal,
    }));
    const answer = await ask().catch(() => null); // 原始錯誤可能帶金鑰或題目，不往外傳
    if (!answer?.ok || !answer.body) { abort(); settle(answer?.ok === false); throw new ApiError('ai_failed'); }

    const reader = answer.body.getReader(), decoder = new TextDecoder('utf-8', { ignoreBOM: true }), encoder = new TextEncoder();
    let rest = '';

    const learn = (u: AiUsage = {}) => {
      usage.input = u.input_tokens ?? usage.input;
      usage.output = u.output_tokens ?? usage.output;
      usage.cacheRead = u.cache_read_input_tokens ?? usage.cacheRead;
      usage.cacheWrite = u.cache_creation_input_tokens ?? usage.cacheWrite;
    };
    /** 正常結束、出錯、斷線都走這裡，只算一次 */
    const finish = () => {
      abort();
      reader.cancel().catch(() => {});
      settle();
    };
    if (stop.signal.aborted) finish(); else stop.signal.addEventListener('abort', finish, { once: true });

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const close = () => {
          if (!complete) controller.enqueue(encoder.encode(STREAM_ERROR));
          finish();
          controller.close();
        };
        for (let passed = false; !passed;) {
          const chunk = await reader.read().catch(() => null);
          if (!chunk || chunk.done) return close();
          rest += decoder.decode(chunk.value, { stream: true });
          // 收齊整個事件才轉送，AI 自己的 error 事件才不會漏出半段
          for (let end; (end = /\r?\n\r?\n/.exec(rest)); passed = true) {
            const cut = end.index + end[0].length, event = rest.slice(0, cut), data = parse(event);
            rest = rest.slice(cut);
            if (data.type === 'error') return close();
            learn(data.message?.usage);
            learn(data.usage);
            inputKnown ||= data.message?.usage?.input_tokens != null;
            outputKnown ||= data.usage?.output_tokens != null;
            received += bytes(data.delta?.text ?? data.delta?.thinking ?? data.delta?.partial_json ?? '');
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
