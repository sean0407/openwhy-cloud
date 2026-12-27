# 應徵者後端：介面約定

App 與後端、後端各模組之間的約定。改這份要先經總控，並同時改約定測試。程式在 Cloudflare Workers（TypeScript）與 Neon Postgres。

## 不變的規則
1. AI 金鑰只在後端。App 拿不到，也不出現在回應、錯誤訊息或紀錄。
2. 題目、回答、履歷、截圖只經過，不寫進資料庫、紀錄或錯誤回報。資料庫只有帳號、登入、場次、金額與用量數字。
3. 每題之前不等資料庫：場次開始時一次核准；之後每題只查記憶體中的帳號狀態（每個帳號一個 Durable Object），而且和送往 AI 同時進行，查完才放行第一個字。
4. 登出、停用、刪除帳號後，下一個請求就失效，不等憑證過期。
5. 一個帳號只看得到自己的資料。資料庫也用 RLS 擋，不只靠程式。

## HTTP
全部 `https`、JSON、UTF-8。登入後帶 `Authorization: Bearer <憑證>`。沒列到的路徑回 404 `not_found`。

| 方法與路徑 | 送 | 回 |
|---|---|---|
| `GET /v1/auth/start?challenge=<S256>&port=<1024-65535>&state=<隨機>` | | 302 到 Google；完成後 302 到 `http://127.0.0.1:<port>/?code=…&state=…`（只允許這個位址） |
| `POST /v1/auth/token` | `{code, verifier}` | `{access, access_expires_at, refresh}`；code 只能用一次，60 秒內有效 |
| `POST /v1/auth/refresh` | `{refresh}` | 同上；舊 refresh 立即作廢，再拿舊的來用就登出這台裝置 |
| `POST /v1/auth/logout` | | 204 |
| `GET /v1/me` | | `{id, email, interviews_left}` |
| `DELETE /v1/me` | `{confirm: "<自己的 email>"}` | 204；雲端資料全部刪除，付款紀錄只留依法要留的欄位並切斷和帳號的關聯 |
| `PUT /v1/interviews/<uuid>` | `{kind: "interview"｜"practice"}` | `{id, kind, state: "open", charged}`；同一個 id 重送結果相同，不多扣；kind 不同回 409 |
| `POST /v1/interviews/<uuid>/messages` | Claude Messages API 的內容 | 成功時逐段原樣轉送 SSE |
| `POST /v1/interviews/<uuid>/end` | | `{id, state: "ended", charged}`；重送結果相同 |

`messages` 的限制：`stream` 必須是 `true`；`model` 只收允許的清單；`max_tokens` 1 到 2048；內容最大 6 MB；只轉送 `model、max_tokens、system、messages、stream、thinking、output_config` 這幾個欄位，其他回 400。

錯誤一律 `{"error": {"code": "…", "message": "給人看的一句話"}}`：

| HTTP | code | 意思 |
|---|---|---|
| 400 | `bad_request` | 內容不對 |
| 401 | `signed_out` | 沒登入、登出或停用 |
| 402 | `no_interviews_left` | 場次用完 |
| 404 | `not_found` | 沒有，或不是自己的（兩者回應相同） |
| 409 | `conflict` | 同一個 id 用在不同用途，或場次已結束 |
| 413 | `too_large` | 太大 |
| 429 | `spend_limit` | 到達個人或全站費用上限；AI 停止，App 其他功能照常 |
| 429 | `too_fast` | 帶 `retry-after` |
| 502 | `ai_failed` | AI 沒回應或拒絕；不含對方的原始錯誤 |

已經開始轉送後才出錯：送 `event: error`，`data: {"type":"error","error":{"type":"ai_failed"}}`，然後結束。

## 扣場規則
- `interview`：第一次送出文字（`content_block_delta` 的 `text_delta`）時扣 1 場。同一個 id 之後不再扣。沒出現過文字就不扣。
- `practice`：不扣場。每個帳號每天（台灣時間）最多 3 次，第 4 次開場回 402。
- 一場開場後 4 小時自動結束。同一帳號同時最多 2 場開著。
- 用完的判斷在開場時：剩下的場數減去「開著還沒扣的 interview」小於 1 就回 402。

## 內部模組
```ts
type Account = { id: string; email: string };
interface Auth { identify(request: Request): Promise<Account | null> }           // 只查記憶體狀態，不查資料庫
type Grant = { interview: string; account: string; expiresAt: number };
interface Quota {
  open(a: Account, id: string, kind: 'interview' | 'practice'): Promise<{ grant: Grant; charged: boolean }>; // 可以查資料庫
  allow(g: Grant): Promise<void>;            // 每題呼叫；不查資料庫；不行就丟 ApiError
  firstText(g: Grant): Promise<void>;        // 扣場；可重複呼叫，只算一次；失敗要能補做，不擋住文字
  settle(g: Grant, usage: Usage): Promise<void>; // 記費用；在回應結束後做
  end(a: Account, id: string): Promise<{ charged: boolean }>;
}
interface Relay { send(g: Grant, body: Checked, signal: AbortSignal): Promise<Response> }
type Usage = { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; micros: number }; // micros＝百萬分之一美元
class ApiError extends Error { status: number; code: string }
```
每個介面都有假的替身（`src/fake/`），和真的程式通過同一套 `test/contract/*.ts`。中途斷線也要 `settle`，用已知的用量。

## 資料表（schema `ow`，一次建好）
`accounts`（email、google_sub、停用時間）、`logins`（refresh 的雜湊、家族、作廢時間）、`interviews`（id＋account_id 為主鍵、kind、開始、結束、扣場時間）、`credits`（只加不改的場次帳：+買、+退、-用；`interview_id` 唯一確保只扣一次）、`spend`（帳號、日期、百萬分之一美元）、`orders`（欄位先留給付款）、`audit`（誰在何時做了什麼，不含內容）。
角色：`ow_app` 只能經 RLS 存取 `app.me` 那個帳號；`ow_admin` 給 Sean 的管理指令；網站不能用管理員連線。

## 範圍
`src/contract.ts`、`src/fake/`、`test/contract/`、`db/`、`src/index.ts`、設定檔只由總控改。`cloud:auth`→`src/auth/`、`cloud:relay`→`src/relay/`、`cloud:quota`→`src/quota/`、`cloud:pay`→`src/pay/`、`cloud:ops`→`src/ops/`，各自的測試在 `test/<名稱>/`。
