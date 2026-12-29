// 同意說明與條款的替身，約定見 CONTRACT.md「同意說明與條款」。還沒寫：現在和沒有這條路一樣，開場也不問。
import { ApiError } from '../contract.ts';
import type { Versions } from '../../test/contract/harness.ts';
import type { Db } from './db.ts';

export const agreementsOn = (_db: Db, _versions: Versions) => ({
  /** POST /v1/agreements，已經認過人。body 是還沒檢查的內容 */
  agree: async (_account: string, _body: Record<string, unknown>): Promise<void> => { throw new ApiError('not_found'); },
  /** 有沒有一筆兩個版本都是現行的。在寫場次的那一次 query 裡呼叫 */
  agreed: (_account: string): boolean => true,
});
