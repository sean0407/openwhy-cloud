// 同意說明與條款的替身，約定見 CONTRACT.md「同意說明與條款」。
import { ApiError } from '../contract.ts';
import type { Versions } from '../../test/contract/harness.ts';
import type { Db } from './db.ts';

export const agreementsOn = (db: Db, versions: Versions) => {
  const has = (account: string, privacy: unknown, terms: unknown) => db.tables.agreements.some((a) => a.account === account && a.privacy === privacy && a.terms === terms);
  return {
    /** POST /v1/agreements，已經認過人。body 是還沒檢查的內容 */
    async agree(account: string, body: Record<string, unknown>): Promise<void> {
      const { privacy, terms } = body as Record<string, string>;
      if (Object.keys(body).length !== 2 || !versions.privacy.includes(privacy!) || !versions.terms.includes(terms!)) throw new ApiError('bad_request');
      await db.query(() => {
        if (!db.tables.accounts.has(account)) throw new ApiError('signed_out');
        if (!has(account, privacy, terms)) db.tables.agreements.push({ account, privacy: privacy!, terms: terms! });
      });
    },
    /** 有沒有一筆兩個版本都是現行的。在寫場次的那一次 query 裡呼叫 */
    agreed: (account: string): boolean => has(account, versions.privacy.at(-1), versions.terms.at(-1)),
  };
};
