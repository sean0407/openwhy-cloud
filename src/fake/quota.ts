import { randomUUID } from 'node:crypto';
import {
  ApiError, INTERVIEW_MS, MAX_OPEN_INTERVIEWS, MAX_OPEN_PREP, PRACTICE_PER_DAY, PREP_PER_DAY, QUESTION_WINDOW_MS, QUESTIONS_PER_WINDOW,
  SPEND_GLOBAL_DAY_MICROS, SPEND_PER_ACCOUNT_DAY_MICROS, type Account, type Grant, type Quota,
} from '../contract.ts';
import type { MakeQuota, QuotaOptions } from '../../test/contract/harness.ts';
import { dayOf, makeDb, type DaySpend, type Db, type Interview } from './db.ts';

export function quotaOn(db: Db, { now, perAccountMicros = SPEND_PER_ACCOUNT_DAY_MICROS, globalMicros = SPEND_GLOBAL_DAY_MICROS }: QuotaOptions) {
  const site: DaySpend = { day: '', micros: 0 };

  const isOpen = (i: Interview) => !i.ended && now() < i.startedAt + INTERVIEW_MS;
  const today = (s: DaySpend) => (s.day === dayOf(now()) ? s.micros : 0);
  const add = (s: DaySpend, micros: number) => { s.micros = today(s) + micros; s.day = dayOf(now()); };
  const grantOf = (account: string, id: string, i: Interview): Grant => ({ interview: id, account, kind: i.kind, expiresAt: i.startedAt + INTERVIEW_MS });

  function active(account: string) {
    const m = db.memory.get(account);
    if (!m || m.disabled) throw new ApiError('signed_out');
    return m;
  }

  /** 開著的場次的核准，只查記憶體；不是自己的、不存在回 404，已結束回 409 */
  function find(account: string, id: string): Grant {
    const i = active(account).interviews.get(id);
    if (!i) throw new ApiError('not_found');
    if (!isOpen(i)) throw new ApiError('conflict');
    return grantOf(account, id, i);
  }

  const quota: Quota = {
    async open(a, id, kind) {
      active(a.id);
      return db.query(() => {
        const { interviews } = active(a.id), old = interviews.get(id);
        if (old) {
          if (old.kind !== kind || !isOpen(old)) throw new ApiError('conflict');
          return { grant: grantOf(a.id, id, old), charged: old.charged };
        }
        const all = [...interviews.values()], open = all.filter(isOpen);
        const prep = open.filter((i) => i.kind === 'prep').length;
        if (kind === 'prep' ? prep >= MAX_OPEN_PREP : open.length - prep >= MAX_OPEN_INTERVIEWS) throw new ApiError('conflict');
        if (kind === 'interview') {
          // 已經扣了但還沒寫進場次帳的，結束後也要繼續占著
          const paid = new Set(db.tables.credits.filter((c) => c.account === a.id).map((c) => c.interview));
          const held = [...interviews].filter(([key, i]) => i.kind === 'interview' && !paid.has(key) && (i.charged || isOpen(i))).length;
          if (db.left(a.id) - held < 1) throw new ApiError('no_interviews_left');
        } else {
          const used = all.filter((i) => i.kind === kind && dayOf(i.startedAt) === dayOf(now())).length;
          if (used >= (kind === 'prep' ? PREP_PER_DAY : PRACTICE_PER_DAY)) throw new ApiError('no_interviews_left');
        }
        const made: Interview = { kind, startedAt: now(), ended: false, charged: false };
        interviews.set(id, made);
        db.tables.interviews.push({ account: a.id, id, kind, startedAt: made.startedAt, endedAt: null, chargedAt: null });
        return { grant: grantOf(a.id, id, made), charged: false };
      });
    },

    async allow(g) {
      const m = active(g.account);
      if (find(g.account, g.interview).kind !== g.kind) throw new ApiError('conflict');
      if (today(m.spend) >= perAccountMicros || today(site) >= globalMicros) throw new ApiError('spend_limit');
      m.asked = m.asked.filter((t) => t > now() - QUESTION_WINDOW_MS);
      if (m.asked.length >= QUESTIONS_PER_WINDOW) {
        throw new ApiError('too_fast', undefined, Math.ceil((m.asked[0]! + QUESTION_WINDOW_MS - now()) / 1000));
      }
      m.asked.push(now());
    },

    async firstText(g) {
      const i = db.memory.get(g.account)?.interviews.get(g.interview);
      // 不看是否已結束：文字已經出去了，不然問完馬上結束就不用扣
      if (!i || i.kind !== 'interview' || i.charged) return;
      i.charged = true;
      await db.write(g.account, () => {
        db.tables.credits.push({ account: g.account, delta: -1, interview: g.interview });
        db.tables.interviews.find((r) => r.account === g.account && r.id === g.interview)!.chargedAt = now();
        db.tables.audit.push({ account: g.account, action: 'charge' });
      });
    },

    async settle(g, { micros }) {
      const day = dayOf(now()), m = db.memory.get(g.account);
      add(site, micros);
      if (!m) return;
      add(m.spend, micros);
      await db.write(g.account, () => {
        const row = db.tables.spend.find((s) => s.account === g.account && s.day === day);
        if (row) row.micros += micros; else db.tables.spend.push({ account: g.account, day, micros });
      });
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

  return { quota, find, site };
}

export const makeQuota: MakeQuota = async (o) => {
  const db = makeDb(o.now), { quota } = quotaOn(db, o);
  return {
    quota,
    async account({ credits = 0 } = {}): Promise<Account> {
      const name = randomUUID(), email = `${name}@example.com`, id = db.createAccount(email, name);
      if (credits) db.tables.credits.push({ account: id, delta: credits, interview: null });
      return { id, email };
    },
    left: async (a) => db.left(a.id),
    spent: async (a) => db.spent(a.id),
    disable: db.disable, audit: db.audit, flush: db.flush, db: db.control,
  };
};
