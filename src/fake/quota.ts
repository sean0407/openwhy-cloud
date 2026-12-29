import { createHash, randomUUID } from 'node:crypto';
import {
  ApiError, CALL_MS, costMicros, INTERVIEW_MS, MAX_OPEN_INTERVIEWS, MAX_OPEN_PREP, PRACTICE_PER_DAY, PREP_PER_DAY, PRICES, QUESTION_WINDOW_MS, QUESTIONS_PER_WINDOW,
  SPEND_GLOBAL_DAY_MICROS, SPEND_PER_ACCOUNT_DAY_MICROS, type Account, type Grant, type Quota, type Usage,
} from '../contract.ts';
import type { MakeQuota, QuotaOptions } from '../../test/contract/harness.ts';
import { DAY_MS, dayOf, makeDb, type DaySpend, type Db, type Interview } from './db.ts';
import { makeSite, reservedIn } from './site.ts';

/** 每個帳號每天（台灣時間）最多開幾場 interview */
const INTERVIEWS_PER_DAY = 20;
/** 同一帳號任意 60 秒內最多嘗試幾題，被拒的也算 */
const ATTEMPTS_PER_WINDOW = 120;

/** 看不懂的用量回 null */
function costOf(u: Usage): number | null {
  if (![u.input, u.output, u.cacheRead, u.cacheWrite].every((n) => Number.isFinite(n) && n >= 0) || !Object.hasOwn(PRICES, u.model)) return null;
  return costMicros(u.model, u);
}

export function quotaOn(db: Db, { now, perAccountMicros = SPEND_PER_ACCOUNT_DAY_MICROS, globalMicros = SPEND_GLOBAL_DAY_MICROS, agreed }: QuotaOptions) {
  /** 還沒送到全站那邊的 settle；written＝費用已經寫進資料庫 */
  const outbox = new Map<string, { micros: number; day: string; written: boolean }>();
  // 日期只往前走
  let latest = 0;
  const forward = () => (latest = Math.max(latest, now()));
  const site = makeSite(db, forward, globalMicros, {
    counted: () => [...outbox].filter(([, o]) => o.written).map(([key]) => key),
    ready: () => deliver(),
  });
  function deliver() {
    for (const [key, o] of outbox) {
      try { site.settle(key, o.micros, o.day); } catch { return; } // 還連不上，留著下次補送
      outbox.delete(key);
    }
  }
  async function flush() {
    expire();
    await db.flush();
    await site.load();
    deliver();
  }

  /** 放行過、還沒結算的題；帳號刪除後也要留著。record 把費用記到那個帳號 */
  const calls = new Map<string, { at: number; micros: number; record(key: string, micros: number, day: string): Promise<void>; release(): void }>();
  /** 結算過的題 → 到期時已經照預扣記了多少（正常結算的是 null） */
  const settled = new Map<string, number | null>();
  /** 每個帳號最近嘗試的時間 */
  const attempts = new WeakMap<object, number[]>();
  /** 用雜湊：帳號刪除後還要擋重送，但不能留下帳號 id */
  const keyOf = (g: Grant, call: string) => createHash('sha256').update(JSON.stringify([g.account, g.interview, call])).digest('base64url');

  const spentToday = (s: DaySpend) => (s.day >= dayOf(now()) ? s.micros : 0);

  /** 記一筆費用：帳號今天的累計、全站、資料庫 */
  async function record(account: string, key: string, micros: number, day: string) {
    const sending = { micros, day, written: false }, m = db.memory.get(account);
    outbox.set(key, sending);
    deliver();
    if (!micros) return;
    if (m && day >= m.spend.day) Object.assign(m.spend, { day, micros: (day === m.spend.day ? m.spend.micros : 0) + micros });
    await db.write(account, () => {
      sending.written = true;
      const row = db.tables.spend.find((s) => s.account === account && s.day === day);
      if (row) row.micros += micros; else db.tables.spend.push({ account, day, micros });
    }, () => {
      sending.written = true;
      // 拖過昨天的資料庫不收，也不影響任何一天的上限，不再補做
      if (day >= dayOf(now() - DAY_MS)) db.addDeletedSpend(day, micros);
    });
  }
  /** 10 分鐘沒結算的題：照預扣記成費用 */
  function expire() {
    for (const [key, c] of calls) {
      if (now() < c.at + CALL_MS) continue;
      calls.delete(key);
      settled.set(key, c.micros);
      c.release();
      void c.record(key, c.micros, dayOf(c.at + CALL_MS));
    }
  }

  const isOpen = (i: Interview) => !i.ended && now() < i.startedAt + INTERVIEW_MS;
  const isUnderway = (i: Interview) => [...i.underway.values()].some((r) => now() < r.at + CALL_MS);
  const grantOf = (account: string, id: string, i: Interview): Grant => ({ interview: id, account, kind: i.kind, expiresAt: i.startedAt + INTERVIEW_MS });

  function active(account: string) {
    const m = db.memory.get(account);
    if (!m || m.disabled) throw new ApiError('signed_out');
    return m;
  }

  function opened(account: string, id: string): Interview {
    const i = active(account).interviews.get(id);
    if (!i) throw new ApiError('not_found');
    if (!isOpen(i)) throw new ApiError('conflict');
    return i;
  }

  /** 還能再用幾場。在 query 裡呼叫。 */
  function free(account: string) {
    // 結束後仍占著的有兩種：扣了但還沒寫進場次帳、還有請求在途（可能會扣）
    const paid = new Set(db.tables.credits.filter((c) => c.account === account).map((c) => c.interview));
    const held = [...db.memory.get(account)!.interviews].filter(([key, i]) => i.kind === 'interview' && !paid.has(key) && (i.charged || isOpen(i) || isUnderway(i))).length;
    return db.left(account) - held;
  }

  /** 扣場，只算一次。還占著的在第一個 await 之前就在記憶體裡扣好，呼叫端不必等。 */
  async function charge(g: Grant) {
    const i = db.memory.get(g.account)?.interviews.get(g.interview);
    // 不看是否已結束：文字已經出去了，不然問完馬上結束就不用扣
    if (!i || i.kind !== 'interview' || i.charged) return;
    // 占用已經釋放的，那一場的額度可能已經給了別場：要在同一個交易裡看還夠不夠，不夠就不扣
    const late = !isOpen(i) && !isUnderway(i);
    if (!late) i.charged = true;
    await db.write(g.account, () => {
      if (late) {
        if (i.charged || free(g.account) < 1) return;
        i.charged = true;
      }
      db.tables.credits.push({ account: g.account, delta: -1, interview: g.interview });
      db.tables.interviews.find((r) => r.account === g.account && r.id === g.interview)!.chargedAt = now();
      db.tables.audit.push({ account: g.account, action: 'charge' });
    });
  }

  const quota: Quota = {
    async open(a, id, kind) {
      active(a.id);
      return db.query(() => {
        const { interviews } = active(a.id), old = interviews.get(id);
        // 剛停用、記憶體還沒 reload 時，資料庫說了算
        if (db.tables.accounts.get(a.id)!.disabledAt !== null) throw new ApiError('signed_out');
        if (old) {
          if (old.kind !== kind || !isOpen(old)) throw new ApiError('conflict');
          return { grant: grantOf(a.id, id, old), charged: old.charged };
        }
        if (agreed && !agreed(a.id)) throw new ApiError('agreement_required');
        const all = [...interviews.values()], open = all.filter(isOpen);
        const prep = open.filter((i) => i.kind === 'prep').length;
        if (kind === 'prep' ? prep >= MAX_OPEN_PREP : open.length - prep >= MAX_OPEN_INTERVIEWS) throw new ApiError('conflict');
        const used = all.filter((i) => i.kind === kind && dayOf(i.startedAt) === dayOf(now())).length;
        // 沒有餘額的先說：等到明天也沒用
        if (kind === 'interview' && free(a.id) < 1) throw new ApiError('no_interviews_left');
        if (used >= { interview: INTERVIEWS_PER_DAY, practice: PRACTICE_PER_DAY, prep: PREP_PER_DAY }[kind]) throw new ApiError('daily_limit');
        const made: Interview = { kind, startedAt: now(), ended: false, charged: false, underway: new Map() };
        interviews.set(id, made);
        db.tables.interviews.push({ account: a.id, id, kind, startedAt: made.startedAt, endedAt: null, chargedAt: null });
        return { grant: grantOf(a.id, id, made), charged: false };
      });
    },

    async grant(a, id) {
      return grantOf(a.id, id, opened(a.id, id));
    },

    async allow(g, call, reserve) {
      const m = active(g.account), i = opened(g.account, g.interview);
      if (i.kind !== g.kind) throw new ApiError('conflict');
      if (!(reserve >= 0)) throw new Error('reserve 要是 0 以上的數字');
      expire();
      const tried = (attempts.get(m) ?? []).filter((t) => t > now() - QUESTION_WINDOW_MS);
      if (tried.length >= ATTEMPTS_PER_WINDOW) throw new ApiError('too_fast', undefined, Math.ceil((tried[0]! + QUESTION_WINDOW_MS - now()) / 1000));
      attempts.set(m, [...tried, now()]);
      const underway = [...m.interviews.values()].flatMap((x) => [...x.underway.values()]);
      if (spentToday(m.spend) + reservedIn(underway, now()) + reserve > perAccountMicros) throw new ApiError('spend_limit');
      m.asked = m.asked.filter((t) => t > now() - QUESTION_WINDOW_MS);
      if (m.asked.length >= QUESTIONS_PER_WINDOW) {
        throw new ApiError('too_fast', undefined, Math.ceil((m.asked[0]! + QUESTION_WINDOW_MS - now()) / 1000));
      }
      // 先占住再問全站：等待時同一帳號的別題才看得到這一筆
      const at = now(), key = keyOf(g, call);
      m.asked.push(at);
      i.underway.set(call, { at, micros: reserve });
      calls.set(key, { at, micros: reserve, record: (k, micros, day) => record(g.account, k, micros, day), release: () => { i.underway.delete(call); } });
      try { await site.reserve(key, reserve); } catch (e) {
        calls.delete(key);
        i.underway.delete(call);
        m.asked.splice(m.asked.indexOf(at), 1);
        throw e;
      }
    },

    firstText: charge,

    async settle(g, call, usage, texted) {
      expire();
      const key = keyOf(g, call), running = calls.get(key), kept = settled.get(key);
      // 沒放行過的題：什麼都不做，也不留紀錄
      if (!running && kept === undefined) return;
      // 先扣再釋放占用，中間不能有 await：不然空檔裡又能開一場
      const charging = texted ? charge(g) : undefined;
      const micros = usage ? costOf(usage) ?? running?.micros ?? 0 : 0;
      const m = db.memory.get(g.account), today = dayOf(now()), day = m && m.spend.day > today ? m.spend.day : today;
      if (running) {
        settled.set(key, null);
        calls.delete(key);
        running.release();
        await Promise.all([charging, record(g.account, key, micros, day)]);
      } else {
        // 到期時已經照預扣記過：實際比較多才補差額，也只補一次
        settled.set(key, null);
        await Promise.all([charging, typeof kept === 'number' && micros > kept ? record(g.account, `${key}+`, micros - kept, day) : undefined]);
      }
    },

    async end(a, id) {
      const i = active(a.id).interviews.get(id);
      if (!i) throw new ApiError('not_found');
      if (!i.ended) {
        i.ended = true;
        await db.write(a.id, () => { db.tables.interviews.find((r) => r.account === a.id && r.id === id)!.endedAt = now(); });
      }
      return { charged: i.charged };
    },
  };

  return { quota, site, flush, held: () => ({ site: site.held(), calls, settled, outbox }) };
}

export const makeQuota: MakeQuota = async (o) => {
  const db = makeDb(o.now), { quota, site, flush } = quotaOn(db, o);
  await site.load();
  return {
    quota,
    async account({ credits = 0 } = {}): Promise<Account> {
      const name = randomUUID(), email = `${name}@example.com`, id = db.createAccount(email, name);
      if (credits) db.tables.credits.push({ account: id, delta: credits, interview: null });
      return { id, email };
    },
    left: async (a) => db.left(a.id),
    spent: async (a) => db.spent(a.id),
    siteSpent: async () => db.siteSpent(dayOf(o.now())),
    siteDown: site.setDown, siteRestart: site.restart, siteReset: site.reset,
    disable: db.disable, remove: db.remove, audit: db.audit, flush, db: db.control,
  };
};
