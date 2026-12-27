// 防止退步：a0c6e61 上就會過（Worker 比物件多等 0.5 秒）。
// 物件在時限前做完、結果剛過時限才送回：Worker 要照結果回，先回 503 的話，使用者手上的 refresh 已經作廢，等於被登出
import assert from 'node:assert/strict';
import { ADMIN_KEY, bearer, check, code, exchange, login, newUser, refresh, tokens, who, type RealHarness } from './real.ts';

const person = async (h: RealHarness) => { const user = newUser(), t = await login(h, user); return { user, t, id: (await who(h, t.access))!.id }; };

check('物件剛好在時限前做完、回程過了時限：換新、換碼、刪除、GET /v1/me、reload 都照結果回，不先回 503', async (h) => {
  const a = await person(h), b = await person(h), c = await person(h), d = await code(h);
  h.objects.late(true); // 每個帶時限的呼叫都固定晚送，不靠運氣
  const [next, swap, gone, me, again] = await Promise.all([
    refresh(h, a.t.refresh), exchange(h, d), h.handle(bearer(b.t.access, 'DELETE', '/v1/me', { confirm: b.user.email })),
    h.handle(bearer(c.t.access)), h.handle(bearer(ADMIN_KEY, 'POST', `/v1/admin/accounts/${c.id}/reload`)),
  ]);
  h.objects.late(false);
  assert.ok(h.objects.delivered() >= 5, `對照組：只有 ${h.objects.delivered()} 次是晚送的；時限要當參數傳給物件`);
  assert.deepEqual({ 換新: next.status, 換碼: swap.status, 刪除: gone.status, me: me.status, reload: again.status }, { 換新: 200, 換碼: 200, 刪除: 204, me: 200, reload: 204 });
  assert.ok(await who(h, (await tokens(next)).access));
  assert.ok(await who(h, (await tokens(swap)).access));
  assert.equal(await who(h, b.t.access), null);
}, undefined, 60_000);
