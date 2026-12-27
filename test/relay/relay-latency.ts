// 量「經後端」與「直接呼叫」的第一個字時間。會呼叫真的 AI、會花錢，所以不在 npm test 裡，要自己跑：
//   ANTHROPIC_API_KEY=… OPENWHY_URL=https://… OPENWHY_ACCESS=… node test/relay/relay-latency.ts --spend [--bodies 檔案.json]
// 兩邊用同一批內容、同一台電腦與網路，交錯各跑一次；誰先跑每題輪流，快取與網路起伏才不會偏向一邊。
// --bodies：messages 內容的 JSON 陣列（至少 100 個）；沒給就用虛構的短題。不印出內容、金鑰與憑證。
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { QUESTIONS_PER_WINDOW, QUESTION_WINDOW_MS } from '../../src/contract.ts';

export const MIN_QUESTIONS = 100;
/** 兩題之間至少隔多久，才不會被 too_fast 擋下 */
export const GAP_MS = Math.ceil(QUESTION_WINDOW_MS / QUESTIONS_PER_WINDOW) + 200;

type Send = (request: Request) => Promise<Response>;
/** 一題兩邊各花幾毫秒；null＝那一邊失敗 */
export type Pair = { relay: number | null; direct: number | null };

/** 最近排名法：第 p 百分位是排序後第 ceil(p% × n) 個，一定是真的量到的值 */
export function percentile(values: readonly number[], p: number): number {
  if (!values.length || !(p > 0 && p <= 100)) throw new Error('要有數值，百分位在 0（不含）到 100');
  return values.toSorted((a, b) => a - b)[Math.ceil((p / 100) * values.length) - 1]!;
}

export function median(values: readonly number[]): number {
  const half = percentile(values, 50);
  return values.length % 2 ? half : (half + values.toSorted((a, b) => a - b)[values.length / 2]!) / 2;
}

/** 只比兩邊都成功的題。後端失敗比直接呼叫多也算沒過，免得慢到逾時的題被丟掉反而好看。 */
export function summarize(pairs: readonly Pair[]) {
  const both = pairs.filter((p): p is { relay: number; direct: number } => p.relay !== null && p.direct !== null);
  const side = (name: 'relay' | 'direct') => {
    const ms = both.map((p) => p[name]);
    return { median: ms.length ? median(ms) : null, p95: ms.length ? percentile(ms, 95) : null, failed: pairs.filter((p) => p[name] === null).length };
  };
  const relay = side('relay'), direct = side('direct'), enough = both.length >= MIN_QUESTIONS;
  const passed = enough && relay.failed <= direct.failed && relay.median! <= direct.median! && relay.p95! <= direct.p95!;
  return { compared: both.length, enough, relay, direct, passed };
}

/** 從送出到第一個有字的 text_delta 幾毫秒；收到就取消，不等整個回答。失敗回 null。 */
export async function firstTextMs(send: Send, request: Request, now: () => number = () => performance.now()): Promise<number | null> {
  const began = now();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const res = await send(request);
    reader = res.body?.getReader();
    if (!res.ok || !reader) return null;
    const decoder = new TextDecoder();
    for (let rest = ''; ;) {
      const { done, value } = await reader.read();
      if (done) return null;
      rest += decoder.decode(value, { stream: true });
      for (let end; (end = rest.indexOf('\n\n')) >= 0; rest = rest.slice(end + 2)) {
        const data = rest.slice(0, end).split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? 'null';
        const event = JSON.parse(data) as { type?: string; delta?: { type?: string; text?: string } } | null;
        if (event?.type === 'error') return null;
        if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) return now() - began;
      }
    }
  } catch { return null; } finally { reader?.cancel().catch(() => {}); }
}

export type Sides = { relay: (body: string) => Request; direct: (body: string) => Request };

export async function measure(bodies: readonly string[], sides: Sides, o: { send?: Send; now?: () => number; pause?: () => Promise<unknown> } = {}): Promise<Pair[]> {
  const send = o.send ?? ((r) => fetch(r)), pairs: Pair[] = [];
  for (const [i, body] of bodies.entries()) {
    const pair: Pair = { relay: null, direct: null };
    for (const side of i % 2 ? ['direct', 'relay'] as const : ['relay', 'direct'] as const) pair[side] = await firstTextMs(send, sides[side](body), o.now);
    pairs.push(pair);
    if (i < bodies.length - 1) await o.pause?.();
  }
  return pairs;
}

/** 虛構的題目，每題不同 */
export const sampleBodies = (n: number) => Array.from({ length: n }, (_, i) => JSON.stringify({
  model: 'claude-sonnet-5-6', max_tokens: 64, stream: true, thinking: { type: 'disabled' },
  system: '你在幫一位虛構的應徵者練習面試。用一句話回答。',
  messages: [{ role: 'user', content: `第 ${i + 1} 題：請用一句話介紹虛構專案「範例 ${i + 1}」。` }],
}));

async function main() {
  const { ANTHROPIC_API_KEY: key, OPENWHY_URL: url, OPENWHY_ACCESS: access } = process.env;
  if (!process.argv.includes('--spend')) throw new Error('這會呼叫真的 AI 並花錢；確定要跑再加 --spend');
  if (!key || !url || !access) throw new Error('要有 ANTHROPIC_API_KEY、OPENWHY_URL、OPENWHY_ACCESS');
  if (new URL(url).protocol !== 'https:') throw new Error('OPENWHY_URL 要是 https');
  const at = process.argv.indexOf('--bodies');
  const bodies = at < 0 ? sampleBodies(MIN_QUESTIONS + 10) : (JSON.parse(await readFile(process.argv[at + 1]!, 'utf8')) as unknown[]).map((b) => JSON.stringify(b));
  if (bodies.length < MIN_QUESTIONS) throw new Error(`至少要 ${MIN_QUESTIONS} 題`);

  // practice 不扣場
  const interview = new URL(`/v1/interviews/${randomUUID()}`, url).href, login = { authorization: `Bearer ${access}`, 'content-type': 'application/json' };
  const opened = await fetch(interview, { method: 'PUT', headers: login, body: JSON.stringify({ kind: 'practice' }) });
  if (!opened.ok) throw new Error(`開場失敗：${opened.status}`);
  try {
    const sides: Sides = {
      relay: (body) => new Request(`${interview}/messages`, { method: 'POST', headers: login, body }),
      direct: (body) => new Request('https://api.anthropic.com/v1/messages', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body }),
    };
    const pause = () => wait(GAP_MS);
    await measure(bodies.slice(0, 1), sides); // 先連線一次，不計入
    await pause();
    const result = summarize(await measure(bodies, sides, { pause }));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.passed ? 0 : 1;
  } finally { await fetch(`${interview}/end`, { method: 'POST', headers: login }).catch(() => {}); }
}

if (import.meta.main) await main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : '失敗'); process.exitCode = 2; });
