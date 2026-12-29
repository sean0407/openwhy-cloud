// 一個帳號一個 Durable Object：場次、每日次數、個人費用上限、扣場。
//
// 兩條原則：
// 1. 記憶體的檢查和修改之間不能有 await；同一步就把儲存的寫入全部送出，當機時不會只寫一半。
// 2. 扣場和費用先記進待辦（outbox）再去寫資料庫、送全站；沒做完的由鬧鐘補。
// 儲存和鬧鐘跟登入模組共用：這裡的鍵都以 q: 開頭；鬧鐘只能提早，不延後也不刪，沒事時空響一次就好。
import type postgres from 'postgres';
import {
  CALL_MS, costMicros, INTERVIEW_MS, MAX_OPEN_INTERVIEWS, MAX_OPEN_PREP, PRACTICE_PER_DAY, PREP_PER_DAY, QUESTION_WINDOW_MS, QUESTIONS_PER_WINDOW,
  SPEND_PER_ACCOUNT_DAY_MICROS, type Grant, type Kind, type Usage,
} from '../contract.ts';
import {
  ATTEMPTS_PER_WINDOW, DAY_MS, DB_WAIT_MS, dayOf, dayStart, dueDay, INTERVIEWS_PER_DAY, KEEP_INTERVIEW_MS, makeLane, no, ok, RETRY_MAX_MS, RETRY_MS, SITE_WAIT_MS, transact, upTo, USER_WAIT_MS, within,
  type AccountObject, type Bill, type Common, type Reply, type SiteObject, type State,
} from './common.ts';

type Interview = { kind: Kind; startedAt: number; ended: boolean; charged: boolean };
/** 一題 allow 過、還沒 settle。day＝放行時是哪一天 */
type Call = { interview: string; at: number; micros: number; day: string };
/** 結算過的題。paid＝到期時照預扣記了多少，晚到的結算還能補差額；正常結算的沒有 */
type Settled = { at: number; paid?: number };
/** 最近放行的題目時間，和今天的費用 */
type Meter = { asked: number[]; day: string; micros: number };
/** 待辦。late＝占用已經放掉才要扣的；xid＝上次寫費用的交易編號，用來查那次到底存了沒 */
type Task =
  | { do: 'charge'; interview: string; late: boolean }
  | { do: 'end'; interview: string; at: number }
  | { do: 'spend'; micros: number; day: string; xid?: string }
  | { do: 'site'; bill: Bill };

/** 結算過的題記多久，用來擋重送 */
const REMEMBER_MS = 2 * DAY_MS;
const codeOf = (e: unknown) => (e as { code?: unknown } | null)?.code;
/** 只和這一件有關的錯（資料、約束、權限），不影響後面的；其他的是連不上、逾時、太忙 */
const onlyThisOne = (e: unknown) => /^(22|23|42|P0)...$/.test(String(codeOf(e)));
const FOREIGN_KEY = '23503';
const PER_DAY: Record<Kind, number> = { interview: INTERVIEWS_PER_DAY, practice: PRACTICE_PER_DAY, prep: PREP_PER_DAY };

/** 看不懂的用量回 null */
function costOf(u: Usage): number | null {
  if (![u.input, u.output, u.cacheRead, u.cacheWrite].every((n) => Number.isFinite(n) && n >= 0)) return null;
  try {
    const micros = costMicros(u.model, u);
    return Number.isSafeInteger(micros) ? micros : null;
  } catch { return null; }
}

/** inForce＝說明與條款現行的版本，開新的一場要同意過；沒給就不問 */
export function makeAccount({ id: account, store, sql, now, site, perAccountMicros = SPEND_PER_ACCOUNT_DAY_MICROS, inForce }:
  Common & { id: string; site: object; perAccountMicros?: number; inForce?: { privacy: string; terms: string } }): AccountObject {
  const siteObject = site as SiteObject;

  // ── 記憶體，都有存一份在儲存裡 ──
  let state: State = 'active', salt = '';
  let meter: Meter = { asked: [], day: '', micros: 0 };
  const interviews = new Map<string, Interview>(), calls = new Map<string, Call>(), settled = new Map<string, Settled>(), outbox = new Map<string, Task>();
  let seq = 0, failures = 0, booting: Promise<void> | undefined;
  /** 最近嘗試的時間，被拒的也算；只在記憶體，免得被拒的也要寫儲存 */
  let attempts: number[] = [];

  const boot = () => booting ??= (async () => {
    const all = await store.list<unknown>({ prefix: 'q:' });
    const under = <T>(prefix: string, into: Map<string, T>) => { for (const [k, v] of all) if (k.startsWith(prefix)) into.set(k.slice(prefix.length), v as T); };
    under('q:i:', interviews);
    under('q:c:', calls);
    under('q:o:', outbox);
    const times = new Map<string, Settled>();
    under('q:s:', times);
    for (const [k, at] of [...times].sort((a, b) => a[1].at - b[1].at)) settled.set(k, at);
    seq = Math.max(0, ...[...outbox.keys()].map(Number));
    state = (all.get('q:state') as State | undefined) ?? 'active';
    meter = (all.get('q:meter') as Meter | undefined) ?? meter;
    // 全站那邊的題號用這個開頭：不同帳號不會撞，刪除後也看不出是誰
    salt = (all.get('q:salt') as string | undefined) ?? crypto.randomUUID();
    if (!all.has('q:salt')) await store.put('q:salt', salt);
    // 官方只保證一般寫入一起存好，沒提鬧鐘：待辦存了、鬧鐘沒設到時在這裡補
    arm(await store.getAlarm());
  })().catch((e: unknown) => { booting = undefined; throw e; });

  let saving: Promise<void> = Promise.resolve();
  const save = (work: Promise<unknown>) => { saving = Promise.all([saving, work]).then(() => {}); };
  const saveInterview = (id: string, i: Interview) => save(store.put(`q:i:${id}`, i));

  // ── 判斷 ──
  const isOld = (i: Interview) => now() >= i.startedAt + INTERVIEW_MS + KEEP_INTERVIEW_MS;
  const isOpen = (i: Interview) => !i.ended && now() < i.startedAt + INTERVIEW_MS;
  const underway = () => [...calls.values()].filter((c) => now() < c.at + CALL_MS);
  const isUnderway = (id: string) => underway().some((c) => c.interview === id);
  const grantOf = (id: string, i: Interview): Grant => ({ interview: id, account, kind: i.kind, expiresAt: i.startedAt + INTERVIEW_MS });
  function lookup(id: string): Reply<Interview> {
    if (state !== 'active') return no('signed_out');
    const i = interviews.get(id);
    if (!i) return no('not_found');
    return isOpen(i) ? ok(i) : no('conflict');
  }

  // ── 待辦與鬧鐘 ──
  /**
   * 有待辦或在途的題就確定鬧鐘夠早。current＝這一步開始前讀到的鬧鐘；
   * 和待辦、在途的題同一步送出，才不會有事沒做完卻沒有鬧鐘。
   */
  function arm(current: number | null) {
    const at = Math.min(outbox.size ? now() + Math.min(RETRY_MS * 2 ** failures, RETRY_MAX_MS) : Infinity, ...[...calls.values()].map((c) => c.at + CALL_MS));
    if (at < (current ?? Infinity)) save(store.setAlarm(at));
  }
  function enqueue(task: Task) {
    const key = String(++seq).padStart(12, '0'); // 補零，儲存列出來才照先後
    outbox.set(key, task);
    save(store.put(`q:o:${key}`, task));
  }
  function finish(key: string) {
    if (outbox.delete(key)) save(store.delete(`q:o:${key}`));
  }

  /** 交易裡先拿這個帳號的鎖：搬機器時新舊兩個物件可能同時在跑，只有資料庫擋得住 */
  const locked = <T>(body: (tx: postgres.TransactionSql) => Promise<T>) => transact(sql, account, async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`quota:${account}`}, 0))`;
    return body(tx);
  });
  const balance = async (tx: postgres.TransactionSql) => Number((await tx`select coalesce(sum(delta), 0) as n from ow.credits where account_id = ${account}`)[0]!.n);
  /** 還沒扣、但占著場數的 interview 有幾場（不算 except）：開著的、有題在途的、扣了還沒寫進資料庫的 */
  async function held(tx: postgres.TransactionSql, except = ''): Promise<number> {
    const busyIds = () => new Set([...underway().map((c) => c.interview), ...[...outbox.values()].flatMap((t) => (t.do === 'charge' && !t.late ? [t.interview] : []))]);
    const rows = await tx`
      select i.id from ow.interviews i
      where i.account_id = ${account} and i.kind = 'interview'
        and ((i.ended_at is null and i.started_at > ${new Date(now() - INTERVIEW_MS)}) or i.id = any(string_to_array(${[...busyIds()].join(',')}, ',')::uuid[]))
        and not exists (select 1 from ow.credits c where c.account_id = i.account_id and c.interview_id = i.id)`;
    const busy = busyIds();
    // 結束時間可能還沒寫進資料庫，以這裡的為準
    return rows.filter((r) => r.id !== except && (busy.has(r.id as string) || !interviews.get(r.id as string)?.ended)).length;
  }

  /** 做一件資料庫的待辦；扣場時回傳扣了沒有 */
  const perform = (key: string, task: Exclude<Task, { do: 'site' }>) => locked(async (tx): Promise<boolean | void> => {
    // 拿到鎖才看：前一次逾時的、或另一個物件，可能已經做完了
    const latest = await store.get<Task>(`q:o:${key}`);
    if (!latest) return;
    const exists = (await tx`select 1 from ow.accounts where id = ${account}`).length > 0;

    if (task.do === 'spend') {
      const xid = latest.do === 'spend' ? latest.xid : undefined;
      if (xid) {
        // 上次提交時斷線：直接問資料庫那個交易的結果。太舊查不到就再記一次，寧可多算
        const [last] = await tx`select case when ${xid}::text::xid8 < pg_snapshot_xmax(pg_current_snapshot()) then pg_xact_status(${xid}::text::xid8) end as status`;
        if (last!.status === 'committed') return;
      }
      if (exists) {
        await tx`insert into ow.spend as s (account_id, day, micros, updated_at) values (${account}, ${task.day}::text::date, ${task.micros}, ${new Date(now())})
          on conflict (account_id, day) do update set micros = s.micros + excluded.micros, updated_at = excluded.updated_at`;
      } else if (task.day >= dayOf(now() - DAY_MS)) {
        await tx`select ow.add_deleted_spend(${task.day}::text::date, ${task.micros})`;
      } else return; // 資料庫只收今天與昨天的，更早的補不進去
      const [mine] = await tx`select pg_current_xact_id()::text as xid`;
      await store.put(`q:o:${key}`, { ...task, xid: mine!.xid as string });
      return;
    }

    if (!exists) return; // 帳號已刪除，不用再做
    if (task.do === 'end') {
      await tx`update ow.interviews set ended_at = ${new Date(task.at)} where account_id = ${account} and id = ${task.interview} and ended_at is null`;
      return;
    }
    if ((await tx`select 1 from ow.credits where account_id = ${account} and interview_id = ${task.interview}`).length) return true;
    // 占用已經放掉的，那一場的額度可能給了別場，要扣掉別場占的還夠才扣
    if (await balance(tx) - (task.late ? await held(tx, task.interview) : 0) < 1) return false;
    // 先寫場次帳再改場次，和刪除帳號的順序一致
    await tx`insert into ow.credits (account_id, delta, interview_id) values (${account}, -1, ${task.interview})`;
    await tx`update ow.interviews set charged_at = ${new Date(now())} where account_id = ${account} and id = ${task.interview}`;
    await tx`insert into ow.audit (account_id, action) values (${account}, 'charge')`;
    return true;
  });

  async function writeAll() {
    for (const [key, task] of [...outbox]) {
      if (task.do === 'site' || !outbox.has(key)) continue;
      try {
        const attempt = () => within(DB_WAIT_MS, perform(key, task));
        // 外鍵擋下＝寫到一半帳號剛好被刪除，馬上重做就會走「已刪除」那條路
        const charged = await attempt().catch((e: unknown) => { if (codeOf(e) === FOREIGN_KEY) return attempt(); throw e; });
        const i = task.do === 'charge' && typeof charged === 'boolean' ? interviews.get(task.interview) : undefined;
        if (i) { i.charged = charged as boolean; saveInterview((task as { interview: string }).interview, i); }
        finish(key);
      } catch (e) {
        if (!onlyThisOne(e)) return; // 後面的也不用試，留給鬧鐘
      }
    }
  }
  async function deliverAll() {
    const batch = [...outbox].flatMap(([key, t]) => (t.do === 'site' ? [{ key, bill: t.bill }] : []));
    if (!batch.length) return;
    try {
      if ((await within(SITE_WAIT_MS, siteObject.settle(batch.map((b) => b.bill)))).ok) for (const { key } of batch) finish(key);
    } catch { /* 還連不上，留著補送 */ }
  }

  const database = makeLane(), delivery = makeLane();
  /** 已經有一輪在排隊、還沒開始，就搭那一輪 */
  function shared(lane: ReturnType<typeof makeLane>, job: () => Promise<void>) {
    let queued: Promise<void> | undefined;
    return () => queued ??= lane(() => { queued = undefined; return job(); });
  }
  const write = shared(database, writeAll), deliver = shared(delivery, deliverAll);

  /** 把待辦做一輪；沒做完的留給鬧鐘 */
  async function work() {
    await saving;
    if (!outbox.size) return;
    await Promise.all([write(), deliver()]);
    failures = outbox.size ? Math.min(failures + 1, 10) : 0;
    arm(await store.getAlarm());
    await saving;
  }

  // ── 費用 ──
  /** 換日就歸零；只往前走，時鐘倒退時留在較晚那天 */
  function roll() {
    const day = dayOf(now());
    if (day > meter.day) Object.assign(meter, { day, micros: 0 });
  }
  /** 一題結束：記費用，放掉全站的預扣。先 roll 過 */
  function record(key: string, micros: number, day: string) {
    if (day >= meter.day) meter.micros += micros; // 昨天才到期的不占今天
    save(store.put('q:meter', meter));
    if (micros) enqueue({ do: 'spend', micros, day });
    enqueue({ do: 'site', bill: { key: `${salt}:${key}`, micros, day } });
  }
  function close(key: string, how: Settled) {
    settled.set(key, how);
    save(store.put(`q:s:${key}`, how));
    if (calls.delete(key)) save(store.delete(`q:c:${key}`));
  }
  /** 換日；10 分鐘沒結算的題照預扣記成費用，算在到期那天 */
  function catchUp() {
    roll();
    for (const [key, c] of calls) {
      if (now() < c.at + CALL_MS) continue;
      close(key, { at: now(), paid: c.micros });
      record(key, c.micros, dueDay(c.at, c.day));
    }
  }
  /** 清掉不再需要的紀錄 */
  function tidy() {
    for (const [id, i] of interviews) if (isOld(i)) { interviews.delete(id); save(store.delete(`q:i:${id}`)); }
    for (const [key, { at }] of settled) {
      if (now() - at < REMEMBER_MS) break;
      settled.delete(key);
      save(store.delete(`q:s:${key}`));
    }
  }

  /** 扣場，只算一次。不看是否已結束：文字已經出去了，不然問完馬上結束就不用扣 */
  function charge(id: string) {
    const i = interviews.get(id);
    if (!i || i.kind !== 'interview' || i.charged) return;
    if ([...outbox.values()].some((t) => t.do === 'charge' && t.interview === id)) return;
    const late = !isOpen(i) && !isUnderway(id);
    if (!late) { i.charged = true; saveInterview(id, i); } // 位子還占著，一定扣得到；晚到的要問過資料庫才知道
    enqueue({ do: 'charge', interview: id, late });
  }

  // ── 從資料庫接回場次 ──
  async function find(tx: postgres.TransactionSql, id: string): Promise<Interview | null> {
    const [row] = await tx`select kind, started_at, ended_at, charged_at from ow.interviews where account_id = ${account} and id = ${id}`;
    return row ? { kind: row.kind as Kind, startedAt: (row.started_at as Date).getTime(), ended: row.ended_at !== null, charged: row.charged_at !== null } : null;
  }
  /** 記進物件，已經有的以物件的為準。太舊的不再存回來 */
  function adopt(id: string, row: Interview): Interview {
    const i = interviews.get(id) ?? row;
    if (!interviews.has(id) && !isOld(i)) { interviews.set(id, i); saveInterview(id, i); }
    return i;
  }
  /** 排隊、拿鎖做一個交易；連排隊一起算，最多等到 by，過了就不再開始；做完才過的也退回，免得對方收到 503、場次卻占著位子 */
  const query = <T>(by: number, body: (tx: postgres.TransactionSql) => Promise<Reply<T>>): Promise<Reply<T>> => {
    const left = () => { const ms = by - Date.now(); if (ms <= 0) throw new Error('timed out'); return ms; };
    return within(by - Date.now(), database(async () => within(left(), locked(async (tx) => { left(); const r = await body(tx); left(); return r; }))))
      .catch((e: unknown) => no(codeOf(e) === FOREIGN_KEY ? 'signed_out' : 'unavailable')); // 外鍵擋下＝帳號剛好被刪除
  };
  /** 60 秒內滿了就回還要等幾秒 */
  const waitFor = (times: number[], limit: number) => (times.length < limit ? 0 : Math.min(60, Math.max(1, Math.ceil((times[0]! + QUESTION_WINDOW_MS - now()) / 1000))));

  return {
    async open(id, kind, by = Date.now() + USER_WAIT_MS) {
      await boot();
      if (state !== 'active') return no('signed_out');
      const row = await query(by, async (tx): Promise<Reply<Interview>> => {
        const [owner] = await tx`select disabled_at from ow.accounts where id = ${account}`;
        // 剛停用或刪除、這裡還沒收到通知時，資料庫說了算
        if (!owner || owner.disabled_at) return no('signed_out');
        const old = await find(tx, id); // 也可能是上次寫好了、但回覆遺失的
        if (old) return ok(old);
        // 兩個版本要在同一筆；問不到就整個失敗，不能當成同意過
        if (inForce && !(await tx`select 1 from ow.agreements where account_id = ${account} and privacy = ${inForce.privacy} and terms = ${inForce.terms}`).length) return no('agreement_required');
        const at = now(), rows = await tx`select id, kind from ow.interviews where account_id = ${account} and ended_at is null and started_at > ${new Date(at - INTERVIEW_MS)}`;
        const open = rows.filter((r) => !interviews.get(r.id as string)?.ended && (r.kind === 'prep') === (kind === 'prep')).length;
        if (open >= (kind === 'prep' ? MAX_OPEN_PREP : MAX_OPEN_INTERVIEWS)) return no('conflict');
        if (kind === 'interview' && await balance(tx) - await held(tx) < 1) return no('no_interviews_left');
        const from = dayStart(at);
        const [used] = await tx`select count(*) as n from ow.interviews where account_id = ${account} and kind = ${kind}
          and started_at >= ${new Date(from)} and started_at < ${new Date(from + DAY_MS)}`;
        if (Number(used!.n) >= PER_DAY[kind]) return no('daily_limit');
        await tx`insert into ow.interviews (id, account_id, kind, started_at) values (${id}, ${account}, ${kind}, ${new Date(at)})`;
        return ok({ kind, startedAt: at, ended: false, charged: false });
      });
      if (!row.ok) return row;
      if (state !== 'active') return no('signed_out');
      const i = adopt(id, row.value);
      await saving;
      if (i.kind !== kind || !isOpen(i)) return no('conflict');
      return ok({ grant: grantOf(id, i), charged: i.charged });
    },

    async grant(id) {
      await boot();
      const found = lookup(id);
      return found.ok ? ok(grantOf(id, found.value)) : found;
    },

    async allow(id, kind, call, reserve, by = Date.now() + USER_WAIT_MS) {
      await boot();
      const current = await store.getAlarm(), found = lookup(id), key = `${id}:${call}`;
      if (!found.ok) return found;
      if (found.value.kind !== kind || calls.has(key) || settled.has(key)) return no('conflict');
      if (!Number.isFinite(reserve) || reserve < 0) return no('bad_request');
      const micros = Math.ceil(reserve), at = now(), recent = (t: number) => t > at - QUESTION_WINDOW_MS;
      attempts = attempts.filter(recent);
      const tooMany = waitFor(attempts, ATTEMPTS_PER_WINDOW);
      if (tooMany) return no('too_fast', tooMany);
      attempts.push(at);
      catchUp();
      arm(current); // 下面被拒的話，剛到期的題也要有鬧鐘
      const reserved = [...calls.values()].reduce((sum, c) => sum + c.micros, 0);
      if (meter.micros + reserved + micros > perAccountMicros) return no('spend_limit');
      meter.asked = meter.asked.filter(recent);
      const wait = waitFor(meter.asked, QUESTIONS_PER_WINDOW);
      if (wait) return no('too_fast', wait);

      // 先占住再問全站：等待時同一帳號的別題才看得到這一筆
      meter.asked.push(at);
      calls.set(key, { interview: id, at, micros, day: meter.day });
      save(store.put('q:meter', meter));
      save(store.put(`q:c:${key}`, calls.get(key)));
      arm(current);
      await saving;
      let answer: Reply<null> | undefined;
      try { answer = await within(by - Date.now(), siteObject.reserve(`${salt}:${key}`, micros)); } catch { /* 不知道那邊占了沒有 */ }
      const later = await store.getAlarm();
      if (answer?.ok && state === 'active' && Date.now() < by) return ok(null); // 過了時限，那邊已經不等了

      // 沒放行：不留這一題的紀錄
      if (calls.delete(key)) save(store.delete(`q:c:${key}`));
      const mine = meter.asked.indexOf(at);
      if (mine >= 0) meter.asked.splice(mine, 1);
      save(store.put('q:meter', meter));
      // 那邊可能占住了：放掉。剛剛才失敗，不馬上送，跟著下一次或鬧鐘
      if (!answer || answer.ok) enqueue({ do: 'site', bill: { key: `${salt}:${key}`, micros: 0, day: dayOf(at) } });
      arm(later);
      await saving;
      if (state !== 'active') return no('signed_out');
      return answer && !answer.ok ? answer : no('unavailable');
    },

    async firstText(id) {
      await boot();
      const current = await store.getAlarm();
      charge(id);
      arm(current);
      await work();
    },

    async settle(id, call, usage, texted) {
      await boot();
      const current = await store.getAlarm(), key = `${id}:${call}`;
      catchUp();
      const running = calls.get(key), old = settled.get(key);
      // 沒放行過的題什麼都不做
      if (running || old) {
        // 先扣再放掉占用，同一步做完：不然空檔裡又能開一場
        if (texted) charge(id);
        const cost = usage && costOf(usage);
        if (running) {
          close(key, { at: now() });
          record(key, usage ? cost ?? running.micros : 0, meter.day); // 用量看不懂就照預扣記，不能變成免費
        } else if (old!.paid !== undefined) {
          // 到期時已經照預扣記過：只補多出來的，也只補一次
          close(key, { at: old!.at });
          if (cost && cost > old!.paid) record(`${key}+`, cost - old!.paid, meter.day);
        }
      }
      arm(current);
      await work();
    },

    async end(id, by = Date.now() + USER_WAIT_MS) {
      await boot();
      if (state !== 'active') return no('signed_out');
      let i = interviews.get(id);
      if (!i) {
        // 開場的回覆遺失過，或已經清掉的舊場次
        const row = await query(by, async (tx) => ok(await find(tx, id)));
        if (!row.ok) return row;
        if (!row.value) return no('not_found');
        if (state !== 'active') return no('signed_out');
        i = adopt(id, row.value);
      }
      const current = await store.getAlarm();
      if (!i.ended) {
        i.ended = true;
        if (interviews.has(id)) saveInterview(id, i);
        enqueue({ do: 'end', interview: id, at: now() });
        arm(current);
        await saving;
        await upTo(by, work()); // 已經記進待辦，寫得慢也算結束
      }
      return ok({ charged: i.charged });
    },

    async setState(next) {
      await boot();
      if (state === 'deleted') return;
      state = next;
      save(store.put('q:state', next));
      if (next === 'deleted') {
        // 只留還沒記完的費用、在途的預扣和擋重送的題號，都沒有帳號編號
        for (const id of interviews.keys()) save(store.delete(`q:i:${id}`));
        interviews.clear();
        for (const [key, t] of outbox) if (t.do === 'charge' || t.do === 'end') finish(key);
      }
      await saving;
    },

    async flush(by = Infinity) {
      await boot();
      const current = await store.getAlarm();
      catchUp();
      tidy();
      arm(current);
      await upTo(by, work());
      return ![...outbox.values()].some((t) => t.do === 'charge');
    },
  };
}
