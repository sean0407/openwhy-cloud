// 檢查「內容不外洩」用的工具：獨特標記、攔下所有紀錄輸出、掃描
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

export const KEY = 'zqKEYvalueKx7NotReal0123456789';
/** 每種內容各一個標記。都是 8 的倍數長的英數字，所以放進圖片的 base64 也合法 */
export const MARKS = {
  question: 'zqQUESTIONmarkK7', answer: 'zqANSWERtextmkK7', thinking: 'zqTHINKINGmarkK7', json: 'zqJSONpartmarkK7',
  resume: 'zqRESUMEtextmkK7', screenshot: 'zqSCREENSHOTmkK7', schema: 'zqSCHEMAnamemkK7', history: 'zqHISTORYmarkmK7',
} as const;

/** 一個標記可能的樣子：原文、hex、三種對齊的 base64（去掉受前後位元組影響的頭尾） */
function shapes(mark: string): string[] {
  const base64 = [0, 1, 2].map((pad) => Buffer.concat([Buffer.alloc(pad), Buffer.from(mark)]).toString('base64').replace(/=+$/, '').slice(pad ? 4 : 0, -4));
  return [mark, Buffer.from(mark).toString('hex'), ...base64];
}

/** where 裡不可以有任何標記（預設全部標記加金鑰），不分大小寫 */
export function clean(where: string, text: string, marks: readonly string[] = [...Object.values(MARKS), KEY]) {
  const low = text.toLowerCase();
  for (const mark of marks) for (const s of shapes(mark)) assert.ok(!low.includes(s.toLowerCase()), `${where} 裡出現 ${mark}（寫成 ${s}）`);
}

const show = (a: unknown) => (typeof a === 'string' ? a : a instanceof Uint8Array ? Buffer.from(a).toString()
  : inspect(a, { depth: Infinity, maxStringLength: null, maxArrayLength: null, showHidden: false }));

/** 攔下 console 全部方法、stdout、stderr，和直接用全域 fetch 往外送的東西（例如錯誤回報） */
export function watchOutput() {
  const lines: string[] = [], calls: string[] = [], undo: (() => void)[] = [];
  const c = console as unknown as Record<string, unknown>;
  for (const name of Object.keys(console)) {
    const old = c[name];
    if (typeof old !== 'function') continue;
    c[name] = (...a: unknown[]) => { lines.push(a.map(show).join(' ')); };
    undo.push(() => { c[name] = old; });
  }
  for (const out of [process.stdout, process.stderr]) {
    const old = out.write;
    out.write = function (this: unknown, ...a: unknown[]) { lines.push(show(a[0])); return Reflect.apply(old, out, a); } as typeof out.write;
    undo.push(() => { out.write = old; });
  }
  const old = globalThis.fetch;
  globalThis.fetch = async (input) => { calls.push(String(input instanceof Request ? input.url : input)); throw new Error('檢查裡不可以連外'); };
  undo.push(() => { globalThis.fetch = old; });
  return { text: () => lines.join('\n'), outside: () => calls, restore: () => undo.forEach((f) => f()) };
}
