// 真的 quota 模組和替身通過同一套約定
import { after, before } from 'node:test';
import { quotaContract } from '../contract/suites/quota.ts';
import { openPostgres } from './quota-kit.ts';

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => { pg = await openPostgres(); }, { timeout: 60_000 });
after(() => pg?.close());

quotaContract((o) => pg.make(o));
