// 一題的用量：從 SSE 事件裡記下 AI 回報的數字，缺的往高估
import { costMicros, ESTIMATE_BYTES_PER_TOKEN, ESTIMATE_IMAGE_TOKENS, PRICES, type Usage } from '../contract.ts';
import type { Measured } from './check.ts';

type AiUsage = { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown } | null;
type AiEvent = { type?: string; message?: { usage?: AiUsage } | null; usage?: AiUsage; delta?: { type?: string; text?: unknown; thinking?: unknown; partial_json?: unknown } | null };

export function parseEvent(event: string): AiEvent {
  if (/^event: ?error\r?$/m.test(event)) return { type: 'error' };
  const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
  try { return (JSON.parse(data) as AiEvent | null) ?? {}; } catch { return {}; }
}

export const isText = ({ type, delta }: AiEvent) => type === 'content_block_delta' && delta?.type === 'text_delta' && !!delta.text;

const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const bytes = (v: unknown) => (typeof v === 'string' ? new TextEncoder().encode(v).length : 0);

export function makeMeter(model: string, maxTokens: number, { textBytes, images }: Measured) {
  const estimated = Math.ceil(textBytes / ESTIMATE_BYTES_PER_TOKEN) + images * ESTIMATE_IMAGE_TOKENS;
  let input: number | undefined, output = 0, cacheRead = 0, cacheWrite = 0, received = 0, outputFinal = false, complete = false;

  const learn = (u: AiUsage | undefined) => {
    input = count(u?.input_tokens) ?? input;
    output = count(u?.output_tokens) ?? output;
    cacheRead = count(u?.cache_read_input_tokens) ?? cacheRead;
    cacheWrite = count(u?.cache_creation_input_tokens) ?? cacheWrite;
  };

  return {
    /** 收到 message_stop，AI 已經說完 */
    complete: () => complete,
    /** 這一題最多花多少：輸入全算最貴的快取寫入。一個位元組最多一個 token，可能跨過長文門檻就先用長文單價。 */
    most() {
      const base = PRICES[model]!, p = base.long && textBytes + images * ESTIMATE_IMAGE_TOKENS >= base.long.from ? base.long : base;
      const n = (price: number) => Math.round(price * 1000); // 和 costMicros 一樣先放大成整數，避免浮點誤差
      return Math.ceil((estimated * n(p.cacheWrite) + maxTokens * n(p.output)) / 1000);
    },
    see({ type, message, usage, delta }: AiEvent) {
      learn(message?.usage);
      learn(usage); // message_delta 的數字是累計，直接取代
      if (count(usage?.output_tokens) !== undefined) outputFinal = true;
      received += bytes(delta?.text) + bytes(delta?.thinking) + bytes(delta?.partial_json);
      if (type === 'message_stop') complete = true;
    },
    usage(): Usage {
      const u = { input: input ?? estimated, output, cacheRead, cacheWrite };
      // 只封頂估算的部分，AI 回報的照收
      if (!complete || !outputFinal) u.output = Math.max(output, Math.min(maxTokens, Math.ceil(received / ESTIMATE_BYTES_PER_TOKEN)));
      return { model, ...u, micros: costMicros(model, u) };
    },
  };
}
