// 替身共用的狀態：假的資料庫（tables）和每個帳號的記憶體狀態（memory，對應 Durable Object）。
import { randomUUID } from 'node:crypto';
import { ApiError, DAY_UTC_OFFSET_MS, type AuditEntry, type Kind } from '../contract.ts';
import type { DbControl, Now } from '../../test/contract/harness.ts';

/** 一題 allow 過、還沒 settle：放行時間與預扣的金額 */
export type Reserved = { at: number; micros: number };
/** underway：在途的題，用請求編號找 */
export type Interview = { kind: Kind; startedAt: number; ended: boolean; charged: boolean; underway: Map<string, Reserved> };

export type Memory = {
  email: string;
  disabled: boolean;
  /** 登入中的裝置：family → access 的雜湊 → 到期時間 */
  devices: Map<string, Map<string, number>>;
  interviews: Map<string, Interview>;
  /** 最近放行的題目時間 */
  asked: number[];
  spend: DaySpend;
};
export type DaySpend = { day: string; micros: number };

export type Db = ReturnType<typeof makeDb>;

export const DAY_MS = 24 * 60 * 60 * 1000;
/** 台灣日期 */
export const dayOf = (ms: number) => new Date(ms + DAY_UTC_OFFSET_MS).toISOString().slice(0, 10);

export function makeDb(now: Now) {
  const tables = {
    accounts: new Map<string, { email: string; googleSub: string; disabledAt: number | null }>(),
    logins: [] as { account: string; refreshHash: string; family: string; createdAt: number; revokedAt: number | null }[],
    agreements: [] as { account: string; privacy: string; terms: string }[],
    interviews: [] as { account: string; id: string; kind: Kind; startedAt: number; endedAt: number | null; chargedAt: number | null }[],
    credits: [] as { account: string; delta: number; interview: string | null }[],
    spend: [] as { account: string; day: string; micros: number }[],
    audit: [] as AuditEntry[],
    deletedSpend: new Map<string, number>(),
  };
  const memory = new Map<string, Memory>();

  let mode: 'ok' | 'error' | 'hang' = 'ok', calls = 0;
  let gate: Promise<void> | undefined, release = () => {};
  const failed: (() => void)[] = [], running = new Set<Promise<void>>();

  /** work 不能是 async：一次做完，等同一個交易 */
  async function query<T>(work: () => T): Promise<T> {
    calls++;
    do await gate; while (mode === 'hang');
    if (mode === 'error') throw new ApiError('unavailable');
    return work();
  }

  /** 一定要做成的寫入：失敗就留著補做，不丟錯。寫的時候帳號已刪除就改做 gone。 */
  function write(account: string, work: () => void, gone = () => {}): Promise<void> {
    return attempt(() => (tables.accounts.has(account) ? work() : gone()));
  }

  function attempt(work: () => void): Promise<void> {
    const job: Promise<void> = query(work).catch(() => { failed.push(work); }).finally(() => { running.delete(job); });
    running.add(job);
    return job;
  }

  async function flush() {
    while (running.size) await Promise.all(running);
    for (const work of failed.splice(0)) void attempt(work);
    while (running.size) await Promise.all(running);
  }

  const control: DbControl = {
    mode(m) {
      if (m === mode) return;
      if (m === 'hang') gate = new Promise((ok) => { release = ok; });
      else { release(); gate = undefined; }
      mode = m;
      if (m === 'ok') void flush();
    },
    calls: () => calls,
  };

  /** 在 query 裡呼叫 */
  function createAccount(email: string, googleSub: string): string {
    const id = randomUUID();
    tables.accounts.set(id, { email, googleSub, disabledAt: null });
    memory.set(id, { email, disabled: false, devices: new Map(), interviews: new Map(), asked: [], spend: { day: '', micros: 0 } });
    return id;
  }

  /** 帳號刪除或停用生效的那一步要一起做的事；參數是那個帳號的 Google sub */
  const gone: ((googleSub: string) => void)[] = [];

  const keepSpend = (day: string, micros: number) => tables.deletedSpend.set(day, (tables.deletedSpend.get(day) ?? 0) + micros);

  /** ow.add_deleted_spend：只收今天與昨天（台灣日期）。在 query 裡呼叫。 */
  function addDeletedSpend(day: string, micros: number) {
    if (day !== dayOf(now()) && day !== dayOf(now() - DAY_MS)) throw new Error('只能記今天或昨天');
    keepSpend(day, micros);
  }

  const revokeLogins = (id: string) => { for (const l of tables.logins) if (l.account === id) l.revokedAt ??= now(); };

  // 管理指令只碰得到資料庫；記憶體要等 reload 才會跟上
  const dbDisable = (id: string) => query(() => {
    const row = tables.accounts.get(id);
    if (!row || row.disabledAt !== null) return;
    row.disabledAt = now();
    revokeLogins(id);
    tables.audit.push({ account: id, action: 'disable' });
  });
  const dbSignOut = (id: string) => query(() => {
    if (!tables.accounts.has(id)) return;
    revokeLogins(id);
    tables.audit.push({ account: id, action: 'admin' });
  });

  const reload = (id: string) => query(() => {
    const row = tables.accounts.get(id), m = memory.get(id);
    if (!m) return;
    if (!row) { memory.delete(id); return; }
    m.disabled = row.disabledAt !== null;
    if (m.disabled) for (const f of gone) f(row.googleSub);
    const live = new Set(tables.logins.filter((l) => l.account === id && l.revokedAt === null).map((l) => l.family));
    for (const family of m.devices.keys()) if (!live.has(family)) m.devices.delete(family);
  });

  async function disable(id: string) {
    await dbDisable(id);
    await reload(id);
  }

  const remove = (id: string) => query(() => {
    const row = tables.accounts.get(id);
    if (!row) return;
    tables.accounts.delete(id);
    memory.delete(id);
    for (const f of gone) f(row.googleSub);
    for (const s of tables.spend) if (s.account === id) keepSpend(s.day, s.micros);
    for (const name of ['logins', 'agreements', 'interviews', 'credits', 'spend', 'audit'] as const) {
      const rows: { account: string | null }[] = tables[name];
      rows.splice(0, rows.length, ...rows.filter((r) => r.account !== id));
    }
    tables.audit.push({ account: null, action: 'delete' });
  });

  const sum = (rows: number[]) => rows.reduce((a, b) => a + b, 0);
  return {
    tables, memory, query, write, flush, control, createAccount, addDeletedSpend, onGone: (f: (googleSub: string) => void) => { gone.push(f); }, dbDisable, dbSignOut, reload, disable, remove,
    left: (id: string) => sum(tables.credits.filter((c) => c.account === id).map((c) => c.delta)),
    spent: (id: string) => sum(tables.spend.filter((s) => s.account === id).map((s) => s.micros)),
    siteSpent: (day: string) => sum(tables.spend.filter((s) => s.day === day).map((s) => s.micros)) + (tables.deletedSpend.get(day) ?? 0),
    audit: async () => structuredClone(tables.audit),
  };
}
