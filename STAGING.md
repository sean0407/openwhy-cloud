# 測試環境：從零到可用

狀態：2026-12-29 第一次建好並部署（步驟 1 到 6），`/v1/me` 回 401；Google 登入還沒設。約定以 `CONTRACT.md` 為準，這裡只寫步驟。

- 只用 Cloudflare Workers 與 Neon 的免費方案，不升級、不綁信用卡。只放虛構資料，不登入真的使用者。
- 只新增三樣東西：Worker `openwhy-cloud-staging`、Neon 專案 `openwhy-staging`、一個 Google OAuth 用戶端。帳號裡原有的都不動；名稱已經有人用就停手，不覆蓋。
- 密鑰的值只在管線裡經過，不顯示、不寫檔案、不貼到聊天。以下指令都在 repo 根目錄、同一個 zsh 視窗執行，先跑一次：

```sh
set -o pipefail
export WRANGLER_SEND_METRICS=false
export CLOUDFLARE_ACCOUNT_ID=…   # 只有一個以上的 Cloudflare 帳號才要；只留在這個視窗，不寫進 repo
```

## 步驟

「還原」是指只退這一步；全部拆掉見最後。

| # | 做什麼 | 誰做 | 費用 | 還原 |
|---|---|---|---|---|
| 1 | 登入兩個服務：`npx wrangler login`、`npx --yes neon@9.25.0 auth`，在瀏覽器按同意 | Sean | 無 | `npx wrangler logout`；Neon 後台撤銷 CLI 的授權 |
| 2 | 確認名稱沒人用：`npx wrangler deployments list --env staging` 要說找不到這個 Worker；Neon 後台沒有 `openwhy-staging` | 總控 | 無 | 只讀，不用還原 |
| 3 | Neon 後台按 New Project：名稱 `openwhy-staging`、免費方案、地區選新加坡。**不要複製畫面上的連線字串**，只記下專案編號 | Sean | 無 | 刪掉這個專案 |
| 4 | 建資料表並交出密鑰（指令 A） | 總控 | 無 | 刪掉 Neon 專案、`npx wrangler delete --env staging` |
| 5 | 部署假 AI 的版本（指令 B） | 總控，Sean 同意後 | 無 | `npx wrangler rollback --env staging`；第一版就用 `npx wrangler delete --env staging` |
| 6 | 確認活著（指令 C） | 總控 | 無 | 只讀 |
| 7 | 量測（指令 D），約 40 分鐘 | 總控 | 無 | 腳本自己刪掉虛構帳號；中斷就再跑一次 |
| 8 | 建 Google 用戶端並交出密鑰（見「只有 Sean 能做的事」） | Sean | 無 | 刪掉那個用戶端 |

### 指令 A：資料庫與密鑰

```sh
npx --yes neon@9.25.0 connection-string --project-id <專案編號> \
  | node scripts/staging-db.ts \
  | npx wrangler secret bulk --env staging
```

- 用專案擁有者、不經過連線池的連線。在同一個交易裡依序執行 `db/` 裡還沒套用的 SQL 檔（`0001_core.sql`、`0002_pay.sql`、`0003_ops.sql`、`0004_agreements.sql`），再用 SQL 開放 `ow_app` 登入。角色一律由 SQL 建立：從 Neon 後台或 API 建的會跳過每個帳號的資料隔離。
- `ow_admin`、`ow_ops`、`ow_pay` 都不能登入。要測付款時才開 `ow_pay`，並設定 `PAY_DATABASE_URL` 與綠界的測試金鑰。
- 自動改成連線池的主機、只留 `sslmode=require`（Workers 做不到 `channel_binding`）。
- `ADMIN_KEY` 隨機產生；`ANTHROPIC_API_KEY` 是假的字樣；Google 的兩個先放 `not-set-yet`，第一次才放。
- Worker 還不存在時，wrangler 會先建一個空的。中途失敗就整行重跑：資料表已經有就不再建，只換密碼。
- **資料庫早就建好、只差新的 SQL 檔時**：一樣先整行重跑，螢幕會說套用了哪幾份，看到缺的那幾份（`0003_ops.sql`、`0004_agreements.sql`）再做指令 B。順序不能反：新程式在舊資料庫上讀不到停止開關，每一題都會回 503；沒有同意的表，開不了新的一場。密碼和 `ADMIN_KEY` 會跟著換。

### 指令 B：部署

```sh
npx wrangler deploy --dry-run staging/index.ts --env staging   # 只在這台電腦打包
npx wrangler deploy staging/index.ts --env staging
```

說明與條款的版本（`PRIVACY_VERSIONS`、`TERMS_VERSIONS`）寫在 `wrangler.jsonc` 的 `staging`，都是編的；測試用的 App 要送一樣的版本才開得了場。量測腳本登入後也要先同意，版本讀同一份 `wrangler.jsonc`，所以改了版本要先重新部署再量。兩個設定缺了或寫錯，每一條路都回 503，`[config]` 會寫是哪一個。

要退回上一版程式時不用動資料庫：舊程式在 `0004_agreements.sql` 上照常。有人同意過之後，`db/rollback/0004_agreements.sql` 會拒絕執行。

一定要寫 `staging/index.ts`。漏寫就會部署真的後端：它拿假的金鑰去問 Anthropic，會被拒絕，不會產生費用，但量不到東西。

### 指令 C：確認

```sh
export STAGING_URL=https://openwhy-cloud-staging.<子網域>.workers.dev
curl -s -o /dev/null -w '%{http_code}\n' "$STAGING_URL/v1/me"      # 401：設定都對。503：看 npx wrangler tail --env staging 的 [config]
curl -s -o /dev/null -w '%{http_code}\n' "$STAGING_URL/__fake/"   # 404：沒有管理密鑰就像沒有這條路
```

### 指令 D：量測

先換一把只留在這個視窗的管理密鑰，量完關掉視窗就沒了。

```sh
export MEASURE_ADMIN_KEY=$(openssl rand -hex 24)
printf %s "$MEASURE_ADMIN_KEY" | npx wrangler secret put ADMIN_KEY --env staging
npx --yes neon@9.25.0 connection-string --project-id <專案編號> | node scripts/measure-staging.ts
```

本機先跑一遍（真的 workerd 與 Postgres，不連外；資料夾用完自己清）：`node scripts/measure-staging.ts --local=<空的暫存資料夾>`。

### 指令 E：營運工具（要試才做）

1. 用資料庫擁有者連線，替每位營運人員各建一個登入。密碼用 psql 的 `\password` 設，不要寫在 SQL 裡：

   ```sql
   create role <英文代號> login noinherit;
   grant ow_ops to <英文代號>;
   ```

   角色一樣只能用 SQL 建。代號只能用英數字、`-`、`_`，會永久留在操作紀錄，不要用 Email。
2. 在自己的電腦設 `OPS_DATABASE_URL`（這個登入）、`OPS_SITE_URL`（`$STAGING_URL`）、`OPS_ADMIN_KEY`（和 Worker 的 `ADMIN_KEY` 一樣），執行 `node scripts/ops.ts status`。不加參數會印用法。三個都要是測試環境的；會改資料的指令加 `--yes` 後會先請網站確認是同一個資料庫，配錯就不做（`wrong_site`）。
3. 沒設定付款時這裡不跑排程，所以不會每 10 分鐘重讀停止開關。`ai stop` 說「還沒生效」或「網站沒有確認」時一定要再執行同一行，工具說的約 10 分鐘在這裡不算數。

還原：`drop role <英文代號>`。有操作紀錄之後，`db/rollback/0003_ops.sql` 會拒絕執行。

## 假的 AI

`staging/index.ts` 包在真的後端外面，`src/` 一行都不改；只有送往 Anthropic 的要求換成假的回答，登入、扣場、上限、記帳、斷線都走真的程式。

正式環境為什麼用不到它，三道各自獨立：
1. 正式環境的程式裡沒有它：`wrangler.jsonc` 的 `main` 是 `src/index.ts`，`src/` 不引入它，打包後也找不到它的字樣。
2. 就算有人拿它部署到正式環境，`ENVIRONMENT` 是 `production`，每一條路都回 503，不會給假的答案，也不會扣場。
3. 放了真的 Anthropic 金鑰（`sk-ant…`），它一樣回 503。

同一個進入點另有幾條 `/__fake/…` 的測試用路徑，都要管理密鑰，也受上面第 2、3 道限制：直接問假的 AI、查它何時停、替虛構人發登入碼。登入碼只發給當場編出來的 `measure-…@example.com`，不能指定是誰，所以登不進既有帳號。

檢查在 `test/staging/`。

## 量得到與量不到

- 「後端多花」是認人、扣場、記帳、資料庫的時間。假的 AI 就在同一個 Worker 裡，**不含** Worker 到 Anthropic 的網路時間；那一段要等有真的金鑰才量得到。
- 斷線的時間含一次查詢來回，是上限。
- 腳本每一步都有時限，測試環境總共最久 60 分鐘；逾時會印出卡在哪一步並以非 0 結束。沒清完的虛構帳號，下次執行會先清掉。
- Worker 中斷：假的 AI 故意把 CPU 用完，讓平台中斷它。平台沒有中斷時，腳本會寫明那兩行不算數。
- 免費方案每個要求的 CPU 只有 10 毫秒、對外要求 50 個。後端本身超過時會看到中斷或 1102 錯誤，那就是「免費方案不夠」的答案，要回報，不要自己升級。

## 上線前驗資料庫

隔離與並行平常只在本機的 Postgres 測，沒有 Neon 的連線池（一個交易換一條連線）。上線前和每次加了新的 SQL 檔，在**另一個用完就丟的 Neon 專案**跑一次，約 5 分鐘、不用費用。不要用測試或正式環境的專案。

1. 專案擁有者在 Neon 後台建專案 `openwhy-verify`（免費方案、新加坡、不開 Neon Auth），只記下專案編號。
2. 在 repo 根目錄的同一個 zsh 視窗執行。第一行只取出主機名稱，要親眼和後台那個專案的對過，再貼到第二行：

   ```sh
   set -o pipefail
   npx --yes neon@9.25.0 connection-string --project-id <專案編號> | sed -E 's#.*@([^/:?]+).*#\1#'
   npx --yes neon@9.25.0 connection-string --project-id <專案編號> | node scripts/verify-db.ts --throwaway=<主機>
   ```

3. 最後一行是 `VERIFY cases=…` 才算過，把那一行記下來。沒過的那一項會寫 `沒過` 和代碼，結束碼 1；同一個專案可以直接重跑。第一行會印網路來回幾毫秒，150 以內比較穩；代碼是 `CONNECTION_CLOSED`、`57P01` 這類是中途斷線，不是資料外洩，直接重跑。跑的時候不要讓電腦睡眠或換網路。
4. 用完由專案擁有者在 Neon 後台刪掉 `openwhy-verify`。

它用擁有者的直連網址照 `db/` 建資料表，再用 `ow_app`、`ow_pay` 走連線池的網址，跑後端真的登入與扣場程式。連線字串只在管線裡，不印、不存；只印檢查名稱與代碼。

開始之前先確認是可以丟的資料庫，不是就印 `沒有做：` 和代碼，什麼都不改：

| 代碼 | 意思 |
|---|---|
| `usage`、`confirm` | 沒有用管線、參數不對，或 `--throwaway=` 和主機不一樣 |
| `not_neon`、`pooled`、`no_ssl` | 不是 Neon 的網址、是連線池的網址、沒有 `sslmode=require` |
| `not_owner` | 不是這個資料庫的擁有者 |
| `not_empty`、`ow_in_use` | 裡面有別的東西，或已經有 `ow_` 開頭的角色，而且不是這支工具準備的（它準備過的有一張 `public.openwhy_verify_only`） |
| `real_data`、`shared` | 準備過之後又放了別的帳號，或同一個專案的別的資料庫也在用這些角色 |
| `busy` | 另一次還在跑 |

## 免費額度（2026-12-28 查官方文件）

| 服務 | 額度 | 超過時 |
|---|---|---|
| Workers | 每天 10 萬個要求、每個要求 10 毫秒 CPU、每個帳號 5 個排程 | 要求失敗，不收費 |
| Durable Objects | 每天 10 萬個要求、13,000 GB-s、寫 10 萬列 | 操作失敗，不收費 |
| Neon | 每個專案每月 100 CU 小時、1 GB；閒置 5 分鐘就睡 | 資料庫停到下個月，不收費 |

- 額度是整個 Cloudflare 帳號共用的：帳號裡別的 Worker 也在用，排程也占掉 5 個名額中的 1 個。部署前先看後台目前用了多少。
- 每 10 分鐘的排程會一直叫醒 Neon，一個月約吃掉九成額度。所以沒設定付款時，`staging/index.ts` 不跑排程。

## 只有 Sean 能做的事

1. 在瀏覽器同意 `wrangler login` 與 `neon auth`（步驟 1）。Cloudflare 帳號還沒有 `workers.dev` 子網域的話，在 Workers 頁面取一個。
2. 在 Neon 後台建專案，把專案編號給總控（步驟 3）。
3. 說「可以部署到測試環境」。這是新服務第一次對外公開。
4. 要測登入時，在 Google Cloud Console：
   1. 「Google Auth Platform」→「Audience」：維持 Testing，把自己的測試帳號加進 Test users。
   2. 「Clients」→「Create client」→ Web application，名稱 `openwhy-staging`。
   3. 「Authorized redirect URIs」填 `https://openwhy-cloud-staging.<子網域>.workers.dev/v1/auth/callback`，按 Create。
   4. 執行這兩行，出現提示時貼上（畫面不會顯示）：
      `npx wrangler secret put GOOGLE_CLIENT_ID --env staging`
      `npx wrangler secret put GOOGLE_CLIENT_SECRET --env staging`

量測不需要第 4 項：虛構帳號由測試進入點發登入碼，不經過 Google。

## 全部拆掉

1. `npx wrangler delete --env staging`：Worker、密鑰、Durable Objects 的資料一起刪掉，救不回來。先確認名稱是 `openwhy-cloud-staging`。
2. Neon 後台刪掉 `openwhy-staging` 專案。
3. Google Cloud Console 刪掉 `openwhy-staging` 用戶端。

三樣都只有虛構資料。刪除由 Sean 執行，或明確同意後由總控執行。
