# 應徵者後端：介面約定

App 與後端、後端各模組之間的約定。改這份要先經總控，並同時改約定測試。程式在 Cloudflare Workers（TypeScript）與 Neon Postgres。

## 不變的規則
1. AI 金鑰只在後端。App 拿不到，也不出現在回應、錯誤訊息或紀錄。
2. 題目、回答、履歷、截圖只經過，不寫進資料庫、紀錄或錯誤回報。資料庫只有帳號、登入、同意的版本、場次、金額與用量數字。
3. 每題之前不等資料庫：場次開始時一次核准；之後每題只查記憶體中的帳號狀態（每個帳號一個 Durable Object），查過才送往 AI；沒過的一律不送。
4. 登出、停用、刪除帳號後，下一個請求就失效，不等憑證過期。
5. 一個帳號只看得到自己的資料。資料庫也用 RLS 擋，不只靠程式。

## HTTP
全部 `https`、JSON、UTF-8。登入後帶 `Authorization: Bearer <憑證>`。沒列到的路徑回 404 `not_found`。

| 方法與路徑 | 送 | 回 |
|---|---|---|
| `GET /v1/auth/start?challenge=<S256>&port=<1024-65535>&state=<隨機>` | | 302 到 Google；完成後 302 到 `http://127.0.0.1:<port>/?code=…&state=…`（只允許這個位址） |
| `GET /v1/auth/callback` | Google 帶回的 `code`、`state` | 302 到上面的本機位址；`state` 不對、用過或過期（10 分鐘）回 400，不轉址；登入碼名額滿了回 503，不轉址 |
| `POST /v1/auth/token` | `{code, verifier}` | `{access, access_expires_at, refresh}`（時間都是 epoch 毫秒）；code 只能成功一次，60 秒內有效；code 或 verifier 不對（包括沒帶 verifier、型別不對）回 400，那個 code 同時作廢；停止註冊時新使用者回 403，code 也作廢；回 503 時 code 沒有作廢，60 秒內可用同一個 code 再送 |
| `POST /v1/auth/refresh` | `{refresh}` | 同上；舊 refresh 立即作廢，再拿舊的來用就登出這台裝置 |
| `POST /v1/auth/logout` | | 204；立即失效，不等資料庫，寫不成的之後自己補 |
| `GET /v1/me` | | `{id, email, interviews_left}` |
| `DELETE /v1/me` | `{confirm: "<自己的 email>"}` | 204；雲端資料全部刪除，付款紀錄只留依法要留的欄位並切斷和帳號的關聯 |
| `POST /v1/agreements` | `{privacy: <43 字>, terms: <43 字>}`，多的欄位、型別或長度不對、不認得的版本都回 400 | 204，沒有內容；重送也是 204，不多記。見「同意說明與條款」 |
| `PUT /v1/interviews/<uuid>` | `{kind: "interview"｜"practice"｜"prep"}` | `{id, kind, state: "open", charged}`；同一個 id 重送結果相同，不多扣；回 503、逾時或回覆遺失時，App 要用同一個 id 再送，不可以換新的；kind 不同回 409；新的一場要先同意現行的說明與條款，不然 403 `agreement_required` |
| `POST /v1/interviews/<uuid>/messages` | Claude Messages API 的內容 | 成功時逐段原樣轉送 SSE |
| `POST /v1/interviews/<uuid>/end` | | `{id, state: "ended", charged}`；重送結果相同 |
| `POST /v1/admin/accounts/<uuid>/reload` | `Authorization: Bearer <管理通道專用密鑰>` | 204；重新從資料庫讀這個帳號的停用與登入狀態，立即生效。只給管理指令用；沒帶或不對回 404，不透露有這條路徑；不會改任何資料，可重複呼叫。場次那一半還沒收到（要靠鬧鐘補送）就回 503 |
| `POST /v1/admin/runs/<uuid>/check` | 同上 | 204；網站自己的資料庫裡有這一次營運動作（見「營運工具」的「先確認是同一個環境」）。沒有回 409 `conflict`，資料庫連不上回 503。什麼都不改 |
| `POST /v1/admin/accounts/<uuid>/flush` | 同上 | 204；這個帳號還沒寫進資料庫的扣場都寫好了。沒寫完回 503。給代為退款用 |
| `POST /v1/admin/site/reload` | 同上 | 204；全站物件重新讀 AI 的停止開關，下一題就生效。讀不到回 503，照上次的 |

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
| 403 | `agreement_required` | 還沒同意現行的說明與條款；只有開新的一場會遇到。訊息「請先在 App 閱讀並同意最新的隱私權告知與服務條款。」 |
| 403 | `signup_stopped` | 營運停止新的註冊；只有 `POST /v1/auth/token` 的新使用者會遇到 |
| 429 | `daily_limit` | 今天的次數用完（`interview` 20 場、`practice` 3 次、`prep` 10 次），明天就能再開；不帶 `retry-after` |
| 429 | `spend_limit` | 到達個人或全站費用上限；AI 停止，App 其他功能照常 |
| 429 | `too_fast` | 同一帳號任意 60 秒內超過 30 題（`prep` 也算，被拒的題不算）；帶 `retry-after`（秒），等完就能再問。同一帳號同時上傳太多條也回這個（見「接線」）。`GET /v1/auth/start` 同一個 IP 太頻繁也回這個，等 60 秒 |
| 502 | `ai_failed` | AI 沒回應或拒絕；不含對方的原始錯誤 |
| 503 | `ai_stopped` | 營運停止 AI；「AI 目前暫停，其他功能照常。」逐字稿與 App 其他功能照常 |
| 503 | `unavailable` | 後端自己暫時不行，例如資料庫連不上；不含內部訊息 |

已經開始轉送後才出錯：送 `event: error`，`data: {"type":"error","error":{"type":"ai_failed"}}`，然後結束。

## 登入規則（App 與後端都要遵守）
- App 收到本機回呼時，先比對 `state` 和自己送出的一樣，才拿 code 去換；不一樣就丟掉並回到登入畫面。`state` 是 16 到 128 個英數字、`-`、`_`，其他回 400。
- App 同一時間只能有一個 `refresh` 在進行，其他請求等它的結果。`refresh` 的回應遺失時，下一次會被當成重用而登出，App 請使用者重新登入。
- `refresh` 從發出起 90 天沒用就失效（回 401）；每次換新重新起算。
- 管理指令改完資料庫（停用、登出裝置）一定要接著呼叫 `reload`；呼叫失敗就算這次管理動作沒完成，要重試。
- 只有管理的 `reload` 會等場次那一半收到新的狀態（最多 5 秒）：沒收到就回 503，待補照樣記著、鬧鐘照樣補送。這時登入那一半已經照資料庫改好，停用的人已經進不來。App 自己的路（登入、換新、登出、刪除帳號）不因此變慢或失敗：刪除時場次那一半沒收到照樣回 204，由鬧鐘補。

### 開始登入不留任何東西
- `start` 不用登入就能叫，所以不寫任何儲存、不呼叫全站物件、不碰資料庫；叫再多次也不影響別人登入。
- 給 Google 的 `state` 自己帶著 App 的 `challenge`、`state`、`port`、開始時間和隨機值，加密而且防改。被改、過期、拿別的憑證或別的用途簽出來的東西充當，一律回 400，不去問 Google。長度放不下 IV 加完整驗證碼的，解密之前就先擋掉（workerd 不檢查驗證碼有沒有被截短）。
- 和 Google 之間也用 PKCE（S256）；verifier 和 `nonce` 由伺服器密鑰和那個隨機值推導，verifier 不會出現在任何網址。
- 金鑰由 `GOOGLE_CLIENT_SECRET` 推導，`state`、`nonce`、verifier 各用各的一把，不直接拿密鑰當金鑰，不另設環境變數。換掉這個密鑰時，進行到一半的登入要重新開始。
- 同一個 `state` 只換得出一組登入，直到它過期都不能再用。Google 驗證失敗的不留任何東西，也不占名額。

### 登入碼
- 還沒用的登入碼過期後自己清掉（最多晚 30 秒），不等下一次登入；刪除帳號、停用帳號時，那個 Google 帳號還沒用的登入碼同時作廢並清掉個資。刪除或停用之前就開始、之後才走到 callback 或換碼的登入也回 400，要重新登入（用開始的時間比，同一毫秒算之後）；為此可以留一筆加鹽的 Google 帳號雜湊，最多 10 分鐘，不留 Email 或原始編號。
- 同一個 Google 帳號最多 5 個還沒換的登入碼。再發新的時，先作廢自己最舊的，再看全站名額；別人的不受影響，被作廢的換碼回 400。正在換的不作廢，也不算在這 5 個裡。

### 上限與時限
- 全站同時最多 5000 個還沒換的登入碼（Google 驗證成功之後才有，換掉或過期就空出，過期最多晚 30 秒）。滿了 callback 回 503 `unavailable`、不轉址、什麼都不存：`state` 沒過期的話，回 Google 再同意一次就能繼續。開始登入、已經拿到登入碼的、登入中的人、登出、停用、刪除都不受影響。
- 用過的 `state` 只留雜湊，到它過期為止，不算在名額裡。清理的鬧鐘兩次至少隔 30 秒，分批讀，不一次載入全部；沒有東西要清就不排。同一個 IP 的次數由入口限制（見「接線」），不在登入模組裡。
- `/v1/auth/*`、`/v1/me`、管理的 `reload` 每個請求 8 秒內一定有回應（見「接線」的「最多等 8 秒」），含排隊、跨物件呼叫、等 Google；超過回 503。鬧鐘在背景補做的可以到 13 秒。時限到了還沒開始的工作不再做。物件在時限前做完的，Worker 照它的結果回，不會因為回程晚一點就先回 503。提交已經送出、結果不明的 `refresh` 照「回應遺失」處理。
- 資料庫連線不足時，等一下自己再試一次，還是不行才回 503。每個帳號物件最多 1 條連線；一筆交易逾時，只關它自己的連線，不影響別人正在做的。
- 換碼要先讓 code 作廢，才把憑證交出去。同一個 code 正在換的時候，另一個請求回 400。code 或舊 `refresh` 剛作廢而回應超時或遺失，或原本的請求還在跑就重送，憑證都救不回來：App 請使用者重新登入。
- 刪除帳號的交易最晚在時限前 3 秒放棄，留時間再查一次。提交可能還在路上，所以刪除的交易一開始就先拿這個帳號的資料庫鎖 `pg_advisory_xact_lock(hashtextextended('auth:<帳號編號>', 0))`，補查（包括鬧鐘、`reload`、`refresh` 的）也先拿同一把，等刪除有了結果才讀；不可以用扣場的 `quota:`，拿著它的時候也不去拿扣場的。查到真的刪掉了就回 204 並立即失效；連不上或到時限還等不到才回 503，這時舊憑證先一律不認（401），由鬧鐘或下一次 `refresh` 查清楚；其實沒刪掉的話，原本的登入恢復，不會被登出。
- 不是開發環境時，`DATABASE_URL` 必須是 Neon 的連線池網址（主機第一段以 `-pooler` 結尾），或這台電腦；不合的話登入一律 503。入口更嚴，不收這台電腦（見「接線」）。

## 扣場規則
- `interview`：第一次送出文字（`content_block_delta` 的 `text_delta`）時扣 1 場。同一個 id 之後不再扣。沒出現過文字就不扣。場次結束後才出現的第一個字也要扣，所以 `end` 回的 `charged` 之後可能從 false 變 true。
- 扣場不能只靠 `firstText`：它可能晚到或失敗。`settle` 也帶「這一題送出過文字沒有」，在釋放占用的同一步先扣場；兩條路走同一個只算一次的扣場，順序顛倒也不會多扣、漏扣或讓餘額變負。占用已經逾時釋放之後才到的 `firstText` 或 `settle`：剩下的場數（扣掉進行中的）還夠才扣，不夠就只記費用、不扣場，餘額任何時候都不能變負。
- 扣場（`firstText`）與結算（`settle`）叫不到帳號物件時，隔 0.05、0.3、1.5、5、15 秒各再試一次，等待合計約 22 秒，再不行就放棄；平台在回答結束後最多再等 30 秒，每次又都卡很久的話，後面幾次可能來不及。兩個都一直失敗才會漏掉這次扣場（同一場後面有文字仍會扣），費用照預扣的金額在 10 分鐘後補記。
- `practice`：不扣場。每個帳號每天（台灣時間）最多 3 次，第 4 次開場回 429 `daily_limit`。
- `prep`（匯入履歷、整理職缺、事後檢討）：不扣場。每個帳號每天（台灣時間）最多 10 次，第 11 次開場回 429 `daily_limit`。
- `interview`：每個帳號每天（台灣時間）最多開 20 場，不論有沒有扣場，第 21 場回 429 `daily_limit`；同一個 id 重送不算次數。同時也沒有餘額時先回 402 `no_interviews_left`，因為等到明天也沒用。
- 一場開場後 4 小時自動結束。同一帳號同時最多 2 場 `interview` 或 `practice` 開著，第 3 場回 409；`prep` 另計，最多 2 個。
- 到期（開場後 4 小時）超過 7 天的場次紀錄從帳號物件的儲存清掉，資料庫不刪；清掉後同一個 id 仍不可重用（`open` 回 409），`grant` 回 404。
- 開場回 503、逾時或回覆遺失時，App 用同一個 id 重送就接回原場，到期時間不變；換新的 id 會多占一場，只剩 1 場時要等 4 小時。提交前已經過了時限就整筆退回，不留下場次；提交已經送出的可能成立，所以還是要用同一個 id。`end` 在物件裡找不到那一場時，拿帳號的鎖查資料庫：是自己的就結束它，不是才回 404；資料庫連不上回 503。
- 場次 id 不分大小寫，一律當成小寫。
- 資料庫卡住時，`open` 8 秒內回 503；`end` 已經記進待辦就照常回 200，之後補寫；其他不需要資料庫的事照常。卡住的寫入之後才做完，和補做的那次加起來也只算一次。
- 新帳號的場數是 0。
- 費用上限以台灣日期計算、隔天歸零：每個帳號一天 3 美元、全站一天 20 美元（可由設定調整）。`allow` 檢查「已記的費用＋在途各題的預扣＋這一題的預扣」，超過就拒絕；預扣是輸入估算（用最貴的快取寫入單價）加上 `max_tokens` 全部用完的金額；有長文單價的模型，只要「文字位元組數＋圖片數×4784」達到門檻就用長文單價預扣。`settle` 時換成實際金額；10 分鐘沒 `settle` 就照預扣的金額記成費用（見下）。所以同時送很多題也不會超過上限。
- 全站的今日費用與預扣放在一個全站共用的 Durable Object，`allow` 一併檢查；它連不上就回 503，不放行。今日累計與在途預扣都存在它自己的儲存裡，重啟後直接讀回，不查資料庫；儲存是空的才用 `ow.spend_total` 算一次，算好前回 503（只有第一次部署會是空的；儲存若真的遺失，在途的預扣救不回來，是已知限制）。帳號端送不到的 `settle` 要先存著，恢復後補送，同一個 `call` 不重複算；隔天才補到的屬於原本那天，不占今天的額度。分不清某一題是否已算過時，寧可多算；寫費用時斷線，但還查得到那次交易的結果，就照結果，不重複記。預扣是估算，實際帳單仍可能略高，最多差在途那幾題。
- 日期只往前走：時鐘倒退跨過台灣午夜時，費用仍算在已經到過的較晚那天，不歸零。全站物件只用自己的時鐘換日；帳號端送來的日期比全站的今天晚（時鐘稍快）時，算進全站的今天。
- `allow` 沒過的題沒有送出，不記費用，仍要 `settle` 帶 null。沒有放行過的 `call`，`settle` 什麼都不做：不記費用、不扣場、不留紀錄，帳號與全站的儲存都不會隨被拒的題數變多。例外：呼叫全站物件出錯或逾時的時候，不知道那邊占了沒有，被拒的題會在帳號物件暫存一筆「放掉預扣」待辦，全站恢復、送到後就清掉。
- 帳號物件的儲存與鬧鐘和登入模組共用：場次模組的鍵都以 `q:` 開頭，不動別人的鍵；鬧鐘只能設得更早，不刪除、不往後延，做完了也留著。鬧鐘響了但沒事可做時不出錯，也不再設新的；響過之後還有待補或在途的題，要再設下一個。鬧鐘只有一個，被別人提早後，原本較晚的時間就不在了：鬧鐘響時每一方都要做自己的檢查，並重設自己較晚的時間。
- 每個帳號任意 60 秒內最多嘗試 120 題（過的和被拒的都算），超過回 429 `too_fast`，不呼叫全站物件；因為這條被拒的不再算進 120。正常使用最多 30 題，碰不到。
- 用量看不懂（沒有這個模型、數字是負的、不是數字或缺漏）時，照這一題的預扣記。
- 用完的判斷在開場時：剩下的場數減去「開著還沒扣的 interview」小於 1 就回 402 `no_interviews_left`。已結束或到期但還有請求在途（那個 `call` 的 `allow` 過、還沒 `settle`）的也算占用，所以餘額不會變成負數。一題從送出到結束最長 5 分鐘（`src/contract.ts` 的 `SEND_MS`），超過就中止並 `settle`；`allow` 後 10 分鐘還沒 `settle` 就當作 Worker 中斷：釋放場次的占用，並把預扣記成費用，個人與全站都記，算在到期那一刻的台灣日期；要設鬧鐘，不等下一個請求。全站物件自己那份預扣到期時也直接記成費用，不等帳號端，兩邊同一題只算一次。之後才到的 `settle`：實際用量比預扣多，才在到的那天補記差額；比較少或是 null 都不退，寧可多算。

- 每次送給 AI 都要記費用，包括中途斷線、AI 沒給完整用量。輸入用 AI 回報的；沒回報就以送出的位元組數除以 2，圖片每張算 4784（官方文件的單張上限）。輸出只有收到最終用量（`message_delta` 的 `output_tokens`，而且後面有 `message_stop`）才照實際記，不封頂；其他一律記這一題的 `max_tokens`（AI 已回報得更多就照回報的），不論是 App 斷線或沒來讀、逾時、AI 中斷、還是 AI 給 error 事件。不可以用已收到的文字推算：App 可以不讀，思考內容也可能不回傳，那樣會少記、繞過每日上限。
- AI 明確拒絕（4xx、5xx）不記（`settle` 帶 null）。AI 回 3xx、連不上、或還沒回應 App 就斷線或逾時：可能已經收費，照上一條的估算記（輸出記 `max_tokens`）。送往 AI 之前 App 就斷線：不送、不記。
- AI 沒送 `message_stop` 就斷線，算中途出錯。
- 單價寫在 `src/contract.ts` 的 `PRICES`（每百萬 token 的美元：輸入、輸出、快取讀、快取寫），兩個模型都要有，金額由它計算，不接受呼叫端給的金額。
- 已知限制：刪除帳號再重新登入，每日次數與個人費用會歸零；全站上限仍然有效（`deleted_spend` 只留每日總數，不含身分；刪除後才到的費用由 `ow.add_deleted_spend(day, micros)` 加進 `settle` 那一天（台灣日期，只收今天與昨天）；拖到更晚才補得進去的就不記，只影響每日總數的統計，不影響當天的上限）。扣場時帳號已刪除就停止，不重試。

## 同意說明與條款
App 裡有兩份文字：隱私權告知（`privacy`）與服務條款（`terms`）。版本是那份文字的雜湊，43 個 base64url 的字（`A-Z a-z 0-9 - _`）。後端只認版本，不存文字，也不放草稿。檢查在 `test/agreements/`。

- `POST /v1/agreements` 先認人再看內容：沒登入一律 401。入口認人之後直接寫資料庫，不經過場次那一半。寫到一半帳號剛好被刪除也是 401。資料庫連不上回 503，兩個版本是同一列，不會只記一個；回覆遺失就再送一次。
- 內容超過 16 KB 和其他路徑一樣回 413。
- 認得的版本由設定決定（見「設定」），最後一個是現行的。不認得的回 400，什麼都不記。認得但不是現行的：204，照樣記下（那是他看到的版本），但不能拿來開場。
- 記的是帳號、兩個版本、資料庫自己的時間。只加不改，只有刪除帳號會刪：網站和營運沒有權限改或刪，資料庫擁有者會被觸發器擋下。觸發器防的是誤刪，擁有者刻意要繞過仍然做得到。同一組再送一次不多記，留著第一次的時間。
- **開新的一場**（三種 kind 都是）：要有一筆紀錄，兩個版本都是現行的；分在兩筆不算。沒有就 403 `agreement_required`，不扣場、不留場次、不算今天的次數。先後是 401 → 400 → 同一個 id 已經有的場次（照舊，不問）→ 403 → 其他（402、409、429）。查同意和寫場次在同一個交易。資料庫問不到是 503，不能當成同意過。
- 同一個 id 重送、`messages`、`end`、`me`、換新、登出、刪除帳號、付款與退款都不問。換了現行版本，開著的那一場可以繼續到結束，`messages` 不多等一趟、不查資料庫。
- 204 之後的下一次開場就生效，同一個帳號的每台裝置都算。部署了新的現行版本就要重新同意；設定改回舊的版本，以前同意過那一組的不用再同意。
- 刪除帳號時整列刪掉，重新登入是新帳號，要再同意。**還沒決定**：法律是不是要求帳號刪除後仍留下同意的紀錄，要問律師；要留的話得另外寫新的 SQL 檔。
- 營運工具不顯示同意的紀錄。紀錄（log）裡不能有版本、Email、帳號編號。
- 場次模組自己不知道有這件事：`makeAccount` 多一個選填的設定，由入口傳入現行的兩個版本；沒傳就不問（場次模組自己的檢查只套 0001）。入口一定要傳。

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
`Relay` 的規則：
- 建立時可以給 `waitUntil?: (work: Promise<unknown>) => void`。Workers 上每個請求各建一個 `Relay`（或 `makeMessages`），傳 `(p) => ctx.waitUntil(p)`；不可以直接傳 `ctx.waitUntil`，也不可以跨請求共用。
- `allow` 一通過、送往 AI 之前，就登記一個 `waitUntil`，直到這一題的 `firstText` 與 `settle` 都做完才結束，App 斷線時平台才不會先收掉。`allow` 沒過的，`settle` 帶 null 也要交給它。交出去的 promise 不可以失敗。
- `waitUntil` 自己丟錯時：`settle` 照樣做完剛好一次、照樣停掉送往 AI 的請求、回應不變、沒有未處理的錯誤。
- `makeMessages` 可以給 `admit?: (request, interview) => Promise<Grant>`，認人和找場次一次做完；沒給就先 `identify` 再 `grant`。拒絕的代碼與先後兩種都一樣：沒登入 401 → 不是自己的 404 → 已結束或到期 409，都過了才讀內容、檢查內容。
- 金鑰只送往 `https://api.anthropic.com/v1/messages`，不跟轉址（`redirect: 'manual'`），3xx 對 App 是 502 `ai_failed`。後端不自己重試，由 App 決定。
- 部署設定：相容日期要在 2026-11-17 以後，或開 `enable_request_signal`，否則 App 斷線時 `request.signal` 不會觸發。

每個介面都有假的替身（`src/fake/`），和真的程式通過同一套 `test/contract/*.ts`。中途斷線也要 `settle`，費用照轉送段落的規則算。

## 付款
應徵者用信用卡一次付清買 1 場 `interview`，NT$129（含稅）。綠界收款並開電子發票。程式在 `src/pay/`，資料庫部分在 `db/0002_pay.sql`，檢查在 `test/pay/`。

### HTTP
| 方法與路徑 | 誰 | 送 | 回 |
|---|---|---|---|
| `POST /v1/pay/link` | App（Bearer） | `{lang?: "zh"｜"en"}`，多的欄位回 400 | `{url, expires_at}`；`url` 是 `<PUBLIC_BASE_URL>/pay?ticket=<43 字>&lang=…`；付款關閉時回 503 `unavailable`，訊息「付款還沒開放。」 |
| `GET /v1/pay` | App（Bearer） | | `{open, price: 129, interviews_left, orders: [{trade_no, status, created_at, paid_at}]}`；最近 20 筆，加上所有 `paid` 與 `refunding`，新的在前；時間是 epoch 毫秒。`open` 是能不能買：付款關閉或暫停購買時是 false，其他照樣回。暫停購買時付款連結仍可用（看紀錄、退款） |
| `GET /pay?ticket=…` | 瀏覽器 | | 303 到 `/pay?lang=…` 並設 cookie；代碼不能用時 401 頁面。`HEAD` 與預先載入（`Sec-Purpose`）不能用掉代碼 |
| `GET /pay` | 瀏覽器（cookie） | | 付款頁；沒有 cookie 或過期是 401 頁面，寫明付款結果不受影響、請回 App |
| `POST /pay/buy` | 瀏覽器（cookie） | 表單 `form, lang, carrier, barcode` | 200 頁面，裡面是送往綠界的表單；填錯或手機條碼不存在回 400、手機條碼驗證太多次 429、手機條碼現在確認不了、排程停了或暫停購買 503、其他不能買 409，都回付款頁並保留填的內容 |
| `POST /pay/refund` | 瀏覽器（cookie） | 表單 `form, lang, order`（訂單 id） | 收下回 303 到 `/pay`；不能退 409、不是自己的 404、扣場還補不進去 503 |
| `POST /pay/notify` | 綠界 | 付款結果通知，最多 20,000 位元組 | 純文字 `1|OK`；不收一律 `0|Error`，不說原因 |

其他路徑與方法回 404 `not_found`（JSON）。表單最多 10,000 位元組，超過 413。

### 付款頁怎麼知道是誰
1. App 要一個連結，馬上用系統瀏覽器打開。網址裡只有一次性代碼，2 分鐘有效，沒有登入憑證、帳號編號與 Email。App 不記錄、不顯示這個網址。
2. 第一次打開就用掉代碼，換成 cookie `__Host-ow_pay`（`HttpOnly; Secure; SameSite=Lax; Path=/`，30 分鐘），網址上的代碼同時拿掉。這個 cookie 只能看、買、退自己的付款，不能叫 `/v1/*`。
3. 代碼與 cookie 在資料庫只存 SHA-256。一個帳號最多留 5 個，多的作廢最早到期的。停用、刪除帳號立即失效。登出 App 不會切斷已經打開的付款頁（最多 30 分鐘）：這是已知決定。
4. 頁面最上面、付款按鈕旁、前往綠界那一頁都寫出完整的帳號 Email。場次一定加到按下付款的帳號，和刷誰的卡無關。
5. 每個表單帶一個綁住這個 cookie 的 `form` 值，不對就 409。所以別的網站送不進來；同一個瀏覽器換了帳號，舊分頁按付款也不會買到別人的帳號。

### App 怎麼知道付好了
打開付款頁之後每 5 秒查一次 `GET /v1/pay`（最多 10 分鐘），視窗回到前景時也查一次。看到新的 `paid` 就更新剩餘場數。不用自訂網址協定，也不相信瀏覽器帶回來的結果。

### 頁面
- 繁中與英文（`lang=en` 是英文，其他是中文），錯誤與前往綠界那一頁也是；英文時送綠界 `Language=ENG`。320、375、1366 寬度可用；不靠腳本也能付款與退款。
- 訂單是 `<li data-order="<trade_no>">`，錯誤是 `role="alert"`。狀態的字：待付款／已付款／付款失敗／已逾時／退款處理中／已退款；Waiting for payment／Paid／Payment failed／Expired／Refund in progress／Refunded。
- 退款處理中要寫「已收到你的退款申請」，不能出現「已收到退款」這類會以為錢退好了的字。
- 手機條碼欄位一定在第一次送來的網頁裡，用 CSS 依選項顯示，不加 `required`，不等腳本。
- 發票從手機條碼改存綠界載具時，那張訂單要寫明已改存、寄到帳號 Email。
- 測試環境要標明；正式環境要寫收款單位的名稱與統一編號（英文頁可以只寫統一編號）。
- 標頭：`content-security-policy` 要有 `default-src 'none'`、`form-action 'self' <這個環境的綠界>`、`frame-ancestors 'none'`，腳本與樣式用 nonce；`cache-control: no-store`、`referrer-policy: no-referrer`、`x-content-type-options: nosniff`。Email 與使用者填的字都要跳脫。

### 付款成立
- 只有兩條路：綠界的通知，或排程查詢。兩條都先驗檢查碼與商店編號，再由 `ow.pay_paid` 核對訂單、金額、綠界編號；同一張只成立一次、只加一場。已付款但授權單號是空的，晚到而且驗證過的通知要補寫；補過就不能改。瀏覽器回來的內容一律不算。
- `SimulatePaid=1` 回 `1|OK`，不加場次。`10300066` 是結果未定，不算失敗。文件寫明沒付成的（`10100248`、`251`、`252`、`254`、`255`、`256`）記 `failed`。
- 待付款滿 10 分鐘開始查；下單一小時內每 10 分鐘、之後每小時；滿一天是 `expired`。每個帳號最近 1 小時內下單的待付款最多 5 張，超過回 409，請人稍後再試；頁面沒有繼續付款的按鈕，不能叫人完成其中一張。更早的不算，刷卡取消幾次的人等一下就能再買。另外，最近 24 小時內下單而沒付成的（待付款、`failed`、`expired` 合計）最多 20 張，超過一樣回 409、請人稍後再試；後來付成的不算。`failed` 與 `expired` 在下單 7 天內每 12 小時再查，後來付成照樣加場次；回頭查按帳號輪流，最久沒輪到的帳號先，一個帳號再多張也不會讓別人等（已刪除的帳號合起來算一個）。
- 停用的帳號照加場次。帳號已刪除就沒有地方加，直接進退款處理中，由排程全額退回，不開發票。
- 送綠界：`ChoosePayment=Credit`、`NeedExtraPaidInfo=Y`（通知與查詢才有授權單號，退款時核對用）、`UnionPay=2`（不收銀聯）、不用 `OrderResultURL`、不帶 Email 與帳號。
- 連綠界一律設逾時、`redirect: 'manual'`，不是 2xx 就當作沒有結果；等的時候不能開著資料庫交易。

### 退款
- 綠界的付款時間起 7 天（168 小時）內，而且那一場完全沒用過，才能全額退。用掉的先算贈送的，再照付款先後算買的。
- 進行中，或結束、到期未滿 10 分鐘的 `interview` 會占到那一筆時先不能退（`refund_open`）：可能還有題在途會扣場。
- 順序：先叫帳號物件 `flush()` 補寫扣場；它回 `true` 才算扣場都寫進資料庫了，回別的、叫不到都是 503、什麼都不動 → `ow.pay_refund` 拿和扣場同一把鎖，檢查並收回場次，提交 → 才去問綠界。
- **綠界的回應以實測為準**：文件和測試環境不同的地方，照 2026-12-28 在綠界測試環境的實測。還沒實測的（已關帳的退刷、下午的授權時間、刷卡失敗）照文件，看不懂就停手。
- **退款前看明細**：一律用訂單編號查 `/1.0.0/CreditDetail/QueryTrade`（文件 /9088/，網域 `ecpayment`，用付款那一組金鑰加密）。文件把它放在站內付 2.0 底下，但全方位金流的 /2894/ 也請特店用它查，實測一般信用卡付款查得到。不再用 /2894/，也不需要商家檢查碼。
- 明細的格式（實測）：查到時 `RtnMsg` 是空字串，沒有 `RtnCode` 這一欄，只有 `RtnValue` 與 `CloseData`；`TradeID`、`Amount`、`ClsAmt` 是數字，`AuthTime`、`Status` 是字串。沒有關帳紀錄時 `CloseData` 是空物件 `{}`，當成空清單；有的話是陣列，每筆的 `Amount` 是數字，退刷是負的。查不到（還沒付成或沒有這張）是數字 `10000185`（文件寫 `error_nopay`）。`RtnMsg` 不是空字串，或有 `RtnCode` 而不是 1，就是查不到，不可當成已退；其他形狀一律停手。
- **退款怎麼送**（文件 /2885/）：只認下面這些組合，字樣要完全一樣，每一筆都是全額；其他一律停手，記 `detail_missing`、`detail_unreadable` 或 `detail_unknown_state`。

  | 交易狀態 | 關帳紀錄 | 做什麼 |
  |---|---|---|
  | `Authorized` | 沒有 | 送 `N` |
  | `To be captured` | 一筆正的 `To be captured` | 送 `E`，再看一次、送 `N` |
  | `Operation canceled` | 一筆正的 `Operation canceled` | 送 `N` |
  | `Captured` | 一筆正的 `Captured` | 送 `R` |
  | `Cancelled`（實測）、`Canceled`（文件） | 沒有 | 已經退了 |
  | `Captured` 或 `To be captured` | 一筆正的 `Captured`，再一筆負的 `To be captured` | 已經退了（還沒實測） |
  | `Captured` | 一筆正的、一筆負的，都是 `Captured` | 已經退了（還沒實測） |

  還沒關帳就被人在後台退刷，明細是一正一負兩筆 `To be captured`。我們不會這樣送，結帳後會變怎樣也還不知道，所以停手等人結案。
- 時間限制（文件 /2885/）：20:15 到 20:30 不能呼叫，前後各留一分鐘；`E` 要在授權隔天 06:00 之後（都是台灣時間；實測手動關帳的當天就能送，不能推翻文件，照舊等）。沒到時間就停在 `refunding`，由排程接手。`N` 當天就能送（實測）。
- **明細和訂單對不上**：先核對、再看狀態。授權單號（`TradeID`，和存的比，前面的零去掉）、金額（交易與每一筆關帳紀錄）、授權時間（`AuthTime`，和付款時間差超過 1 天）只要一項不對，就不看狀態、不送任何動作、不當成退完，停在 `refunding`。記錄分別寫 `detail_auth_no_differs`、`detail_amount_differs`、`detail_auth_time_differs`，並用 `ow.pay_auth_bad(id, tries, now)` 記下來，`sweep()` 馬上列進清單（`kind: "auth"`，`since` 是第一次發現的時間）通知人；使用者按退款時發現的也要記，下一次排程就會列。人工更正單號，或結案後重新按退款時清掉。
- `AuthTime` 文件與實測（早上）都是 24 小時制。下午的還沒實測，所以舊明細（/2894/）範例的「2016/5/12 下午 07:09:17」也認，小時一位或兩位數都收（「下午 7:09:17」「2027/01/05 7:09:17」），其他寫法不猜。沒有或看不懂就是不確定：不送任何動作，停在 `refunding`，記 `detail_bad_auth_time`，滿 24 小時才列（`kind: "refund"`）。
- **授權單號**（`gwsr`）：通知與查詢訂單都會回（實測），有回就存。沒有的話，退款看明細時補上 `TradeID`；一定先核對過金額與授權時間才補，對不上的不能存。
- 查不到明細：照樣收下退款、停在 `refunding`，沒送過任何動作，排程每 10 分鐘再查一次；沒有單號的滿 1 小時列為 `auth`，有單號的滿 24 小時列為 `refund`。
- **人補的授權單號**（`auth_by_hand`）：明細查得到就會自己補，不必等人；查不到時人補了也還是要等明細，錢已在後台退了就直接結案（見「人工處理」）。補錯（和 `TradeID` 不同）照「對不上」停下，更正後排程接著退。補對了，但明細說已經取消或已經退了，不當成退完（記 `detail_done_by_hand_auth`）：停在 `refunding`，不再送動作，同樣用 `ow.pay_auth_bad` 記下來、馬上列為 `auth`，由人到後台確認後用 `ow.pay_close_refund` 結案。我們自己送出、綠界回成功的照樣算退完；送出後沒收到回覆、再查已經退了的，也要人確認。綠界自己給的單號不受影響：明細顯示已退就是退完。
- 綠界可能回重複的單號，付款照樣要記進去，所以 `auth_no` 不能加唯一索引。
- 結果不明就停在 `refunding`，場次不還，由排程接著做。只有第一次就被明確拒絕、再看一次明細也沒變，才把場次加回來。排程接手後被拒，不能當作沒退。

### 發票
- 開給個人，只有兩種：綠界載具（預設，寄到帳號 Email）與手機條碼。**不做捐贈與統一編號**，付款前寫在頁面上。要報公司帳的人目前不適用。
- 下單前用綠界的手機條碼驗證（文件 /7886/，`CheckBarcode`），一定要確定存在才放行：不存在的條碼，綠界照樣開得成發票（實測），之後就擋不住了。`RtnCode` 是 1 而且 `IsExist` 是 `Y` 才收；是 `N` 回 400，說查不到。連不上、財政部維護中、看不懂、綠界要求暫停中都不收，回 503，說現在沒辦法確認、沒有扣款，請稍後再試或改選綠界載具（中英文都要）。被擋的不成立訂單，填的內容留著。
- 問了但確認不了的，記一行 `[pay] buy 下單前的手機條碼 <固定的代碼>`（連不上 `no_answer`、看不懂 `barcode_unreadable` 等），不能有條碼與綠界的原文；存在、不存在、暫停中的不記。
- 每個帳號任意 60 分鐘內最多驗證 10 次（真的要去問綠界的才算；格式不對、選綠界載具、暫停中的不算），超過回 429，說明稍後再試或改選綠界載具。被擋的不算次數。先用 `ow.pay_check_barcode` 記一次、提交，再問綠界。次數用完時手機條碼照擋；選綠界載具本來就不用驗證，不受這個次數限制，照樣能付款，待付款的上限照舊。
- 驗證條碼收到 403：只暫停條碼驗證 30 分鐘，這段時間手機條碼不收，綠界載具、退款與發票照常。開發票時的再驗證也一樣，暫停中不問，當成問不到。
- 手機條碼的發票開不成：不存在的條碼不會被拒（實測只有格式錯會，`5000032`），這是萬一遇到時的退路。第 3 次以後還是被明確拒絕，就再驗證一次條碼：確定存在代表是別的原因（例如字軌用完），不換、等人處理；不存在或問不到，改存綠界載具重開，頁面告知。只是連不上不算被拒。
- 付款成立後由排程開，失敗不影響場次。自訂編號就是訂單編號，重試不變；重試前先查，不會開兩張。
- 退款完成才作廢；過了作廢期限（單數月 13 日）改開全額折讓。沒送過的不開；送過但不確定的先查清楚。沒有 Email 時折讓不通知（`AllowanceNotify=N`）。
- 折讓：每次先查發票，送出後 `RtnCode` 是 1 才算做成。沒收到回覆再送時，綠界回 `2000035`（可折讓的金額已經是 0），而且先查到的剩餘可折讓金額明確是 0，才當成已經折讓；沒折讓過的剩餘是全額（實測）。剩餘是空值、沒有這一欄，不可當成 0；其他代碼也不算，下次再試。

### 刪除帳號
訂單留下編號、金額、狀態、時間、綠界編號、發票種類與號碼、結案紀錄，和帳號的關聯清空。Email 與手機條碼只在發票還沒開好時留著，開好或退款完成就清掉。

沒刪帳號的，訂單上的 Email 與手機條碼副本也有期限：發票開好而且付款滿 7 天（不能再退），或退款與作廢／折讓都處理完，下一次排程就清掉。退款、折讓還沒處理完的留到處理完。沒付成的訂單，下單滿 30 天清掉（排程只補查 7 天內的）。
處理中的付款、退款、發票照樣由排程做完。刪除時還沒退款的已付款場次跟著作廢，App 要在確認刪除前說明。

### 排程
- Worker 的 `scheduled` 每 10 分鐘呼叫 `sweep()`：退款處理中的 → 發票 → 待付款的 → 失敗與逾時的。
- 四類各有自己的份：約 12、12、10、4 個綠界要求（做到一半的那筆做完）或 45 秒就停，所以待付款再多也擋不到別類，一次合計不超過 50 個。剩下的下次再做，也算跑完。個別問不到、403、對不上也算；資料庫出錯不算，`done` 是 false。
- **60 分鐘沒有跑完一次，就不能下單**；通知、看紀錄、退款照常。
- 綠界回 403：全部停 30 分鐘；只有驗證手機條碼收到的例外（見「發票」）。這時按退款會先收回場次，之後再送。
- `sweep()` 回傳並記錄卡滿 24 小時的退款與發票，以及授權單號有問題的退款：沒有單號、滿 1 小時還查不到明細的，明細和訂單對不上的，和人補的單號在明細上已經取消或退了的（後兩種馬上列）。

### 人工處理
`ow_ops` 的人員先用 `select * from ow.pay_stuck(now())` 看清單，到綠界後台確認那一筆，再執行下面其中一個。一定要在後台看到結果才動手，不能只看有沒有卡住。5 分鐘內剛送出的不能動。
| 情況 | 執行 |
|---|---|
| `auth`：沒有授權單號，後台查得到 | `select ow.pay_set_auth('<訂單編號>', '<授權單號>', '<理由>', now())`，查得到明細時排程接著退；一直查不到就到後台退好再結案。別張訂單已經有的單號不收（`auth_taken`，前面補零的算同一個） |
| `auth`：明細和訂單對不上 | 先到後台看是哪一項不對（記錄寫了）。是人工補的單號填錯：再執行一次 `ow.pay_set_auth`，填對的單號與理由；每次填的單號都留紀錄。綠界自己給的單號不能改（`auth_state`），到後台退好再結案 |
| `auth`：人工補的單號在明細上已經取消或退了 | 到後台確認這一筆真的退了，再結案「已退」 |
| `auth`、`refund`：錢已經在後台退了，或確定一毛都沒退 | `select ow.pay_close_refund('<訂單編號>', <true 已退｜false 沒退>, '<理由>', now())`；帳號已刪除的只能結「已退」 |
| `invoice`：手機條碼有問題 | `select ow.pay_invoice_ecpay('<訂單編號>', '<理由>', now())`，改存綠界載具，排程重開；先通知使用者 |
| `invoice`：字軌用完 | 到後台補字軌，不用執行什麼，排程會再開 |
| `invoice`：已經在後台自己開好 | `select ow.pay_invoice_by_hand('<訂單編號>', 'issued', '<發票號碼>', '<開立時間>', '<理由>', now())` |
| `invoice`：退款後自己作廢或折讓了 | 同上，狀態是 `'void'` 或 `'allowance'`，號碼與時間填 `null`。自己開的發票自訂編號不同，排程找不到，一定要由人作廢 |

套用 0003 之後改用營運工具，上面的 `<理由>` 只收代碼（見「營運工具」），文字會被拒（`reason_code`）。

誰、何時、做了什麼、理由都寫進訂單的 `closings`，只加不改。`at` 由營運填，另記資料庫自己的時間 `db_at`，兩者差很多時要查。

### 誰能做什麼
| 身分 | 可以 |
|---|---|
| `ow_app`（網站） | 讀自己的訂單（讀不到 Email、手機條碼、結案紀錄，也讀不到發票表，發票狀態與號碼由 `pay_orders` 給）；`pay_orders`、`pay_unfinished`（只回有沒有還沒做完的）、`pay_link`、`pay_open`、`pay_who`、`pay_check_barcode`、`pay_start`、`pay_refund_block`、`pay_refund`。加不了場次，寫不進付款、退款、發票結果 |
| `ow_pay`（收款） | 沒有任何資料表權限；只能執行 `pay_paid`、`pay_unpaid`、`pay_next`、`pay_paused`、`pay_auth_bad`、`pay_refunded`、`pay_refund_failed`、`pay_invoice_next`、`pay_invoice_done`、`pay_invoice_to_ecpay`、`pay_swept`、`pay_pause`、`pay_pause_barcode`、`pay_stuck` |
| `ow_ops`（營運，一人一個帳號） | 只有 `pay_stuck`、`pay_close_refund`、`pay_set_auth`、`pay_invoice_ecpay`、`pay_invoice_by_hand`；0003 之後加上「營運工具」列的函式 |

資料庫另外自己守住：一張訂單的場次合計只會是 0 或 1，狀態要相符，收回後餘額不能是負的；訂單與發票不能刪，下單內容與綠界編號不能改（人工補的授權單號例外，要和紀錄一起改）。上鎖順序是扣場的帳號鎖 → 帳號 → 場次帳 → 訂單 → 發票。

### 記錄
一律 `[pay]` 開頭，只有我方訂單編號與代碼。不能有 Email、手機條碼、卡號、金鑰、連結代碼、cookie、綠界的原文。通知裡的編號還沒核對過，不照抄，寫「沒有這張訂單，或資料對不上」。

### 設定
`PUBLIC_BASE_URL`（https，沒有路徑）、`PAY_DATABASE_URL`、`ECPAY_MODE`、`ECPAY_MERCHANT_ID`、`ECPAY_HASH_KEY`、`ECPAY_HASH_IV`、`ECPAY_INVOICE_MERCHANT_ID`、`ECPAY_INVOICE_HASH_KEY`、`ECPAY_INVOICE_HASH_IV`、`ECPAY_SELLER_NAME`、`ECPAY_SELLER_TAX_ID`（後兩個只有正式必填）、`PAY_SALES`。
- `PAY_SALES`：沒寫或 `on` 照賣；`off` 只停止下單，看紀錄、退款、通知、發票、排程照常。寫成別的先當作 `off`，記下變數名稱，排程照做但 `done` 是 false。
- 不需要商家檢查碼：`ECPAY_CREDIT_CHECK` 已經不用，舊的還留著、寫成什麼都不算錯，也不算有設定。
- 沒有任何 `ECPAY_*`：付款關閉，其他功能照常。還有待付款、退款中、發票沒處理完的，`sweep()` 回 `done: false`；要停賣請用 `PAY_SALES=off`，不要拿掉金鑰。
- 缺一部分、寫錯或混用：付款關閉，記下變數名稱，`sweep()` 回 `done: false`；不會讓整個後端停掉。
- `live` 只能配 `ENVIRONMENT=production`，`test` 只能配其他環境；`ENVIRONMENT` 沒寫就不開。
- `PAY_DATABASE_URL` 的使用者不能和 `DATABASE_URL` 一樣。正式與測試一定用不同的資料庫。

### 上線要做
1. 執行 `db/0002_pay.sql`，用 SQL 開放 `ow_pay` 連線；每位營運人員一個只屬於 `ow_ops` 的帳號。
2. `src/index.ts` 把 `/v1/pay*`、`/pay*` 接到 `handle`，`scheduled` 接到 `sweep()`，設定每 10 分鐘的 Cron。放上金鑰（secret）。
3. 確認排程跑完一次，再開放購買；設定 `done: false` 與 `stuck` 的通知。
4. 實測 Workers 方案夠不夠：免費方案一次 50 個對外要求、Cron CPU 10 毫秒，資料庫連線也要算。
5. 在綠界測試環境核對還沒驗到的：已關帳的退刷，明細的交易狀態與多出來那一筆長什麼樣子、再送一次會怎樣；還沒關帳就退刷的，結帳後變怎樣；下午付款的 `AuthTime` 是不是 24 小時制；刷卡失敗與取消 3D 驗證的查詢代碼；自動關帳的訂單當天能不能送 `E`；伺服器通知；個人發票的 `CustomerIdentifier` 與 `CustomerName` 可不可以空白；`Language=ENG`；折讓通知 `N`；付款頁的 `form-action` 會不會擋到綠界的轉頁。
6. 用正式金鑰小額實付、實退一次，看到發票開立與作廢，再公開。

## 資料表（schema `ow`，一次建好）
`accounts(id, email, google_sub, disabled_at)`、`agreements(account_id, privacy, terms, created_at)`（同意了哪兩個版本；同一個帳號同一組只有一列；網站只能讀自己的、新增前三欄，時間由資料庫填，其他身分都沒有權限）、`logins(account_id, refresh_hash, family, revoked_at)`、`interviews(id, account_id, kind, ended_at, charged_at)`（主鍵 `account_id＋id`）、`credits(account_id, delta, interview_id)`（場次帳，網站只能新增 -1；`unique(account_id, interview_id)` 確保只扣一次）、`spend(account_id, day, micros)`、`orders(account_id, trade_no, amount, status, …)`、`pay_invoices(order_id, status, number)`、`pay_links(hash, account_id, kind, expires_at)`、`pay_barcode_checks(account_id, at)`（只留一小時內的，不存條碼；刪除帳號時一起刪）、`pay_state`（見「付款」）、`audit(account_id, action)`（登入、登出、停用、刪除、扣場、管理動作；`action` 是 `login`、`logout`、`disable`、`delete`、`charge`、`admin`；不含內容；資料庫限定只能是這些值）、`deleted_spend(day, micros)`。各表另有時間欄位。`credits.interview_id` 有值時一定是同一帳號真的場次（外鍵）；`open` 要先寫好場次。
- 交易裡一律先寫 `credits` 再改 `interviews`，和刪除帳號的順序一致。同一帳號的開場與扣場由它的 Durable Object 排隊。
- 「只加不改」是對網站帳號而言。刪除帳號由 `ow.delete_account()` 執行：場次帳、登入、同意的版本、場次、費用整列刪除，`orders` 留下依法要留的欄位並清空 `account_id`，`audit` 留一筆不含身分的刪除紀錄。
- 建帳號、用 Google 識別碼或 refresh 找人、加總全站費用，都走 `security definer` 函式，`search_path` 固定為 `pg_catalog, pg_temp`（`pg_temp` 一定在最後），並收回所有人建立暫存物件的權限。刪除帳號時，費用從實際刪掉的列加總，不能先讀再刪。
角色：`ow_app` 只能經 RLS 存取 `app.me` 那個帳號；`ow_admin` 給管理指令，每個動作都記一筆；停用記 `disable`，其他記 `admin`；網站不能用管理員連線。

### `db/0004_agreements.sql`
- 新增 `ow.agreements`，開 RLS；兩個版本由資料庫限定是 43 個 base64url 的字。改、刪、清空用觸發器擋，連擁有者與超級使用者也擋（防誤刪，防不了擁有者刻意繞過）。換掉 `ow.delete_account`：多刪這張表，其他不變。別的表、函式、權限都不動。
- **先套用 0004 再部署新程式**：舊程式在 0004 上照常（資料庫不擋沒同意的場次，由程式擋）。順序反了，`POST /v1/agreements` 與開新的一場回 503，不會不問就開；其他照常，補套用之後不用重新部署。
- 先設好 `PRIVACY_VERSIONS`、`TERMS_VERSIONS` 再部署：沒有的話新程式全部 503。
- 換文字的順序：先部署後端，把新版本加在最後、舊的留著；再發新的 App。中間新 App 還沒到的人開不了新的一場。拿掉舊版本之後，還拿著舊文字的 App 會收到 400。
- 回復檔 `db/rollback/0004_agreements.sql` 要比 0003 的先執行，而且先把網站換回舊程式。已經有任何一筆同意就拒絕，什麼都不動：紀錄不能丟，而且舊程式在 0004 上照常，不用回復。

### 上線前在真的 Neon 上驗一次
`scripts/verify-db.ts` 在另一個用完就丟的 Neon 專案跑隔離與並行，走連線池，用後端真的三個物件；怎麼跑見 `STAGING.md`，檢查在 `test/staging/verify.test.ts`。只收空的或它自己準備過的資料庫，只放虛構資料，只印檢查名稱與代碼。最後一行是 `VERIFY cases=N` 才算過，上線前一定要有；加了新的 SQL 檔要重跑。每張表、每一項權限都從資料庫目錄和 `db/*.sql` 讀出來，新的表不用另外登記；必填欄位只收幾種值的，要在它的 `SAMPLE` 加一行，不然那張表會沒過。`grant`、`revoke` 要寫在行首、不放進函式或 `do`，它才讀得到。

## 接線
四個模組接成同一個 Worker。入口是 `src/index.ts`，設定是 `wrangler.jsonc`，檢查在 `test/join/`。入口只負責分路、建物件、檢查設定與通知；規則都在各模組裡，不重寫一份。

### 分路
| 路徑 | 交給 |
|---|---|
| `/v1/auth/*`、`/v1/me`、`POST /v1/admin/accounts/<uuid>/reload` | 登入 `createAuth(env).handle` |
| `POST /v1/agreements`、`PUT /v1/interviews/<uuid>`、`POST /v1/interviews/<uuid>/end` | 入口自己認人、讀內容，呼叫場次的 `open`、`end`；`agreements` 直接寫資料庫 |
| `POST /v1/interviews/<uuid>/messages` | 轉送 `makeMessages(…)`，用 `admit` 併成一趟（見「每題等幾趟」），每個請求各建一個，傳 `waitUntil: (p) => ctx.waitUntil(p)` |
| `POST /v1/admin/accounts/<uuid>/flush`、`POST /v1/admin/site/reload`、`POST /v1/admin/runs/<uuid>/check` | 入口自己比對 `ADMIN_KEY`，呼叫帳號物件的 `flush`、全站物件的 `reload`；`check` 只用 `DATABASE_URL` 問 `ow.run_open(run)` |
| `/v1/pay`、`/v1/pay/*`、`/pay`、`/pay/*` | 付款 `createPay(env).handle` |

- 其他路徑或方法一律 404 `not_found`，不說明原因；`/v1/payments`、`/payment` 這種只是開頭像的也是。
- 沒接住的錯誤回 503 `unavailable`，紀錄只寫錯誤種類，不寫 `message`（可能帶連線字串或內容）。
- 紀錄裡不能有查詢字串、cookie、`code`、`state`、付款代碼、Email、憑證、題目與回答。
- `GET /v1/auth/start` 先用 `START_LIMIT.limit({ key: <cf-connecting-ip> })` 限制每個 IP，超過回 429 `too_fast`、`retry-after: 60`，不碰登入物件；只限這一條路。限制器自己壞掉時照常放行，登入模組還有自己的名額。Cloudflare 的計數是各機房分開的大概值，擋得住狂送就好。

### 每題等幾趟
送往 AI 之前，先後只等下面這些，多一趟就算錯（`test/join/speed.test.ts` 數的是來回次數，不是秒數）：
1. Worker → 帳號物件：認人，同一趟回這一場的 `Grant`。只查記憶體；登入那一半沒過就不看場次。
2. Worker → 帳號物件：`allow`；裡面帳號物件 → 全站物件：`reserve`。

- 等停用通知的那一個呼叫和第 2 趟同時送出，不另外等。送出之前 Worker 對帳號物件最多就這 3 個呼叫。
- 第 1、2 趟不能再併：預扣要看內容多大，而內容要確認身分與場次之後才讀，不然沒登入的人也能叫後端收 6 MB。中間這段時間停用、刪除或結束場次的，由 `allow` 擋下。
- `reserve` 一定要在送往 AI 之前有結果，不能先送再補：同時送很多題就會超過上限。
- 帳號物件在 `reserve` 之前等自己的儲存寫完，不用改成同時：平台本來就會等寫入確認才讓呼叫離開物件，省不到，當機時反而可能少一筆預扣。
- 全站物件每次 `get` 都帶 `{ locationHint: 'apac' }`（只有第一次建立時有用，不知道哪一次是第一次）。帳號物件不指定，平台會建在第一次登入的人附近。
- 開場、結束、付款不在每一題的路上，不用併。

### 持久物件
| 綁定 | 類別 | 名稱 | 裡面 |
|---|---|---|---|
| `ACCOUNTS` | `Accounts` | 帳號編號 | 登入 `objects.ACCOUNTS` 與場次 `makeAccount` |
| `SIGNINS` | `Signins` | `all` | 登入 `objects.SIGNINS` |
| `SITE` | `Site` | `all` | 全站費用 `makeSite` |

- 三個都從 `src/index.ts` 匯出、`extends DurableObject`、方法在類別的原型上（跨物件只叫得到原型上的方法），照 `test/workerd/outer.ts`。
- `Accounts` 的儲存兩邊共用：登入的鍵 `a:`、場次的鍵 `q:`。不可以 `deleteAll()`、不可以刪鬧鐘或往後延。
- 兩邊共用一個鬧鐘，後寫的會蓋掉較早的。所以三個物件都在建構時（`blockConcurrencyWhile`）把鬧鐘時間讀進記憶體；交給兩邊（與自己補設時）的 `setAlarm` 同步比較，沒有鬧鐘或新的更早才直接設；`getAlarm` 讀同一個記憶體。鬧鐘響時先把記憶體清成沒有（平台已經清掉），設失敗也清掉。同一個物件裡只能有這一份，不可以有人繞過它直接用平台的儲存設鬧鐘。
- 寫待辦與設鬧鐘要在同一步送出，中間不可以有 `await`：平台只保證同一步的寫入一起存好，隔開就可能待辦在、鬧鐘不在。寫完就當掉、重開之後，不用等有人再用，鬧鐘也會補做。
- `alarm()`：登入的 `alarm()` 與場次的 `flush()` 同時跑，各自接住錯誤，一邊出錯或很慢都不擋另一邊；兩邊都做完才結束。有一邊出錯時，入口補設 60 秒內的鬧鐘再做一次，`alarm()` 本身不丟錯（平台只重試 6 次，之後就不再響）。`Site` 也一樣。
- 登入模組改變帳號狀態時，會在自己的佇列裡等場次的 `setState`。所以 `setState` 直接交給場次，不可以排登入的隊，也不可以放進 `blockConcurrencyWhile`，不然兩邊互等。
- 停用、刪除帳號後，下一個請求就被拒；正在轉送的那一題也立刻中止，當作 App 斷線（費用照記、該扣的場照扣）。做法由入口決定，例如帳號物件讓轉送中的題等在那裡，`setState` 收到停用或刪除時叫醒。等待不可以拖慢送往 AI；等待本身出錯（物件重開）不能中止回答，要重新去等，之後才停用的一樣要停；題做完就放掉，不能越積越多。登出一台裝置不中止正在轉送的那一題。另外組一個 `Request` 帶中止訊號時，做完之前要握著它：Node 會回收沒人握著的，中止就傳不到。
- 跨物件的代理出過錯就不能再用：每次都重新 `get`，不存起來跨請求用。場次物件拿到的 `site` 也是。
- 每個物件給場次與全站費用用的資料庫連線最多 1 條，`prepare: false`、`fetch_types: false`，閒置就關。對方不出聲時要放手，那個請求回 503，下一個用新的連線：帳號物件的要比 8 秒短（例如 `query_timeout: 5`、`cancel_timeout: 1`），全站費用與排程的可以約 10 秒。
- 場次、全站費用與付款的連線都要設 `connect_timeout: 3` 與固定的 `backoff: 0.5`。資料庫接起連線又正常關掉時（連線池重啟、滿載），套件預設自己重試、間隔一路拉長到 20 秒：`connect_timeout: 10` 實際可能拖到 28 秒才放棄，恢復後還要再等最多 20 秒才肯連。設好後約 3 秒回 503，恢復後 2 秒內就能用。
- `connect_timeout: 3` 還沒有對過免費資料庫的冷啟動：休眠後喚醒可能超過 3 秒，第一個請求會回 503。放上測試環境要實測（放著等它休眠再打，量幾次），超過就調整，但整個請求仍在 8 秒內。
- **最多等 8 秒**：使用者按下去的每一條路，從收到要求到回覆最多 8 秒，含登入、同意、開場、結束、看訂單、付款頁、下單與退款，不論資料庫是連不上、連著但不出聲，或綠界不回。用收到要求的時間算一個時限，每一步都拿它，不是每一步各有自己的上限。
- `POST /messages` 的 8 秒只算認人、找場次與 `allow`，算到被拒或送往 AI 為止，**不含 App 上傳內容的時間**。上傳另外最多 60 秒，連續 15 秒完全沒有新資料就提早停，兩種都回 503 `unavailable`；讀完才接著算 `allow` 剩下的時間。上傳時不佔資料庫連線、場次的鎖與預扣。App 斷線就立刻停。
- **同一個帳號同時最多上傳 4 條**，第 5 條不讀內容，回 429 `too_fast`、`retry-after: 2`。讀完並檢查完、內容不對、逾時、斷線都馬上空出來，等 AI 回答時不算。4 的理由：同一個帳號最多開著 2 場 `interview`／`practice` 加 2 個 `prep`，一場一次只問一題；設 2 的話，面試中同時整理職缺就可能擋到答案。**只算同一個 Worker 執行個體裡的**（Cloudflare 可能把同一個帳號分到好幾個），用來保護那一個的記憶體，不是全站準確的上限；全站的量由費用上限與每 60 秒的題數管。
- 關連線不可以再多等。排程與鬧鐘可以較長。
- 時限到了回可以再試的 503（App 是 `unavailable`；付款頁說暫時不能使用），不可以說成失敗。「這一次沒有扣款」只有按下單、而且確定沒有建單時才說；按退款時沒有讀到訂單現在的狀態，一律說「還不能確定」（見下面），不可以說錢沒有動：連按兩下時前一次可能已經收下。`POST /messages` 的 `allow` 逾時，由帳號物件自己記下要放掉預扣，不是由 Worker 丟下不管。
- 綠界太慢時，退款已經收下就先回處理中，剩下的用 `waitUntil` 在背後做，沒做完由排程接；驗證手機條碼問不到就照「發票」的問不到處理。
- 按退款時資料庫或帳號物件連不上、還沒送出退款，或補寫扣場沒做完，回 503 可以接受，但這一次不能動錢、場次、訂單。一樣先拿鎖重讀訂單，照下一條的說法回；使用者再按一次就照正常規則：沒用過的退好而且只退一次，用過的回 409。只是慢、不是斷線時不可以回 503。
- 退款送出了（`ow.pay_refund`）卻沒收到資料庫的回覆：可能已經收下，不可以說「暫時不能使用」。先關掉那條連線，換一條新的，先拿同一把 `quota:<帳號編號>` 鎖再重讀訂單（還在路上的提交有了結果才讀得到）。退款處理中或已退款就照常轉回付款頁、顯示處理中；還是已付款才可以說「錢和場次都沒有變動」；重讀也失敗就回 503，說「還不能確定退款有沒有收到。請稍後重新整理付款頁；訂單若仍是已付款，請再按一次。重按不會退兩次。」（英文同義），不說失敗，也不說沒有變動。不可以叫人不用再按：有些路其實沒有送出（認人就失敗、扣場補寫不進去又讀不到訂單），不再按會錯過 7 天。
- 不論斷在哪裡，場次只收回一次、錢只退一次。綠界退成了、寫回資料庫之前斷線：停在退款處理中，下次排程看明細記為已退，不再送；人補的授權單號不自己記，轉給人看（`auth`）。
- 付款用的 `quota(id)` 就是帳號物件的代理；退款前的 `flush()` 是真的跨物件呼叫。

### 排程
每 10 分鐘（`*/10 * * * *`）呼叫一次 `sweep()`，也叫全站物件重讀一次 AI 的停止開關（各做各的，一邊出錯不影響另一邊；讀不到不另外通知，設定不對時不讀）。`done` 是 false、`stuck` 有東西、或設定不對，就通知：`console.error` 一行，開頭是 `[alert]`；有設 `ALERT_URL` 再送一次 `POST`，內容是 `{"text": "…"}`（只有種類、訂單編號、時間、設定名稱與固定的原因），逾時 10 秒、不跟轉址。送不到只記 `[alert] not delivered`，不影響排程，也不寫網址。付款關閉、也沒有沒做完的訂單時不通知。一次都沒跑成功過就不能下單（見「付款」）。
- 一次最多列 20 張，超過的寫還有幾張（`and 5 more`）。`auth`（授權單號要不到或不符）排最前面，最近發現的先列；其他的從卡最久的列起。紀錄那一行用同樣的順序。
- 和付款無關的設定不對（費用上限、AI、Google、管理密鑰、同意的版本、綁定）：網站照樣全部 503，但 `sweep()` 照跑，不然已經付的錢沒人補；通知同時列出設定與卡住的訂單。`ENVIRONMENT`、`DATABASE_URL` 付款也要用，不對時不跑，只通知。
- 沒設 `ALERT_URL` 時不會有人主動收到通知，要自己去看：Cloudflare 後台 → Workers & Pages → 這個 Worker → Observability（Logs），搜尋 `[alert]`、`[config]`；或在終端機用 `wrangler tail --env <環境> --search "[alert]"` 看即時的。紀錄只留幾天（依方案，上線前確認），所以開放收款之前要設好 `ALERT_URL`。通知超過 20 張時，完整清單用 `select * from ow.pay_stuck(now())` 看。

### 設定
| 名稱 | 沒有或不對時 |
|---|---|
| `ENVIRONMENT`（`development`、`staging`、`production`）、`DATABASE_URL`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`ANTHROPIC_API_KEY`、`ADMIN_KEY`、綁定 `ACCOUNTS`、`SIGNINS`、`SITE`、`START_LIMIT` | 所有路徑都回 503 `unavailable` |
| `PRIVACY_VERSIONS`、`TERMS_VERSIONS`（認得的版本，用逗號分開，最後一個是現行的） | 同上。中間有空白、空的一格、長度或字不對、重複都算寫錯 |
| `SPEND_PER_ACCOUNT_DAY_MICROS`、`SPEND_GLOBAL_DAY_MICROS`（選填，正整數，百萬分之一美元） | 沒有就用 `src/contract.ts` 的預設；寫錯同上，不能當成沒有上限 |
| `PAY_DATABASE_URL`、`PUBLIC_BASE_URL`、`ECPAY_*`、`PAY_SALES` | `ECPAY_*` 全空＝付款關閉；寫錯只關付款，其他照常 |
| `ALERT_URL`（選填，https） | 沒有就只寫紀錄；不是 https 就不送，紀錄寫名稱 |

- 缺什麼寫在紀錄：`[config] ` 加上全部有問題的名稱，一次列完，不寫值。名稱後面只有一種固定原因：`(channel_binding)`。給外面的 503 內容和平常一樣，不寫名稱。全是空白的也算沒有。
- 不是 `development` 時，`DATABASE_URL` 與 `PAY_DATABASE_URL` 只收 Neon 的連線池（主機第一段以 `-pooler` 結尾、在 `neon.tech` 底下），而且要有剛好一個 `sslmode=require`；`host` 參數一律不收。
- 兩個連線字串（開發環境也是）的 `channel_binding` 只能沒寫、`prefer` 或 `disable`；`require`、寫兩個或看不懂的都不收。資料庫套件（postgres 4.4.0）在 Workers 裡拿不到伺服器憑證，遇到 `require` 會丟 `CHANNEL_BINDING_REQUIRED`，每個要用資料庫的請求都變成 503。在真的 workerd 裡確認過，含加密連線；`test/join/binding.test.ts` 守著，哪天失敗就代表套件支援了。`DATABASE_URL` 不合全部 503；`PAY_DATABASE_URL` 不合只關付款並通知。
- **上線設密鑰時**：Neon 後台複製的網址結尾通常是 `?sslmode=require&channel_binding=require`，要刪掉 `&channel_binding=require`、留下 `sslmode=require`，兩個連線字串都要。連線一樣加密。
- `env.deps`（`{now, fetch}`）只給檢查用：正式的設定只有文字和綁定，給不了函式。

### `wrangler.jsonc`
- `main` 是 `src/index.ts`；相容日期在 2026-11-17 以後（App 斷線才停得掉；本機的 miniflare 要到下一段資料送不出去才知道斷了，馬上知道與否要在測試環境實測）；`nodejs_compat`；每 10 分鐘的排程；三個類別用 `new_sqlite_classes` 建立（免費方案只有這種）。
- 有 `staging` 與 `production` 兩個環境，沒有不分環境的正式設定。綁定、變數、必要密鑰的名稱兩邊都要寫（wrangler 不會從上層帶下來），`START_LIMIT` 的 `namespace_id` 兩邊不同，每 60 秒最多 20 次。
- `PRIVACY_VERSIONS`、`TERMS_VERSIONS` 不是密鑰，寫在 `vars`。`staging` 用編的版本；`production` 在文字核准之前不寫，所以正式環境開不起來。編的版本不能放進 `production`。
- 密鑰只在 `secrets.required` 列名稱，值用 `wrangler secret put` 設定。檔案裡沒有帳號代碼、金鑰、連線字串。
- 平台自己的紀錄會帶完整網址：`observability` 要關掉 `invocation_logs` 與 `traces`，並開 `redact_query_string`；不開 `logpush`、不接其他紀錄服務。

## 營運工具（`db/0003_ops.sql`）
營運人員在自己的電腦執行 `node scripts/ops.ts <指令>`，沒有網頁後台，`src/` 不能引用它。檢查在 `test/ops/`。

### 指令
| 指令 | 做什麼 |
|---|---|
| `account <帳號編號｜訂單編號｜Email>` | 查帳號：Email、建立與停用時間、剩餘場次、今天的 AI 費用 |
| `orders <同上>` | 查訂單，新的在前，最多 50 筆；附現在為什麼不能退 |
| `ai-cost <從> <到>` | 每天全站的 AI 費用（含已刪除的帳號），和這段期間用最多的 20 個帳號；最多 92 天 |
| `status`、`stuck`、`log [筆數]` | 兩個開關；卡住的付款（`ow.pay_stuck`）；操作紀錄（預設 50，最多 500） |
| `refund <訂單編號>` | 代為退款 |
| `account-stop｜account-start <帳號編號｜訂單編號>` | 停用、恢復帳號 |
| `ai stop｜start`、`signup stop｜start` | 全站停止、恢復 AI 或新的註冊 |
| `close-refund <訂單編號> refunded｜not-refunded`、`set-auth <訂單編號> <授權單號>`、`invoice-ecpay <訂單編號>`、`invoice-hand <訂單編號> issued <號碼> <開立時間>`、`invoice-hand <訂單編號> void｜allowance` | 「人工處理」的四個函式，規則不變。開立時間沒寫時區就是台灣時間 |

- 退款與處理卡住的只收訂單編號。同一個 Email 可能有好幾個帳號，所以 Email 只能用來查。
- **會改資料的**要 `--reason <代碼>`，而且同一行再加 `--yes` 才做。沒加時在交易裡做一次再全部取消，說出現在的狀態、會改成什麼、做不做得到，並印出這是哪個網站（主機）與哪個資料庫（主機與名稱，不印帳號密碼）；不改資料，也不呼叫網站。
- **個資預設遮住**：Email 只留第一個字加 `***`，處理紀錄不顯示。`account`、`orders` 加 `--reveal --reason <代碼>` 才看得到，那一次另外記成 `account.reveal`、`orders.reveal`。手機條碼、Google 識別碼怎樣都不顯示；帳號刪除了的訂單不顯示 Email。先記好結果才印，記不到就不印。
- 要追查時加 `--ticket <內部單號>`：英數字與連字號，1 到 32 字，要有數字，數字合計少於 8 個（免得貼到電話）。
- 結束碼：0 做完；1 沒做、沒做完或不確定；2 打錯，印用法，不連資料庫。多的、重複的、缺值的參數都算打錯。
- 失敗只印固定的句子，不印資料庫的原文。印出來的字先去掉控制字元。

### 每個動作都留紀錄
- 三個交易：`ow.ops_begin` 先記一筆並提交 → 做 → `ow.ops_end` 記結果。開頭記不到就什麼都不做。成功是 `done`，只看不做是 `preview`，其他是拒絕或失敗的代碼。只有開頭沒有結果的，`log` 寫「沒有結果，要去查」。
- `ow.ops_log` 只加不改，連資料庫擁有者也改不了：時間、誰（資料庫帳號）、動作、對象、理由代碼、單號、結果。每一欄都檢查格式，放不進文字與個資。對象是訂單編號、帳號編號、日期範圍或開關名稱；Email 換成帳號編號，找不到寫 `unknown`，不只一個寫 `multiple`。帳號刪除後編號還在，但已經查不到是誰。
- 除了四個舊函式與 `pay_stuck`，每個函式都要帶 `run`：自己開的、已經提交、10 分鐘內、還沒結束、動作與對象都相同，不然是 `ops_run`。
- 理由不對、單號不對也記一筆（`reason_code`、`bad_ticket`），不留下送來的內容。

理由和公司版同一套代碼：
| 動作 | 可以用 |
|---|---|
| 查詢（只有 `--reveal` 必填） | `customer_request`、`investigate`、`security`、`legal`、`other` |
| `refund` | `customer_request`、`duplicate`、`our_error`、`legal`、`other` |
| `account.stop` | `customer_request`、`abuse`、`security`、`legal`、`other` |
| `account.start` | `customer_request`、`our_error`、`resolved`、`legal`、`other` |
| `ai.stop` | `maintenance`、`cost`、`abuse`、`security`、`legal`、`other` |
| `signup.stop` | `maintenance`、`abuse`、`security`、`legal`、`other` |
| `ai.start`、`signup.start` | `resolved`、`maintenance`、`our_error`、`restored`、`other` |
| `invoice-ecpay` | `barcode_invalid`、`ecpay_checked`、`customer_request`、`our_error`、`other` |
| `close-refund`、`set-auth`、`invoice-hand` | `ecpay_checked`、`customer_request`、`duplicate`、`our_error`、`restored`、`legal`、`other` |

訂單的 `closings` 存代碼對應的固定句子：客戶要求、重複付款、我們弄錯了、濫用、資安問題、維護、AI 費用異常、法律要求、問題已經處理好、查問題、已經在綠界後台核對過、手機條碼不能用、還原後照紀錄補記、其他（依序是 `customer_request`、`duplicate`、`our_error`、`abuse`、`security`、`maintenance`、`cost`、`legal`、`resolved`、`investigate`、`ecpay_checked`、`barcode_invalid`、`restored`、`other`）。

### 先確認是同一個環境
資料庫和網站的設定可能配錯（一個正式、一個測試）。這時 `flush`、`reload` 照樣回 204，其實什麼都沒發生。所以 `refund`、`account-stop｜start`、`ai stop｜start`、`signup stop｜start` 加了 `--yes` 之後：
- 記好開頭（已經提交）之後、其他任何事之前，先呼叫 `runs/<run>/check` 一次。`run` 是剛剛才在這個資料庫產生的隨機編號，所以網站查得到，就一定是同一個資料庫。不用存在資料庫裡的固定識別碼：複製或分支出來的資料庫會帶著同一個。
- `ow.run_open(run)`：有這個開頭、10 分鐘內、還沒有結果才是 true。只給 `ow_app`，只回是或不是。
- 409：`wrong_site`，結束碼 1，說設定配錯、列出兩邊是哪裡。每個指令都一樣：資料庫沒改，也不再呼叫網站。
- 其他（404 密鑰不對或網站是舊版、503、連不上）是確認不到，`site_unchecked`，結束碼 1：
  - `refund`、`account-start`、`ai start`、`signup start`：不做，資料庫沒改，也不再呼叫網站。
  - `ai stop`、`signup stop`、`account-stop`：緊急停止不能等網站，照樣改資料庫，提交後照樣呼叫 `reload`（停止註冊沒有）。`reload` 是 204（或沒有 `reload`）就再 `check` 一次，也是 204 才算確認，記 `done`、結束碼 0；配錯的網站 `reload` 也會回 204，所以不能只看它。不然記 `site_unchecked`；再問時是 409 就記 `wrong_site`，要說資料庫已經改了。資料庫自己拒絕的（例如 `not_found`）照原來的代碼，什麼都沒改。
  - 停止了而沒有確認到，要說清楚：哪個資料庫（主機與名稱）已經改好；網站沒有確認；設定沒配錯的話最晚什麼時候生效；再執行同一行；停 AI 又很急就到 Anthropic 後台停用金鑰。
  - 最晚生效：AI 約 10 分鐘（排程重讀；網站自己連不到資料庫時不會停，要停用金鑰）；註冊馬上；帳號的登入、換新、開新的場、付款馬上擋，已經登入、場次開著的最晚 15 分鐘（`access` 到期，換新時會查資料庫）。
  - 改資料庫時斷線：三個停止都說「不確定」，叫人再執行同一行，不能說沒有做。
- 處理卡住付款的四個指令只碰資料庫，不查，網站壞了也能用。

### 代為退款
1. 確認環境之後，先呼叫 `flush`，讓還沒寫進資料庫的扣場寫好。不是 204 就停在這裡：`flush_failed`，什麼都沒改。
2. `ow.ops_refund`：和使用者自己退款同一份規則、同一把鎖，時間用資料庫的。拆出共用的函式，不抄第二份。差別只有：停用的帳號也能退；帳號刪除了是 `account_gone`；`tried_at` 留空；`closings` 記一筆 `refund`。`done` 和退款同一個交易。
3. 送到綠界、開折讓或作廢都由原本的排程做。營運的電腦沒有綠界金鑰，也不呼叫綠界，所以要說「錢還沒有退」。
- 再做一次是 `refund_state`，不會退兩次。提交後斷線，用 `ops_end` 問有沒有做完；也問不到就說「不確定有沒有做完」，結束碼 1。

### 停用與恢復帳號
- 確認環境之後（停用時確認不到也照做，見上），`ow.ops_set_account` 改資料庫（`audit` 記 `disable` 或 `admin`），提交後呼叫原有的 `reload`，204 之後才記 `done`。
- `reload` 沒成功：`reload_failed`，結束碼 1，說「還沒生效，請再執行同一行」。資料庫已經改好，再做一次不多記 `audit`、不改停用時間，但一定再呼叫 `reload`。
- 恢復之後要重新登入。付款、退款與刪除帳號的規則不變。

### 全站停止
| | 停止 AI | 停止註冊 |
|---|---|---|
| 擋在哪裡 | 全站物件的 `reserve`，回 `ai_stopped` | `ow.sign_in`，沒有帳號的人回 `signup_stopped`，不留下帳號 |
| 多久生效 | 指令說做完時，下一題就擋（呼叫 `site/reload`，8 秒內有結果） | 提交後馬上 |
| 照常的 | 登入、開場、結束、付款、退款；已經送往 AI 的那一題答完、照樣記費用 | 已經有帳號的人登入與其他全部 |

- `makeSite` 多一個選填的 `aiOn()`，由入口傳入，用一個交易問 `ow.switch_on('ai')`；沒傳就沒有這個開關（場次模組自己的檢查只套 0001）。開關存在全站物件的記憶體與儲存，每題不多等一趟、不查資料庫。重開後照上次的。
- 從來沒讀到過（剛部署）的時候，問題等第一次讀完再決定：同時來的共用那一次，每題最多等 3 秒；讀不到或太久才回 503，不送往 AI，下一題再試。讀到過之後每一題都不等，正在重讀也不等，照上次的。只有開關這樣；今天的費用還沒算好的照舊馬上回 503。
- `site/reload` 每次都重新讀，不能共用更早開始的那一次，不然會讀到停止之前的。失敗時照上次的，工具記 `reload_failed`，再執行同一行。排程每 10 分鐘也重讀，所以網站連得到資料庫的話最晚約 10 分鐘會生效。
- `status` 顯示資料庫裡的設定；剛才的 `reload` 有沒有成功要看 `log`。
- 少了開關那一列當作停止。資料庫連不上時這個工具不能停 AI，要到 Anthropic 後台停用金鑰。

### 身分與設定
- 每人一個資料庫登入，`NOINHERIT`、只屬於 `ow_ops`、沒有其他權限；工具連線後先查，不符就不做。`ow_ops` 沒有任何資料表權限。`ow_app`、`ow_pay`、`ow_admin` 都叫不到營運的函式；`ow_app` 只多兩個唯讀的 `ow.switch_on(name)`、`ow.run_open(run)`。
- 營運的電腦要設 `OPS_DATABASE_URL`、`OPS_SITE_URL`、`OPS_ADMIN_KEY`（就是 `ADMIN_KEY`）。缺一個就不連線，不改用別的變數；密鑰不能寫在指令裡，不印出來。不是這台電腦的，網站只收 `https`，資料庫一定驗證憑證；呼叫網站不跟轉址、最多等 10 秒。
- `scripts/ops.ts` 匯出 `ops(args, { on, admin, say, where })`（回結束碼；`on.tx(做的事)` 是一個交易，做的事拿到 `q(SQL, 參數)`、已經切成 `ow_ops`，`admin(路徑)` 送 `POST`、回狀態碼，`say` 印一行；另外收 `where: { site, database }`，是要印的網站主機與資料庫主機、名稱）與 `openDb(網址)`（回 `{ tx, end }`，身分不符就丟錯）。

### 資料庫
`db/0003_ops.sql`：
- 新增給網站的 `ow.switch_on(name)`、`ow.run_open(run)`。
- 新增 `ow.ops_log`、`ow.ops_switches`（`ai`、`signup` 兩列），都開 RLS。
- 給 `ow_ops`：`ops_begin(action, target, reason, ticket)`（回 `run, code`）、`ops_end(run, code)`（已經有結果回 false）、`ops_account(run, key)`、`ops_orders(run, key)`、`ops_ai_cost(run, from, to)`、`ops_status(run)`、`ops_history(run, limit)`、`ops_refund(run, trade_no)`、`ops_set_account(run, key, active)`、`ops_switch(run, name, stopped)`。
- 換掉 `ow.sign_in`（先看有沒有帳號，再看開關）、`ow.pay_refund_block` 與 `ow.pay_refund`（改叫共用的規則，結果不變）、`ow.pay_note`（理由只收代碼，存句子）。函式一律固定 `search_path`、收回 `public`。
- 先套用 0003 再部署新程式：舊程式在 0003 上照常。
- 回復檔 `db/rollback/0003_ops.sql` 要比 0002 的先執行：`ops_log` 有任何一列就拒絕，什麼都不動；不然刪掉上面的，四個函式換回原文。

## 範圍
`src/contract.ts`、`src/fake/`、`test/contract/`、`db/`、`src/index.ts`、設定檔只由總控改。`cloud:auth`→`src/auth/`、`cloud:relay`→`src/relay/`、`cloud:quota`→`src/quota/`、`cloud:pay`→`src/pay/`、`cloud:ops`→`scripts/ops.ts`，各自的測試在 `test/<名稱>/`。
