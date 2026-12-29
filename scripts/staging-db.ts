// 準備測試環境的資料庫，把後端要的密鑰交給 wrangler。值只在管線裡經過，不印在畫面、不寫檔案。用法見 STAGING.md：
//   npx neon connection-string … | node scripts/staging-db.ts | npx wrangler secret bulk --env staging
// 照順序補上還沒套用的 db/*.sql；每次執行都換掉 ow_app 的密碼與管理密鑰，所以中途失敗整行重跑就好。
// 只開放 ow_app 登入。ow_admin、ow_ops 用不到；ow_pay 等要測付款再開。
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import postgres from 'postgres';

const folder = new URL('../db/', import.meta.url);
/** 每一份建立的表，有就是套用過了。加新的 SQL 檔時在這裡加一行 */
const MADE: Record<string, string> = { '0001_core.sql': 'ow.accounts', '0002_pay.sql': 'ow.pay_state', '0003_ops.sql': 'ow.ops_log', '0004_agreements.sql': 'ow.agreements' };
const password = () => randomBytes(24).toString('hex');

/** 給 Worker 用的連線字串：這個角色、連線池的主機、一定加密，不帶 Workers 做不到的 channel_binding */
export function workerUrl(owner: string, role: string, pass: string): string {
  const u = new URL(owner);
  u.username = role;
  u.password = pass;
  if (u.hostname.endsWith('.neon.tech')) {
    u.hostname = u.hostname.replace(/^([^.]+?)(-pooler)?\./, '$1-pooler.');
    u.search = '?sslmode=require';
  }
  return u.href;
}

/** owner：資料庫擁有者的連線字串，不經過連線池。added：這次套用了哪幾份；first：這次才建好資料表 */
export async function prepare(owner: string): Promise<{ first: boolean; added: string[]; app: string }> {
  const sql = postgres(owner, { max: 1, onnotice: () => {} });
  try {
    const app = password();
    const added = await sql.begin(async (tx) => {
      const added: string[] = [];
      for (const file of readdirSync(folder).filter((f) => f.endsWith('.sql')).sort()) {
        if (!MADE[file]) throw { code: `不知道 ${file} 套用過沒有，要先在這個腳本的 MADE 加一行` };
        if ((await tx`select to_regclass(${MADE[file]}) is not null as there`)[0]!.there) continue;
        await tx.unsafe(readFileSync(new URL(file, folder), 'utf8'));
        added.push(file);
      }
      await tx.unsafe(`alter role ow_app login password '${app}'`);
      return added;
    });
    return { first: added.includes('0001_core.sql'), added, app: workerUrl(owner, 'ow_app', app) };
  } finally { await sql.end({ timeout: 5 }); }
}

if (import.meta.main) {
  if (process.stdout.isTTY || process.stdin.isTTY) {
    console.error('這裡會輸出密鑰，只能接在管線中間：… | node scripts/staging-db.ts | npx wrangler secret bulk --env staging');
    process.exit(1);
  }
  try {
    const owner = (await text(process.stdin)).trim(), host = URL.canParse(owner) ? new URL(owner).hostname : '';
    if (!host.endsWith('.neon.tech') || host.includes('-pooler.')) throw { code: '要 Neon 擁有者的連線字串，不經過連線池' };
    const { first, added, app } = await prepare(owner);
    process.stdout.write(JSON.stringify({
      DATABASE_URL: app, ADMIN_KEY: password(), ANTHROPIC_API_KEY: 'fake-staging-has-no-key',
      // 第一次先放假的，Worker 才部署得上去；真的之後用 wrangler secret put 設定，重跑不會蓋掉
      ...(first && { GOOGLE_CLIENT_ID: 'not-set-yet', GOOGLE_CLIENT_SECRET: 'not-set-yet' }),
    }));
    console.error(`${added.length ? `套用了 ${added.join('、')}` : '資料表本來就齊，只換了密碼'}。密鑰已交給下一個指令。`);
  } catch (e) {
    console.error('沒有完成：', (e as { code?: string }).code ?? (e as Error).name); // 原文可能有連線字串
    process.exit(1);
  }
}
