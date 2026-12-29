import { ApiError, MAX_IMAGES, MAX_TEXT_BYTES, MAX_TOKENS, MESSAGE_FIELDS, MODELS, THINKING_TYPES, type Checked, type Kind } from '../contract.ts';
import type { MakeApp } from '../../test/contract/harness.ts';
import { agreementsOn } from './agreements.ts';
import { authOn } from './auth.ts';
import { makeDb } from './db.ts';
import { bearer, errorResponse, readObject, sameSecret } from './http.ts';
import { quotaOn } from './quota.ts';
import { isImageSource, makeRelay, measure } from './relay.ts';

const INTERVIEW = /^\/v1\/interviews\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(\/messages|\/end)?$/i;

const RELOAD = /^\/v1\/admin\/accounts\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/reload$/i;

/** 是物件，而且沒有清單以外的欄位。每一層都這樣查，巢狀的東西就藏不進來。 */
const only = (v: unknown, ...keys: string[]): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k));

const cacheOk = (v: unknown) => v === undefined || v === null || (only(v, 'type') && v.type === 'ephemeral');
const isText = (b: unknown) => only(b, 'type', 'text', 'cache_control') && b.type === 'text' && typeof b.text === 'string' && cacheOk(b.cache_control);
const isImage = (b: unknown) => only(b, 'type', 'source', 'cache_control') && b.type === 'image' && cacheOk(b.cache_control)
  && only(b.source, 'type', 'media_type', 'data') && isImageSource(b.source);
const optional = (v: unknown, type: 'string' | 'object') => v === undefined || (typeof v === type && v !== null);
const isThinking = (v: unknown) => only(v, 'type', 'display') && THINKING_TYPES.includes(v.type as string) && optional(v.display, 'string');
const isOutputConfig = (v: unknown) => only(v, 'effort', 'format') && optional(v.effort, 'string') && optional(v.format, 'object');
const isMessage = (m: unknown) => only(m, 'role', 'content') && typeof m.role === 'string'
  && (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.every((b) => isText(b) || isImage(b))));

function check(body: Record<string, unknown>, kind: Kind): Checked {
  const { max_tokens: max, system } = body;
  const ok = only(body, ...MESSAGE_FIELDS)
    && body.stream === true && MODELS.includes(body.model as string)
    && Number.isInteger(max) && (max as number) >= 1 && (max as number) <= MAX_TOKENS[kind]
    && Array.isArray(body.messages) && body.messages.every(isMessage)
    && (body.thinking === undefined || isThinking(body.thinking))
    && (body.output_config === undefined || isOutputConfig(body.output_config))
    && (system === undefined || typeof system === 'string' || (Array.isArray(system) && system.every(isText)));
  if (!ok) throw new ApiError('bad_request');
  const { textBytes, images } = measure(body as Checked);
  if (images > MAX_IMAGES) throw new ApiError('bad_request');
  if (textBytes > MAX_TEXT_BYTES) throw new ApiError('too_large');
  return body as Checked;
}

export const makeApp: MakeApp = async (o) => {
  const db = makeDb(o.now), login = authOn(db, o.now), { agree, agreed } = agreementsOn(db, o.versions), { quota, site, flush, held } = quotaOn(db, { ...o, agreed });
  await site.load();
  const relay = await makeRelay({ now: o.now, quota, fetch: o.fetch, apiKey: o.apiKey });

  async function route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url), { method } = request;
    if (pathname.startsWith('/v1/auth/')) return login.handle(request);

    const target = method === 'POST' && RELOAD.exec(pathname)?.[1];
    if (target) {
      if (!o.adminKey || !sameSecret(bearer(request), o.adminKey)) throw new ApiError('not_found');
      await login.auth.reload(target.toLowerCase());
      return new Response(null, { status: 204 });
    }

    const [, rawId, tail = ''] = INTERVIEW.exec(pathname) ?? [], id = rawId?.toLowerCase();
    const action = `${method} ${id ? `interview${tail}` : pathname}`;
    if (!['GET /v1/me', 'DELETE /v1/me', 'POST /v1/agreements', 'PUT interview', 'POST interview/messages', 'POST interview/end'].includes(action)) throw new ApiError('not_found');
    const me = await login.auth.identify(request);
    if (!me) throw new ApiError('signed_out');

    if (action === 'POST /v1/agreements') {
      await agree(me.id, await readObject(request));
      return new Response(null, { status: 204 });
    }
    if (!id) {
      if (method === 'GET') return Response.json({ ...me, interviews_left: await db.query(() => db.left(me.id)) });
      if ((await readObject(request)).confirm !== me.email) throw new ApiError('bad_request');
      await db.remove(me.id);
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT') {
      const { kind } = await readObject(request);
      if (typeof kind !== 'string' || !Object.hasOwn(MAX_TOKENS, kind)) throw new ApiError('bad_request');
      const { charged } = await quota.open(me, id, kind as Kind);
      return Response.json({ id, kind, state: 'open', charged });
    }
    if (tail === '/end') return Response.json({ id, state: 'ended', ...await quota.end(me, id) });
    const grant = await quota.grant(me, id);
    return relay.send(grant, check(await readObject(request), grant.kind), request.signal);
  }

  return {
    fetch: (request) => route(request).catch(errorResponse),
    approveGoogle: login.approveGoogle,
    addCredits: (account, delta) => db.query(() => {
      if (!db.tables.accounts.has(account)) throw new Error('沒有這個帳號');
      db.tables.credits.push({ account, delta, interview: null });
      db.tables.audit.push({ account, action: 'admin' });
    }),
    disable: db.disable, dbDisable: db.dbDisable,
    spent: async (account) => db.spent(account),
    audit: db.audit,
    dump: async () => JSON.stringify({ tables: db.tables, memory: db.memory, login: login.held, quota: held() }, (_, v) => (v instanceof Map || v instanceof Set ? [...v] : v)),
    // 測試的時鐘是假的，到期清理的計時器不會跟著走，在這裡一起做
    flush: async () => { login.sweep(); await flush(); },
    db: db.control,
  };
};
