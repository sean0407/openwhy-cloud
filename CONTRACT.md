# 應徵者後端：介面約定

App 與後端、後端各模組之間的約定。改這份要先經總控，並同時改約定測試。程式在 Cloudflare Workers（TypeScript）與 Neon Postgres。

## 不變的規則
1. AI 金鑰只在後端。App 拿不到，也不出現在回應、錯誤訊息或紀錄。
2. 題目、回答、履歷、截圖只經過，不寫進資料庫、紀錄或錯誤回報。資料庫只有帳號、登入、場次、金額與用量數字。
3. 每題之前不等資料庫：場次開始時一次核准；之後每題只查記憶體中的帳號狀態（每個帳號一個 Durable Object），查過才送往 AI；沒過的一律不送。
4. 登出、停用、刪除帳號後，下一個請求就失效，不等憑證過期。
5. 一個帳號只看得到自己的資料。資料庫也用 RLS 擋，不只靠程式。

## HTTP
全部 `https`、JSON、UTF-8。登入後帶 `Authorization: Bearer <憑證>`。沒列到的路徑回 404 `not_found`。

| 方法與路徑 | 送 | 回 |
|---|---|---|
| `GET /v1/auth/start?challenge=<S256>&port=<1024-65535>&state=<隨機>` | | 302 到 Google；完成後 302 到 `http://127.0.0.1:<port>/?code=…&state=…`（只允許這個位址） |
| `GET /v1/auth/callback` | Google 帶回的 `code`、`state` | 302 到上面的本機位址；`state` 不對或過期（10 分鐘）回 400，不轉址 |
| `POST /v1/auth/token` | `{code, verifier}` | `{access, access_expires_at, refresh}`（時間都是 epoch 毫秒）；code 只能用一次，60 秒內有效；code 或 verifier 不對（包括沒帶 verifier、型別不對）回 400，那個 code 同時作廢 |
| `POST /v1/auth/refresh` | `{refresh}` | 同上；舊 refresh 立即作廢，再拿舊的來用就登出這台裝置 |
| `POST /v1/auth/logout` | | 204 |
| `GET /v1/me` | | `{id, email, interviews_left}` |
| `DELETE /v1/me` | `{confirm: "<自己的 email>"}` | 204；雲端資料全部刪除，付款紀錄只留依法要留的欄位並切斷和帳號的關聯 |
| `PUT /v1/interviews/<uuid>` | `{kind: "interview"｜"practice"｜"prep"}` | `{id, kind, state: "open", charged}`；同一個 id 重送結果相同，不多扣；kind 不同回 409 |
| `POST /v1/interviews/<uuid>/messages` | Claude Messages API 的內容 | 成功時逐段原樣轉送 SSE |
| `POST /v1/interviews/<uuid>/end` | | `{id, state: "ended", charged}`；重送結果相同 |
| `POST /v1/admin/accounts/<uuid>/reload` | `Authorization: Bearer <管理通道專用密鑰>` | 204；重新從資料庫讀這個帳號的停用與登入狀態，立即生效。只給管理指令用；沒帶或不對回 404，不透露有這條路徑；不會改任何資料，可重複呼叫 |

`messages` 的限制：`stream` 必須是 `true`；`model` 只收允許的清單；允許的模型是 `claude-sonnet-5-6`、`claude-haiku-5-5`；`max_tokens` 從 1 起，`interview` 與 `practice` 最多 4096，`prep` 最多 16000；內容最大 6 MB，扣掉圖片的 base64 之後最大 400 KB，超過回 413；內容區塊只收文字與 base64 圖片（不收網址來源、文件、工具），快取只收 5 分鐘那種（`cache_control` 不可帶 `ttl`），不合回 400，巢狀的內容也要查；圖片只收 jpeg、png、webp、gif，而且要是合法的 base64，不合法的不能從 400 KB 裡扣掉；`thinking` 只收 `{type: "adaptive"｜"disabled", display?}`，`output_config` 只收 `{effort?, format?}`，多的欄位回 400；圖片只能放在 `messages` 裡（`system` 只收文字），最多 20 張，不合回 400；App 送歷史對話時要先去掉上一輪的思考內容；只轉送 `model、max_tokens、system、messages、stream、thinking、output_config` 這幾個欄位，其他回 400。

錯誤一律 `{"error": {"code": "…", "message": "給人看的一句話"}}`：

| HTTP | code | 意思 |
|---|---|---|
| 400 | `bad_request` | 內容不對 |
| 401 | `signed_out` | 沒登入、登出或停用 |
| 402 | `no_interviews_left` | 沒有餘額（開著還沒扣的也算占用）；只有 `interview` 會遇到 |
| 404 | `not_found` | 沒有，或不是自己的（兩者回應相同） |
| 409 | `conflict` | 同一個 id 用在不同用途，或場次已結束 |
| 413 | `too_large` | 太大 |
| 429 | `daily_limit` | 今天的次數用完（`interview` 20 場、`practice` 3 次、`prep` 10 次），明天就能再開；不帶 `retry-after` |
| 429 | `spend_limit` | 到達個人或全站費用上限；AI 停止，App 其他功能照常 |
| 429 | `too_fast` | 同一帳號任意 60 秒內超過 30 題（`prep` 也算，被拒的題不算）；帶 `retry-after`（秒），等完就能再問 |
| 502 | `ai_failed` | AI 沒回應或拒絕；不含對方的原始錯誤 |
| 503 | `unavailable` | 後端自己暫時不行，例如資料庫連不上；不含內部訊息 |

已經開始轉送後才出錯：送 `event: error`，`data: {"type":"error","error":{"type":"ai_failed"}}`，然後結束。

## 登入規則（App 與後端都要遵守）
- App 收到本機回呼時，先比對 `state` 和自己送出的一樣，才拿 code 去換；不一樣就丟掉並回到登入畫面。`state` 是 16 到 128 個英數字、`-`、`_`，其他回 400。
- App 同一時間只能有一個 `refresh` 在進行，其他請求等它的結果。`refresh` 的回應遺失時，下一次會被當成重用而登出，App 請使用者重新登入。
- `refresh` 從發出起 90 天沒用就失效（回 401）；每次換新重新起算。
- 管理指令改完資料庫（停用、登出裝置）一定要接著呼叫 `reload`；呼叫失敗就算這次管理動作沒完成，要重試。

- 還沒用的登入碼過期就清掉，不等下一次登入；刪除帳號、停用帳號時，那個 Google 帳號還沒用的登入碼同時作廢並清掉個資。刪除或停用之前就開始、之後才走到 callback 或換碼的登入也回 400，要重新登入；為此可以留一筆加鹽的 Google 帳號雜湊，最多 10 分鐘，不留 Email 或原始編號。

## 扣場規則
- `interview`：第一次送出文字（`content_block_delta` 的 `text_delta`）時扣 1 場。同一個 id 之後不再扣。沒出現過文字就不扣。場次結束後才出現的第一個字也要扣，所以 `end` 回的 `charged` 之後可能從 false 變 true。
- 扣場不能只靠 `firstText`：它可能晚到或失敗。`settle` 也帶「這一題送出過文字沒有」，在釋放占用的同一步先扣場；兩條路走同一個只算一次的扣場，順序顛倒也不會多扣、漏扣或讓餘額變負。占用已經逾時釋放之後才到的 `firstText` 或 `settle`：剩下的場數（扣掉進行中的）還夠才扣，不夠就只記費用、不扣場，餘額任何時候都不能變負。
- `practice`：不扣場。每個帳號每天（台灣時間）最多 3 次，第 4 次開場回 429 `daily_limit`。
- `prep`（匯入履歷、整理職缺、事後檢討）：不扣場。每個帳號每天（台灣時間）最多 10 次，第 11 次開場回 429 `daily_limit`。
- `interview`：每個帳號每天（台灣時間）最多開 20 場，不論有沒有扣場，第 21 場回 429 `daily_limit`；同一個 id 重送不算次數。同時也沒有餘額時先回 402 `no_interviews_left`，因為等到明天也沒用。
- 一場開場後 4 小時自動結束。同一帳號同時最多 2 場 `interview` 或 `practice` 開著，第 3 場回 409；`prep` 另計，最多 2 個。
- 到期（開場後 4 小時）超過 7 天的場次紀錄從帳號物件的儲存清掉，資料庫不刪；清掉後同一個 id 仍不可重用（`open` 回 409），`grant` 回 404。
- 開場的回覆遺失時，App 用同一個 id 重送就接回原場，到期時間不變。`end` 在物件裡找不到那一場時，拿帳號的鎖查資料庫：是自己的就結束它，不是才回 404；資料庫連不上回 503。
- 場次 id 不分大小寫，一律當成小寫。
- 資料庫卡住時，`open` 最久等 30 秒就回 503；其他不需要資料庫的事照常。卡住的寫入之後才做完，和補做的那次加起來也只算一次。
- 新帳號的場數是 0。
- 費用上限以台灣日期計算、隔天歸零：每個帳號一天 3 美元、全站一天 20 美元（可由設定調整）。`allow` 檢查「已記的費用＋在途各題的預扣＋這一題的預扣」，超過就拒絕；預扣是輸入估算（用最貴的快取寫入單價）加上 `max_tokens` 全部用完的金額；有長文單價的模型，只要「文字位元組數＋圖片數×4784」達到門檻就用長文單價預扣。`settle` 時換成實際金額；10 分鐘沒 `settle` 就照預扣的金額記成費用（見下）。所以同時送很多題也不會超過上限。
- 全站的今日費用與預扣放在一個全站共用的 Durable Object，`allow` 一併檢查；它連不上就回 503，不放行。今日累計與在途預扣都存在它自己的儲存裡，重啟後直接讀回，不查資料庫；儲存是空的才用 `ow.spend_total` 算一次，算好前回 503（只有第一次部署會是空的；儲存若真的遺失，在途的預扣救不回來，是已知限制）。帳號端送不到的 `settle` 要先存著，恢復後補送，同一個 `call` 不重複算；隔天才補到的屬於原本那天，不占今天的額度。分不清某一題是否已算過時，寧可多算；寫費用時斷線，但還查得到那次交易的結果，就照結果，不重複記。預扣是估算，實際帳單仍可能略高，最多差在途那幾題。
- 日期只往前走：時鐘倒退跨過台灣午夜時，費用仍算在已經到過的較晚那天，不歸零。全站物件只用自己的時鐘換日；帳號端送來的日期比全站的今天晚（時鐘稍快）時，算進全站的今天。
- `allow` 沒過的題沒有送出，不記費用，仍要 `settle` 帶 null。沒有放行過的 `call`，`settle` 什麼都不做：不記費用、不扣場、不留紀錄，帳號與全站的儲存都不會隨被拒的題數變多。例外：呼叫全站物件出錯或逾時的時候，不知道那邊占了沒有，被拒的題會在帳號物件暫存一筆「放掉預扣」待辦，全站恢復、送到後就清掉。
- 帳號物件的儲存與鬧鐘和登入模組共用：場次模組的鍵都以 `q:` 開頭，不動別人的鍵；鬧鐘只能設得更早，不刪除、不往後延，做完了也留著。鬧鐘響了但沒事可做時不出錯，也不再設新的；響過之後還有待補或在途的題，要再設下一個。鬧鐘只有一個，被別人提早後，原本較晚的時間就不在了：鬧鐘響時每一方都要做自己的檢查，並重設自己較晚的時間。
- 每個帳號任意 60 秒內最多嘗試 120 題（過的和被拒的都算），超過回 429 `too_fast`，不呼叫全站物件；因為這條被拒的不再算進 120。正常使用最多 30 題，碰不到。
- 用量看不懂（沒有這個模型、數字是負的、不是數字或缺漏）時，照這一題的預扣記。
- 用完的判斷在開場時：剩下的場數減去「開著還沒扣的 interview」小於 1 就回 402 `no_interviews_left`。已結束或到期但還有請求在途（那個 `call` 的 `allow` 過、還沒 `settle`）的也算占用，所以餘額不會變成負數。一題從送出到結束最長 5 分鐘（`src/contract.ts` 的 `SEND_MS`），超過就中止並 `settle`；`allow` 後 10 分鐘還沒 `settle` 就當作 Worker 中斷：釋放場次的占用，並把預扣記成費用，個人與全站都記，算在到期那一刻的台灣日期；要設鬧鐘，不等下一個請求。全站物件自己那份預扣到期時也直接記成費用，不等帳號端，兩邊同一題只算一次。之後才到的 `settle`：實際用量比預扣多，才在到的那天補記差額；比較少或是 null 都不退，寧可多算。

- 每次送給 AI 都要記費用，包括中途斷線、AI 沒給完整用量。缺的部分往高估：輸入以送出的位元組數除以 2，輸出取「已知用量」與「已收到的文字位元組數除以 2」較大者，估算的部分不超過 `max_tokens`（AI 回報的實際用量不封頂）；圖片每張算 4784（官方文件的單張上限）。AI 明確拒絕（4xx、5xx）不記（`settle` 帶 null）；連不上而不知道有沒有送到，照估算記。送往 AI 之前 App 就斷線：不送、不記。輸出估算包含思考與 JSON 片段。
- AI 沒送 `message_stop` 就斷線，算中途出錯。
- 單價寫在 `src/contract.ts` 的 `PRICES`（每百萬 token 的美元：輸入、輸出、快取讀、快取寫），兩個模型都要有，金額由它計算，不接受呼叫端給的金額。
- 已知限制：刪除帳號再重新登入，每日次數與個人費用會歸零；全站上限仍然有效（`deleted_spend` 只留每日總數，不含身分；刪除後才到的費用由 `ow.add_deleted_spend(day, micros)` 加進 `settle` 那一天（台灣日期，只收今天與昨天）；拖到更晚才補得進去的就不記，只影響每日總數的統計，不影響當天的上限）。扣場時帳號已刪除就停止，不重試。

## 內部模組
```ts
type Kind = 'interview' | 'practice' | 'prep';
type Account = { id: string; email: string };
interface Auth {
  identify(request: Request): Promise<Account | null>; // 只查記憶體狀態，不查資料庫
  reload(accountId: string): Promise<void>;            // 從資料庫重讀停用與登入狀態
}
type Grant = { interview: string; account: string; kind: Kind; expiresAt: number };
interface Quota {
  open(a: Account, id: string, kind: Kind): Promise<{ grant: Grant; charged: boolean }>; // 可以查資料庫
  grant(a: Account, id: string): Promise<Grant>; // 用 id 找開著的場次；不查資料庫；沒有或不是自己的丟 404，已結束或到期丟 409
  allow(g: Grant, call: string, reserve: number): Promise<void>; // 送往 AI 之前呼叫，reserve 是這一題最多花多少（百萬分之一美元）；call 是這一題自己的隨機編號；不查資料庫；不行就丟 ApiError
  firstText(g: Grant): Promise<void>;        // 扣場；可重複呼叫，只算一次；失敗要能補做，不擋住文字
  settle(g: Grant, call: string, usage: Usage | null, texted: boolean): Promise<void>; // texted＝這一題送出過文字；每次 allow（包括被拒的）剛好一次；null＝不記費用；同一個 call 重送不重複算
  end(a: Account, id: string): Promise<{ charged: boolean }>;
}
interface Relay { send(g: Grant, body: Checked, signal: AbortSignal): Promise<Response> }
type Usage = { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; micros: number }; // micros＝百萬分之一美元
class ApiError extends Error { status: number; code: string; retryAfter?: number }
```
每個介面都有假的替身（`src/fake/`），和真的程式通過同一套 `test/contract/*.ts`。中途斷線也要 `settle`，用已知的用量。

## 資料表（schema `ow`，一次建好）
`accounts(id, email, google_sub, disabled_at)`、`logins(account_id, refresh_hash, family, revoked_at)`、`interviews(id, account_id, kind, ended_at, charged_at)`（主鍵 `account_id＋id`）、`credits(account_id, delta, interview_id)`（場次帳，網站只能新增 -1；`unique(account_id, interview_id)` 確保只扣一次）、`spend(account_id, day, micros)`、`orders(account_id)`（其他欄位留給付款）、`audit(account_id, action)`（登入、登出、停用、刪除、扣場、管理動作；`action` 是 `login`、`logout`、`disable`、`delete`、`charge`、`admin`；不含內容；資料庫限定只能是這些值）、`deleted_spend(day, micros)`。各表另有時間欄位。`credits.interview_id` 有值時一定是同一帳號真的場次（外鍵）；`open` 要先寫好場次。
- 交易裡一律先寫 `credits` 再改 `interviews`，和刪除帳號的順序一致。同一帳號的開場與扣場由它的 Durable Object 排隊。
- 「只加不改」是對網站帳號而言。刪除帳號由 `ow.delete_account()` 執行：場次帳、登入、場次、費用整列刪除，`orders` 留下依法要留的欄位並清空 `account_id`，`audit` 留一筆不含身分的刪除紀錄。
- 建帳號、用 Google 識別碼或 refresh 找人、加總全站費用，都走 `security definer` 函式，`search_path` 固定為 `pg_catalog, pg_temp`（`pg_temp` 一定在最後），並收回所有人建立暫存物件的權限。刪除帳號時，費用從實際刪掉的列加總，不能先讀再刪。
角色：`ow_app` 只能經 RLS 存取 `app.me` 那個帳號；`ow_admin` 給管理指令，每個動作都記一筆；停用記 `disable`，其他記 `admin`；網站不能用管理員連線。

## 範圍
`src/contract.ts`、`src/fake/`、`test/contract/`、`db/`、`src/index.ts`、設定檔只由總控改。`cloud:auth`→`src/auth/`、`cloud:relay`→`src/relay/`、`cloud:quota`→`src/quota/`、`cloud:pay`→`src/pay/`、`cloud:ops`→`src/ops/`，各自的測試在 `test/<名稱>/`。
