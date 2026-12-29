// 同意說明與條款的檢查共用，接在 test/join/kit.ts 的世界上。規則見 CONTRACT.md「同意說明與條款」。寫功能的人不能改 test/agreements。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ERRORS } from '../../src/contract.ts';
import { IN_FORCE, VERSIONS } from '../contract/signin.ts';
import { check as joined, isCode, type Person, type Setup, type World } from '../join/kit.ts';

export const KINDS = ['interview', 'practice', 'prep'] as const;
/** 認得、但不是現行的那一組 */
export const OLD = { privacy: VERSIONS.privacy[0]!, terms: VERSIONS.terms[0]! };
/** 檢查的時鐘離真的時間很遠，才看得出記的是資料庫自己的時間 */
export const check = (name: string, f: (w: World) => Promise<void>, setup: Setup = {}) => joined(`同意｜${name}`, f, { at: '2031-03-03T02:00:00Z', ...setup });

export const agree = (w: World, p: Person, body: unknown = IN_FORCE) => w.api('POST', '/v1/agreements', p.t, body);
/** 要成功的：204、沒有內容 */
export async function agrees(w: World, p: Person, body: unknown = IN_FORCE) {
  const r = await agree(w, p, body);
  assert.deepEqual([r.status, r.text], [204, '']);
}
export const put = (w: World, p: Person, kind: string = 'practice', id: string = randomUUID()) => w.api('PUT', `/v1/interviews/${id}`, p.t, { kind });
export type Reply = Awaited<ReturnType<typeof put>>;
export function mustAgree(r: Reply) {
  isCode(r, 403, 'agreement_required');
  assert.deepEqual(r.body, { error: { code: 'agreement_required', message: '請先在 App 閱讀並同意最新的隱私權告知與服務條款。' } });
  assert.equal(ERRORS.agreement_required.message, r.body.error.message);
}
/** 記了什麼，照先後。時間用文字，才比得出微秒 */
export async function kept(w: World, p?: Person) {
  assert.ok((await w.root`select to_regclass('ow.agreements') is not null as yes`)[0]!.yes, '還沒有 db/0004_agreements.sql');
  return [...await w.root`select account_id, privacy, terms, created_at::text as at, abs(extract(epoch from clock_timestamp() - created_at)) < 60 as just from ow.agreements ${p ? w.root`where account_id = ${p.id}` : w.root``} order by created_at`];
}
export const pairs = async (w: World, p: Person) => (await kept(w, p)).map(({ privacy, terms }) => ({ privacy, terms }));
/** 這個人在資料庫與帳號物件裡留下的場次與場次帳 */
export const traces = async (w: World, p: Person) => ({
  interviews: (await w.root`select id from ow.interviews where account_id = ${p.id}`).length,
  credits: Number((await w.root`select count(*) as n from ow.credits where account_id = ${p.id}`)[0]!.n),
  object: [...w.objects.at('ACCOUNTS', p.id).data.keys()].filter((k) => k.startsWith('q:i:')).length,
});
/** 部署：換設定，物件全部重開 */
export function deploy(w: World, v: { privacy: readonly string[]; terms: readonly string[] }) {
  Object.assign(w.env, { PRIVACY_VERSIONS: v.privacy.join(','), TERMS_VERSIONS: v.terms.join(',') });
  for (const x of [...v.privacy, ...v.terms]) w.secrets.add(x);
  w.objects.restart();
}
export const MOST = 8000;
/** 收到要求後 8 秒內要有回覆 */
export async function timed<T>(what: string, work: Promise<T>): Promise<T> {
  const t = Date.now(), v = await work;
  assert.ok(Date.now() - t < MOST, `${what}等了 ${Date.now() - t} 毫秒`);
  return v;
}

// ── 資料庫的檔案 ──
const folder = new URL('../../db/', import.meta.url);
export const FILE = '0004_agreements.sql', BEFORE = ['0001_core.sql', '0002_pay.sql', '0003_ops.sql'];
export const sqlFile = (name: string) => readFile(new URL(name, folder), 'utf8').catch(() => assert.fail(`還沒有 db/${name}`));
/** 和正式環境一樣，由不是超級使用者的擁有者在一個交易裡執行 */
export const asBoss = (w: World, sql: string) => w.root.begin(async (x) => { await x`set local role ow_boss`; await x.unsafe(sql); });
/** 平常沒有人刪得掉，只有檢查這樣清：關掉觸發器 */
export const wipe = (w: World) => w.root.begin(async (x) => { await x`set local session_replication_role = replica`; await x`delete from ow.agreements`; });
export const undo = async (w: World) => asBoss(w, await sqlFile(`rollback/${FILE}`));
