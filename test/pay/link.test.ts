// App 開付款頁、付款頁知道是誰、付完 App 怎麼知道；付款頁的內容與安全規則。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { PATH, ecpay } from './ecpay.ts';
import { BASE, DAY, ENV, MIN, PRICE, alertIn, browser, formTo, forms, orderIn, overlap, suite, value, words } from './kit.ts';

const check = suite();

// ── App 要連結 ──
check('要登入才拿得到連結；網址只有一次性代碼，沒有登入憑證、帳號編號與 Email', async (w) => {
  assert.equal((await w.api('POST', '/v1/pay/link', null, {})).status, 401);
  assert.equal((await w.api('GET', '/v1/pay', null)).body.error.code, 'signed_out');
  const r = await w.api('POST', '/v1/pay/link', w.a, { lang: 'en' });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['expires_at', 'url']);
  const url = new URL(r.body.url), ticket = url.searchParams.get('ticket')!;
  w.tokens.add(ticket);
  assert.equal(url.origin + url.pathname, `${BASE}/pay`);
  assert.match(ticket, /^[\w-]{43}$/);
  for (const x of [w.a.id, w.a.email, encodeURIComponent(w.a.email), 'Bearer']) assert.ok(!r.body.url.includes(x), '網址裡有帳號或憑證');
  assert.ok(Math.abs(r.body.expires_at - w.now() - 2 * MIN) < 5000);
  assert.match(r.headers.get('cache-control') ?? '', /no-store/);
});
check('連結的語言只收 zh、en；內容不是 JSON、多的欄位都回 400', async (w) => {
  for (const body of [{ lang: 'jp' }, { lang: 1 }, { lang: 'zh', next: 'https://elsewhere.example.com' }, []]) assert.equal((await w.api('POST', '/v1/pay/link', w.a, body)).status, 400, JSON.stringify(body));
  assert.equal((await w.pay.handle(new Request(`${BASE}/v1/pay/link`, { method: 'POST', headers: { authorization: `Bearer ${w.a.id}` }, body: '不是 JSON' }))).status, 400);
});
check('打開連結：代碼換成 cookie、網址上的代碼拿掉；cookie 腳本讀不到、只走 https、別的網站送不進來', async (w) => {
  const b = browser(w.pay), url = await w.link(), p = await b.go(url);
  assert.equal(p.status, 200);
  const [first] = b.seen;
  assert.equal(first!.status, 303);
  assert.ok(!first!.location!.includes(new URL(url).searchParams.get('ticket')!), '轉過去的網址還有代碼');
  const set = first!.setCookie!.toLowerCase();
  for (const part of ['__host-', 'httponly', 'secure', 'samesite=lax', 'path=/']) assert.ok(set.includes(part), `cookie 沒有 ${part}`);
  assert.ok(Number(/max-age=(\d+)/.exec(set)?.[1]) <= 1800);
  assert.ok(!set.includes(new URL(url).searchParams.get('ticket')!.toLowerCase()), 'cookie 不能就是網址上的代碼');
  w.tokens.add(b.cookie().split('=')[1]!);
});
check('同一個連結第二次打開（傳給別人、上一頁）：不能用，說明怎麼辦，也不透露是誰的', async (w) => {
  const url = await w.link();
  await browser(w.pay).go(url);
  const other = browser(w.pay), p = await other.go(url);
  assert.equal(p.status, 401);
  assert.match(words(p.html), /失效/);
  assert.match(words(p.html), /App/);
  assert.ok(!p.html.includes(w.a.email));
  assert.equal(other.cookie(), '');
  assert.equal(forms(p.html).length, 0);
});
check('兩個瀏覽器同時打開同一個連結：只有一個成功', async (w) => {
  const url = await w.link(), all = await Promise.all([1, 2, 3].map(() => browser(w.pay).go(url)));
  assert.deepEqual(all.map((p) => p.status).sort(), [200, 401, 401]);
});
check('瀏覽器先偷跑（預先載入、HEAD）不會用掉連結', async (w) => {
  const url = await w.link();
  const early = await w.pay.handle(new Request(url, { headers: { 'sec-purpose': 'prefetch;prerender' }, redirect: 'manual' }));
  assert.ok(early.status >= 400 && !early.headers.get('set-cookie'));
  const head = await w.pay.handle(new Request(url, { method: 'HEAD', redirect: 'manual' }));
  assert.ok(!head.headers.get('set-cookie'));
  assert.equal((await browser(w.pay).go(url)).status, 200);
});
check('連結 2 分鐘沒打開就失效；付款頁 30 分鐘後失效，並說付款結果不受影響', async (w) => {
  const late = await w.link();
  w.later(2 * MIN + 1000);
  assert.equal((await browser(w.pay).go(late)).status, 401);
  const { b, html } = await w.visit();
  w.later(29 * MIN);
  assert.equal((await b.page()).status, 200);
  w.later(MIN + 5000);
  const p = await b.page();
  assert.equal(p.status, 401);
  assert.match(words(p.html), /付款結果不受影響/);
  assert.equal((await b.submit(formTo(html, '/pay/buy'))).status, 401);
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 0);
});
check('亂猜的代碼與 cookie、沒有 cookie：看不到任何東西', async (w) => {
  await w.visit();
  for (const go of [`${BASE}/pay`, `${BASE}/pay?ticket=${'A'.repeat(43)}`, `${BASE}/pay?ticket=`, `${BASE}/pay?ticket=%00`]) assert.equal((await browser(w.pay).go(go)).status, 401, go);
  const b = browser(w.pay), { b: real } = await w.visit();
  // 把連結代碼當 cookie 用：不行
  b.setCookie(`${real.cookie().split('=')[0]}=${new URL(await w.link()).searchParams.get('ticket')}`);
  assert.equal((await b.page()).status, 401);
});
check('付款頁的 cookie 不能拿來叫 App 的介面', async (w) => {
  const { b } = await w.visit();
  for (const [method, path] of [['GET', '/v1/pay'], ['POST', '/v1/pay/link']] as const) {
    const r = await w.pay.handle(new Request(`${BASE}${path}`, { method, headers: { cookie: b.cookie(), authorization: `Bearer ${b.cookie().split('=')[1]}` }, ...(method === 'POST' && { body: '{}' }) }));
    assert.equal(r.status, 401);
  }
});
check('帳號停用：開著的付款頁下一個請求就失效，還沒打開的連結也不能用', async (w) => {
  const { b, html } = await w.visit(), url = await w.link();
  await w.bench.disable(w.a.id);
  assert.equal((await b.page()).status, 401);
  assert.equal((await b.submit(formTo(html, '/pay/buy'))).status, 401);
  assert.equal((await browser(w.pay).go(url)).status, 401);
});
check('一直要連結：每個帳號最多留 5 個，不會越積越多；最新的能用', async (w) => {
  let url = '';
  for (let i = 0; i < 12; i++) { url = await w.link(); w.later(1000); }
  assert.ok((await w.root`select 1 from ow.pay_links where account_id = ${w.a.id}`).length <= 5);
  assert.equal((await browser(w.pay).go(url)).status, 200);
});

// ── 是哪個帳號 ──
check('頁面寫明是哪個帳號：最上面和付款按鈕旁邊都有', async (w) => {
  const { html } = await w.visit();
  assert.ok(words(formTo(html, '/pay/buy').html).includes(w.a.email), '付款按鈕旁邊要寫場次會加到哪個帳號');
  assert.ok(words(html.slice(0, html.indexOf('<form'))).includes(w.a.email), '表單之前也要寫');
  const paying = await w.buy();
  assert.ok(words(paying.html).includes(w.a.email), '送去綠界前的那一頁也要寫');
});
check('同一個瀏覽器先開 A 的頁面、又打開 B 的連結：在 A 的舊頁面按付款會被擋下，不會買到 B 的帳號', async (w) => {
  const other = await w.person(), { b, html } = await w.visit();
  await b.go(await w.link(other));
  w.tokens.add(b.cookie().split('=')[1]!);
  const p = await b.submit(formTo(html, '/pay/buy'));
  assert.equal(p.status, 409);
  assert.match(alertIn(p.html)!, /帳號/);
  assert.equal((await w.root`select 1 from ow.orders where account_id in (${w.a.id}, ${other.id})`).length, 0);
  assert.ok(words((await b.page()).html).includes(other.email));
});
check('別的網站偽造的送出：沒有這一頁的代碼就不成立訂單、不退款', async (w) => {
  const o = await w.paid(), { b, html } = await w.visit(), id = (await w.row(o)).id;
  for (const change of [{ form: '' }, { form: 'x'.repeat(43) }]) assert.equal((await b.submit(formTo(html, '/pay/buy'), change)).status, 409);
  const p = await b.go(`${BASE}/pay/refund`, { method: 'POST', body: `order=${id}&lang=zh` });
  assert.equal(p.status, 409);
  await w.books(1, [[o, 'paid']]);
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 1);
});
check('請別人代付：場次一定加到按下付款的那個帳號，付錢的人不會拿到', async (w) => {
  const friend = await w.person(), o = await w.order();
  w.ec.pay(o.t); // 朋友在綠界的頁面刷卡，那一頁沒有我們的帳號
  assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
  assert.deepEqual([await w.left(), await w.left(friend)], [1, 0]);
  assert.ok(!JSON.stringify(o.t.fields).includes(w.a.email), '送去綠界的付款欄位不帶 Email');
});

// ── 付完 App 怎麼知道 ──
check('App 查狀態：付款前後看得到訂單與場次的變化；只有自己的', async (w) => {
  const other = await w.person(5), before = (await w.api('GET', '/v1/pay')).body;
  assert.deepEqual(before, { open: true, price: PRICE, interviews_left: 2, orders: [] });
  const o = await w.order();
  assert.equal((await w.api('GET', '/v1/pay')).body.orders[0].status, 'pending');
  await w.notify(w.ec.notice(w.ec.pay(o.t)));
  const after = (await w.api('GET', '/v1/pay')).body;
  assert.equal(after.interviews_left, 3);
  assert.deepEqual(Object.keys(after.orders[0]).sort(), ['created_at', 'paid_at', 'status', 'trade_no']);
  assert.deepEqual([after.orders[0].trade_no, after.orders[0].status], [o.t.no, 'paid']);
  assert.ok(Math.abs(after.orders[0].paid_at - o.t.at) < 1000 && Number.isInteger(after.orders[0].created_at), '時間是 epoch 毫秒');
  assert.deepEqual((await w.api('GET', '/v1/pay', other)).body.orders, []);
}, { credits: 2 });
check('已付款、退款處理中的一定列出來，不管多舊；其他的只列最近 20 筆', async (w) => {
  const [a, b] = [await w.paid(), await w.paid()];
  w.ec.trouble(PATH.act, 'down');
  await w.refund(b);
  for (let i = 1; i <= 25; i++) await w.root`insert into ow.orders (account_id, status, created_at) values (${w.a.id}, 'failed', ${new Date(w.now() + i * 1000)})`;
  const { orders } = (await w.api('GET', '/v1/pay')).body, { html } = await w.visit();
  assert.equal(orders.length, 22);
  assert.deepEqual(orders.slice(-2).map((o: { trade_no: string }) => o.trade_no).sort(), [a.t.no, b.t.no].sort());
  assert.ok(forms(orderIn(html, a.t.no)!).some((f) => f.action === '/pay/refund'), '看得到就退得了');
  assert.match(words(orderIn(html, b.t.no)!), /退款處理中/);
});
check('App 查狀態：新的在前面，最多 20 筆', async (w) => {
  for (let i = 0; i < 23; i++) await w.root`insert into ow.orders (account_id, status, created_at) values (${w.a.id}, 'failed', ${new Date(w.now() - i * DAY - 8 * DAY)})`;
  const { orders } = (await w.api('GET', '/v1/pay')).body, at = orders.map((o: { created_at: number }) => o.created_at);
  assert.equal(orders.length, 20);
  assert.deepEqual(at, [...at].sort((a, b) => b - a));
});
check('從綠界回來：付款頁看得到結果；通知還沒到就說還在等', async (w) => {
  const o = await w.order(), { b } = await w.visit();
  assert.match(orderIn((await b.page()).html, o.t.no)!, /待付款/);
  assert.match(words(orderIn((await b.page()).html, o.t.no)!), /還沒收到付款結果/);
  await w.notify(w.ec.notice(w.ec.pay(o.t)));
  const p = await b.go(o.t.fields.ClientBackURL!);
  assert.match(orderIn(p.html, o.t.no)!, /已付款/);
  assert.match(words(p.html), /剩 1 場/);
});

// ── 頁面 ──
check('付款頁寫清楚：價格含稅、一場、信用卡一次付清、7 天退款規則、發票開給個人、沒有統編與捐贈', async (w) => {
  const { html } = await w.visit(), all = words(html);
  for (const x of ['NT$129', '1 場', '含稅', '一次付清', '7 天', '統一編號', '捐贈', '測試環境', '剩 3 場']) assert.ok(all.includes(x), `沒有寫「${x}」`);
  assert.match(html, /<html[^>]*lang="zh-Hant"/);
}, { credits: 3 });
check('英文：整頁英文，錯誤、送去綠界那一頁、訂單狀態也是；綠界的頁面也用英文，回來還是英文', async (w) => {
  const cjk = /[\u3400-\u9fff]/, { b, html } = await w.visit(w.a, 'en');
  assert.match(html, /<html[^>]*lang="en"/);
  for (const x of ['NT$129', '7 days', 'tax', w.a.email]) assert.ok(words(html).includes(x), `沒有寫「${x}」`);
  assert.doesNotMatch(words(html), cjk);
  const wrong = await b.submit(formTo(html, '/pay/buy'), { carrier: 'mobile', barcode: 'x' });
  assert.equal(wrong.status, 400);
  assert.doesNotMatch(words(wrong.html), cjk);
  const go = await b.submit(formTo(html, '/pay/buy')), f = formTo(go.html, /AioCheckOut/);
  assert.doesNotMatch(words(go.html), cjk);
  const t = w.ec.checkout(f.action, f.fields);
  assert.deepEqual([t.fields.Language, new URL(t.fields.ClientBackURL!).search], ['ENG', '?lang=en']);
  await w.notify(w.ec.notice(w.ec.pay(t)));
  w.ec.trouble('/CreditDetail/DoAction', 'lost');
  for (const say of ['Paid', 'Refund in progress']) {
    const p = await b.page('en'), mine = words(orderIn(p.html, t.no)!);
    assert.ok(mine.includes(say), mine);
    assert.doesNotMatch(words(p.html), cjk);
    if (say === 'Paid') await b.submit(forms(orderIn(p.html, t.no)!)[0]!);
    else assert.doesNotMatch(mine, /refund (was |has been )?(received|completed|issued)|refunded/i, '會誤以為已經退好了');
  }
});
check('沒有腳本也能用：手機條碼欄位一開始就在頁面裡，選了就看得到；去綠界有按鈕可以按', async (w) => {
  const { html } = await w.visit(), f = formTo(html, '/pay/buy');
  assert.ok(f.names.includes('barcode'), '欄位要在第一次送來的網頁裡，不能等腳本載入才出現');
  assert.doesNotMatch(html, /<template\b/i, '放在 template 裡的要腳本才會出現');
  assert.equal(f.fields.carrier, 'ecpay', '預設是綠界載具');
  assert.doesNotMatch(/<input[^>]*name="barcode"[^>]*>/.exec(f.html)![0], /\brequired\b/, '沒選手機條碼時不能擋住送出');
  assert.match(f.html, /<button[^>]*>\s*前往付款\s*<\/button>/);
  const go = await w.buy();
  assert.match(formTo(go.html, /AioCheckOut/).html, /<button[^>]*>\s*前往綠界付款\s*<\/button>/);
});
check('安全規則：表單只能送到自己和這個環境的綠界；不能被別的網站框住；不留快取、不外洩網址', async (w) => {
  const { b } = await w.visit();
  for (const p of [await b.page(), await w.buy(), await browser(w.pay).page()]) {
    const csp = p.headers.get('content-security-policy') ?? '', rule = (k: string) => new RegExp(`(?:^|;)\\s*${k} ([^;]*)`).exec(csp)?.[1]?.trim().split(/\s+/).sort();
    assert.deepEqual(rule('form-action'), ["'self'", w.ec.hosts.pay].sort());
    assert.deepEqual(rule('frame-ancestors'), ["'none'"]);
    assert.deepEqual(rule('default-src'), ["'none'"]);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
    assert.match(p.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(p.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(p.headers.get('x-content-type-options'), 'nosniff');
    assert.match(p.headers.get('content-type') ?? '', /^text\/html;\s*charset=utf-8$/i);
    assert.doesNotMatch(p.html, /\s(src|href)="https?:/, '不載入外面的東西');
    assert.doesNotMatch(p.html, /\son\w+="/, '不能有行內事件，安全規則會擋掉');
  }
});
check('使用者填的字原樣顯示，不會變成網頁的一部分；填錯時選的與填的都留著', async (w) => {
  const evil = '"><script>alert(1)</script>', p = await w.buy({ carrier: 'mobile', barcode: evil });
  assert.equal(p.status, 400);
  assert.ok(!p.html.includes('<script>alert(1)'));
  assert.match(alertIn(p.html)!, /手機條碼/);
  const f = formTo(p.html, '/pay/buy');
  assert.deepEqual([f.fields.carrier, f.fields.barcode], ['mobile', evil]);
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 0);
});
check('沒有的路徑與方法：404 not_found；太大的內容不收', async (w) => {
  const { b, html } = await w.visit();
  for (const [method, path] of [['GET', '/pay/sweep'], ['POST', '/pay/sweep'], ['GET', '/pay/notify'], ['GET', '/pay/buy'], ['GET', '/pay/x'], ['DELETE', '/v1/pay'], ['GET', '/v1/pay/link']]) {
    const r = await w.pay.handle(new Request(`${BASE}${path}`, { method, headers: { authorization: `Bearer ${w.a.id}`, cookie: b.cookie() } }));
    assert.equal(r.status, 404, `${method} ${path}`);
    assert.equal(((await r.json()) as { error: { code: string } }).error.code, 'not_found');
  }
  assert.equal((await b.submit(formTo(html, '/pay/buy'), { barcode: 'x'.repeat(100_000) })).status, 413);
});
check('資料庫連不上：App 收到 503 unavailable，付款頁說暫時不能用；都不含內部訊息', async (w) => {
  const down = w.make({ DATABASE_URL: 'postgres://ow_app:x@127.0.0.1:1/ow' });
  const r = await w.api('POST', '/v1/pay/link', w.a, {}, down);
  assert.deepEqual([r.status, r.body.error.code], [503, 'unavailable']);
  const p = await browser(down).go(`${BASE}/pay?ticket=${'B'.repeat(43)}`);
  assert.equal(p.status, 503);
  assert.match(words(p.html), /暫時/);
  assert.doesNotMatch(p.html + JSON.stringify(r.body), /ECONN|postgres|127\.0\.0\.1/);
});
check('下單時按了兩次：最多兩張待付款，各自有自己的編號，付哪一張都只加一場', async (w) => {
  await w.alive();
  const { b, html } = await w.visit(), f = formTo(html, '/pay/buy');
  const [x, y] = await overlap(w.pg, 'orders', () => b.submit(f), () => b.submit(f), false);
  const [s, t] = [x, y].map((r) => { const g = formTo(value(r).html, /AioCheckOut/); return w.ec.checkout(g.action, g.fields); });
  assert.notEqual(s!.no, t!.no);
  await w.notify(w.ec.notice(w.ec.pay(s!)));
  assert.equal(await w.left(), 1);
});

// ── 還沒開放 ──
check('還沒設定金鑰：App 知道沒開放，要不到連結，不收通知，已經有的訂單還看得到；還有沒做完的，排程就不能說做完', async (w) => {
  const o = await w.paid(), off = w.make(Object.fromEntries(Object.keys(ENV).filter((k) => k.startsWith('ECPAY_')).map((k) => [k, undefined])));
  const r = await w.api('GET', '/v1/pay', w.a, undefined, off);
  assert.deepEqual([r.status, r.body.open, r.body.interviews_left, r.body.orders[0].status], [200, false, 1, 'paid']);
  const link = await w.api('POST', '/v1/pay/link', w.a, {}, off);
  assert.deepEqual([link.status, link.body.error.code], [503, 'unavailable']);
  assert.match(link.body.error.message, /還沒開放/);
  const said = await off.handle(new Request(`${BASE}/pay/notify`, { method: 'POST', body: w.ec.notice(o.t) }));
  assert.ok(!(await said.text()).includes('1|OK'));
  assert.equal((await off.sweep()).done, false, '發票還沒開');
  await w.sweep();
  assert.equal((await off.sweep()).done, true, '都做完了');
  const waiting = await w.order();
  assert.equal((await off.sweep()).done, false, '還有人在付款');
  await w.notify(w.ec.notice(w.ec.decline(waiting.t)));
  assert.equal((await off.sweep()).done, true);
  const { b } = await w.visit(), page = await (await off.handle(new Request(`${BASE}/pay`, { headers: { cookie: b.cookie() } }))).text();
  assert.match(words(page), /還沒開放/);
  assert.ok(orderIn(page, o.t.no));
  assert.equal(forms(page).length, 0, '不能買也不能退');
});
check('設定錯了（少一個）：付款關閉、記下變數名稱，其他功能照常；不會讓整個後端起不來', async (w) => {
  const lines = await w.said(async () => {
    const bad = w.make({ ECPAY_HASH_IV: undefined });
    assert.equal((await w.api('GET', '/v1/pay', w.a, undefined, bad)).body.open, false);
    assert.equal((await w.api('POST', '/v1/pay/link', w.a, {}, bad)).status, 503);
    assert.equal((await bad.sweep()).done, false, '設定錯了，排程不能說做完了');
  });
  assert.ok(lines.some((l) => l.includes('[pay]') && l.includes('ECPAY_HASH_IV')), lines.join('\n'));
});
check('替身的檢查碼：和另外用 Python 照文件算的一樣（編的金鑰）', async (w) => {
  const { mac } = await import('./ecpay.ts');
  assert.equal(mac({ MerchantID: '9910001', TradeDesc: "a b~'(c)!*", ItemName: '面試 1 場', Zed: '1', apple: '2' }), '79269B260C8B5B560553BA8349756D87B18E83BB0288F56D745E500ED382AB9B');
  assert.equal(ecpay({ now: w.now }).problems.length, 0);
});
