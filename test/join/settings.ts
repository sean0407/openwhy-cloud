// 讀 wrangler.jsonc：用 wrangler 自己的讀法，格式不對會丟錯。JOIN_WRANGLER：換成別的檔案，看檢查抓不抓得到
import { experimental_readRawConfig, unstable_readConfig, type Unstable_RawConfig } from 'wrangler';
import { fileURLToPath } from 'node:url';

export const WRANGLER = process.env.JOIN_WRANGLER ?? fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url));
export type Config = Unstable_RawConfig;
/** env：選好環境、合併之後的；沒給就是最上層 */
export function wrangler(env?: string): Config {
  const c = unstable_readConfig({ config: WRANGLER, ...(env && { env }) }, { hideWarnings: true }) as unknown as Config;
  return { ...c, main: c.main?.replace(/^.*\/(src\/)/, '$1') } as Config;
}
/** 檔案裡寫的樣子，沒有合併環境 */
export const rawWrangler = () => experimental_readRawConfig({ config: WRANGLER }).rawConfig as Config;
