// 付款頁的版面檢查：真的瀏覽器，320、375、1366 三種寬度、中英文、長 Email 與很多筆紀錄，並且關掉腳本。不連外面。
// 沒有接進 npm test（專案還沒有 playwright）。要有本機的 playwright：
//   PLAYWRIGHT=<playwright 的 index.mjs> CHROME=<瀏覽器執行檔，可不給> SHOTS=<截圖資料夾> node --test test/pay/layout.ts
// 截圖要逐張看：自動檢查只量得出超出畫面、太小、看不到。
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { DAY, HOUR, browser as reader, formTo, suite, type World } from './kit.ts';

const { PLAYWRIGHT = 'playwright', CHROME, SHOTS = '' } = process.env;
const check = suite();

check('320、375、1366：沒有超出畫面、按鈕夠大、選手機條碼欄位就出現（沒有腳本）', async (w) => {
  const chrome = await (await import(PLAYWRIGHT)).chromium.launch(CHROME ? { executablePath: CHROME } : {});
  try { await look(w, chrome); } finally { await chrome.close(); }
}, { email: 'a.very.long.address.for.layout.checks.only.0123456789@subdomain.example.com' });

async function look(w: World, chrome: any) {
  if (SHOTS) await mkdir(SHOTS, { recursive: true });
  const old = await w.paid();
  w.later(8 * DAY);
  const gone = await w.paid(), failed = await w.order();
  await w.notify(w.ec.notice(w.ec.decline(failed.t)));
  await w.sweep();
  await w.refund(gone);
  w.later(HOUR);
  await w.sweep();
  const stuck = await w.paid();
  w.ec.trouble('/CreditDetail/DoAction', 'down');
  await w.refund(stuck);
  await w.paid();
  // 開發票時條碼被拒：改存綠界載具
  await w.paid({ carrier: 'mobile', barcode: '/ZZZZZZZ' });
  w.ec.spoil('/ZZZZZZZ');
  for (let i = 0; i < 5; i++) { await w.sweep(); w.later(HOUR); }
  for (let i = 0; i < 3; i++) await w.order();
  void old;
  for (const lang of ['zh', 'en']) {
    const { b, html } = await w.visit(w.a, lang), f = formTo(html, '/pay/buy');
    const all: Record<string, string> = {
      pay: (await b.page(lang)).html,
      error: (await b.submit(f, { carrier: 'mobile', barcode: 'ABC' })).html,
      expired: (await reader(w.pay).page(lang)).html,
      go: (await b.submit(f)).html,
      nocode: (await b.submit(f, { carrier: 'mobile', barcode: '/ZZZZZZZ' })).html,
      unsure: await (async () => { w.ec.treasury('down'); try { return (await b.submit(f, { carrier: 'mobile', barcode: '/AB+1-.9' })).html; } finally { w.ec.treasury('ok'); } })(),
      paused: (await w.visit(w.a, lang, w.make({ PAY_SALES: 'off' }))).html,
    };
    for (const width of [320, 375, 1366]) for (const [name, page] of Object.entries(all)) {
      const where = `${name} ${lang} ${width}`, context = await chrome.newContext({ viewport: { width, height: 740 }, javaScriptEnabled: false });
      const tab = await context.newPage();
      await tab.route('**', (r: any) => r.abort());
      await tab.setContent(page);
      const wide = await tab.locator('html').evaluate((e: Element) => e.scrollWidth - e.clientWidth);
      assert.ok(wide <= 0, `${where}：超出畫面 ${wide}px`);
      assert.ok((await tab.locator('h1').first().boundingBox()).y >= 0, `${where}：標題看不到`);
      if (name === 'pay') {
        const code = tab.locator('input[name=barcode]');
        assert.equal(await code.isVisible(), false, `${where}：還沒選手機條碼就出現欄位`);
        await tab.locator('input[value=mobile]').check();
        assert.equal(await code.isVisible(), true, `${where}：選了手機條碼，欄位沒有出現`);
        await tab.locator('details > summary').first().click();
      }
      if (name === 'error' || name === 'nocode' || name === 'unsure') assert.equal(await tab.locator('input[name=barcode]').isVisible(), true, `${where}：填錯回來欄位不見了`);
      for (const box of await tab.locator('button:visible, summary:visible, label:visible, input[type=text]:visible').all()) {
        const { height, width: across } = await box.boundingBox();
        assert.ok(height >= 40 && across >= 40, `${where}：按的地方太小（${Math.round(across)}×${Math.round(height)}）`);
      }
      // 文字被擠成直排：有字的區塊至少要有 60px 寬
      for (const p of await tab.locator('p:visible, legend:visible, li:visible').all()) assert.ok((await p.boundingBox()).width >= 60, `${where}：文字被擠扁`);
      if (SHOTS) await tab.screenshot({ path: `${SHOTS}/${name}-${lang}-${width}.png`, fullPage: true });
      await context.close();
    }
  }
}
