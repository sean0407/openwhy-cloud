import { ApiError, MAX_TOKENS, MESSAGE_FIELDS, MODELS, type Checked, type Kind } from '../contract.ts';
import type { MakeApp } from '../../test/contract/harness.ts';
import { authOn } from './auth.ts';
import { makeDb } from './db.ts';
import { errorResponse, readObject } from './http.ts';
import { quotaOn } from './quota.ts';
import { makeRelay } from './relay.ts';

const INTERVIEW = /^\/v1\/interviews\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(\/messages|\/end)?$/i;

function check(body: Record<string, unknown>, kind: Kind): Checked {
  const max = body.max_tokens;
  const ok = Object.keys(body).every((k) => (MESSAGE_FIELDS as readonly string[]).includes(k))
    && body.stream === true && MODELS.includes(body.model as string) && Array.isArray(body.messages)
    && Number.isInteger(max) && (max as number) >= 1 && (max as number) <= MAX_TOKENS[kind];
  if (!ok) throw new ApiError('bad_request');
  return body as Checked;
}

export const makeApp: MakeApp = async (o) => {
  const db = makeDb(o.now), login = authOn(db, o.now), { quota, held } = quotaOn(db, o);
  const relay = await makeRelay({ now: o.now, quota, fetch: o.fetch, apiKey: o.apiKey });

  async function route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url), { method } = request;
    if (pathname.startsWith('/v1/auth/')) return login.handle(request);

    const [, rawId, tail = ''] = INTERVIEW.exec(pathname) ?? [], id = rawId?.toLowerCase();
    const action = `${method} ${id ? `interview${tail}` : pathname}`;
    if (!['GET /v1/me', 'DELETE /v1/me', 'PUT interview', 'POST interview/messages', 'POST interview/end'].includes(action)) throw new ApiError('not_found');
    const me = await login.auth.identify(request);
    if (!me) throw new ApiError('signed_out');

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
    disable: db.disable,
    spent: async (account) => db.spent(account),
    audit: db.audit,
    dump: async () => JSON.stringify({ tables: db.tables, memory: db.memory, login: login.held, quota: held }, (_, v) => (v instanceof Map || v instanceof Set ? [...v] : v)),
    flush: db.flush,
    db: db.control,
  };
};
