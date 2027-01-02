# polaris-efb-api

Polaris EFB 的資料伺服器，網址 `https://efb-api.koz8738.com`。
EFB 本體放在 `https://koz8738.com/efb/`，在這個網域上打開時會自動使用這個伺服器，不用到 Settings 填網址。

它負責：
- FAA 和台灣 AIP 的航圖、機場滑行道圖、METAR/TAF、SIGMET、FIR 邊界、雷達、高空風
- VATSIM 即時航班，和線上的管制員（`/api/efb/vatsim-atc`，見 `src/vatspy.js`）：從 callsign 對出每位管制員負責的區域——區域管制（CTR/FSS）用 VATSpy Data Project 的 FIR／UIR 邊界，進近（APP/DEP）用 SimAware TRACON Project 的範圍，沒有範圍的畫 30 NM 圓；DEL/GND/TWR 和 ATIS 標在機場上（D/G/T/A）。兩份資料都是 CC BY-SA 4.0。索引不在 Worker 裡建（約 200 ms CPU，Workers Free 方案每次請求只有 10 ms）：GitHub Action「VATSIM ATC index」每週一、以及 `src/vatspy.js` 改動時跑 `scripts/atc-index.mjs --put`，寫進 KV 的 `atc:v2:lk`、`atc:v2:geo:<id>`、`atc:v2:apt:<id>`（需要 `CLOUDFLARE_API_TOKEN` secret；也可以在自己電腦 `npx wrangler login` 後執行 `node workers/polaris-efb-api/scripts/atc-index.mjs --put`）。KV 還沒有索引時，這個端點回 503，EFB 顯示「ATC: not ready on the EFB server yet」。VATSIM 的資料檔每次更新只讀一次，航班、管制員、ATIS 和 datalink 清單都從同一份來
- vAMSYS 的飛行員資料、預訂、機隊和在空中的航班
- 飛行員登入（Login with vAMSYS）；MEDIUM5 的飛行員用 OneAOC 的「EFB 一次性授權碼」登入（2027 年 1 月，見下面「MEDIUM5 飛行員」）
- Polaris Mail 和給部門的訊息（Mail 和 AOC 都可以寄給全部、單一飛行員或整個機組，機組規則見 `crewTo` / `toMatch`，在 `src/crew.js`）
- Polaris 公司文件（手冊、SOP、通告）：工作人員在後台上傳，飛行員在 EFB 的 Flight › Documents 看
- AOC 訊息：工作人員在後台 Messages 分頁選「AOC」（或從 Live 航班卡片的 AOC 按鈕）發給全部、單一飛行員或整個機組（呼號加上機組成員，雙人機組兩位都收得到；正在飛這個呼號的 EFB 在 18 小時內也收得到），飛行員在 EFB 的 Flight › Messages 看（不能回覆）；同一頁也顯示 Hoppie ACARS 等著這個呼號的訊息（只用 type=peek 讀取，不會發送，也不會把訊息從 Hoppie 拿走，見 `src/aoc.js`）
- 公司行事曆：後台 Calendar 分頁排行程（團體飛行、訓練、會議、公告、維護；一次或每週；給所有人、部分飛行員或某個機組；開始前推播提醒；可選是否放進 EFB）。vAMSYS Events 一起顯示，預設都放進 EFB，可隱藏或加 Polaris 備註（只讀 vAMSYS，不寫回）。EFB 日曆讀 `/api/efb/cal`（見 `src/cal.js`）
- Flight Watch：後台 Live 分頁上方列出需要注意的航班（緊急應答機 7700/7600/7500、超過 ETA 20 分鐘還在飛、VATSIM 飛行計畫目的地和訂位不同、訂 VATSIM 卻沒連線、ACARS 位置停住、等待航線、在 SIGMET 內、落地前 2 小時目的地 IFR/LIFR 或雷雨凍雨大雪冰雹），可以一鍵看航班或發 AOC（見 `src/watch.js`）
- 自動 AOC（後台 Automatic messages 頁，2026 年 11 月從 Settings 和 Gates 分出來）：六則訊息各一列（含簽派放行），開關按下就生效，顯示最後一次發給誰；Edit 打開時間設定（到達登機門：落地前幾分鐘、沒有規則時發不發 CONTACT GROUND）和文字（`src/aoctpl.js`）。最終艙單、SIGMET 和到達報告預設開啟，兩個登機門預設關閉。自動發的 AOC 會帶 `auto`（訊息種類），「最後一次」由此而來（`aocAutoLast`，在 `src/aoc.js`）
- 出發登機門：飛行員在 EFB 報到（check-in）時，依登機門計畫在出發機場挑一個空的登機門，用 AOC 發給機組（`departureGate`，在 `src/stands.js`）
- 最終艙單：飛行員報到後，EFB 把載入的 SimBrief 計畫重量送到 `/api/efb/crew/ofp`；STD 前 15 分鐘 crew Durable Object 用 AOC 發「LOADSHEET FINAL」（計畫數字加上少量變動：少幾位 no-show 或多一位候補、貨物 ±2%，絕不超過限制，並列出和 OFP 的差異；見 `src/loadsheet.js`）
- GSX 實際登機人數（2026 年 12 月）：GSX Pro 登機完成後，EFB 在同一個 `/api/efb/crew/ofp` 加送 `paxAct`（GSX 登機人數）和 `paxSrc: "gsx"`。有這兩個欄位時，最終艙單改用實際人數（不再隨機變動、不為了限制減人，超過限制時 UNDLD 為負數），CHANGES 寫「PAX -8 (GSX BOARDED)」；艙單已發出後才收到的人數，會再發下一版 EDNO 2、3…（數字和上一版不同才發，最多 5 版，STD 後 1 小時或 GSX 已推出／OUT 後不發；`aoctpl.js` 的 `ls` 多了 `{EDNO}` 欄位）。簽派檢查也改用最終重量：仍在限制內就保留原放行（不重編號、不重讀天氣），超過限制就撤銷放行並推播
- 自動簽派放行（Dispatch release，2026 年 11 月）：Polaris 不是 24 小時有人值班，所以由伺服器自己放行。飛行員報到後，EFB 把載入的 SimBrief 計畫摘要（油量組成、重量、備降場、時間）和艙單重量一起送到 `/api/efb/crew/ofp`；crew Durable Object 一次讀出發、目的地和備降場的 TAF（aviationweather.gov），照後台設定的簽派政策檢查（見 `src/dispatch.js`）。結果分三種：硬性（超過重量限制、油量低於最低起飛油量、最終備份油不足、沒有備降場）一定要重新排計畫；可由機長決定（應變油不足、目的地低於標準或 30 小時內 TAF 沒涵蓋 ETA 又只有一個備降場、沒有一個備降場合格時每個低於標準或沒有 TAF 的備降場、出發機場沒有涵蓋起飛時間的 TAF 又沒有起飛備降場、起飛機場低於落地標準卻沒有起飛備降場）機長在 EFB 填理由後放行，電報標註 CAPT DISCRETION；TAF 的 BECMG 在變化期間（到 timeBec）以變化前後較差者計；提醒（目的地或所用備降場的雷雨等、TEMPO 低於標準、計畫太舊、航班號或註冊號和訂位不同）附在放行電報上。通過就發 AOC「DISPATCH RELEASE」（附放行編號，文字可在後台改，`aoctpl.js` 的 `rel`）；沒通過就推播告訴機組要改什麼。EFB 的報到頁（Flight › Download › Check-in 和 Roster）顯示結果，可以「Check again」重新檢查。後台 Automatic messages › Dispatch release 開關、設定門檻並看最近 30 天的檢查；政策和檢查紀錄放在 ops ledger 的 `doc:disp`（一次一個改動，KV `disp:v1:policy`、`disp:v1:log` 是給讀的人的副本；紀錄最多 30 天、2000 筆、約 1 MB）。放行時政策從 ledger 讀，讀不到就不放行（不會改用 KV 副本或預設值）。SimBrief 的時間欄位（`times.reserve_time`、`contfuel_time`、`extrafuel_time`、`taxi_out`）單位是秒；和對應油量對不上（差 4 倍以上）時就略過那一項分鐘檢查。Flight Watch 顯示「沒有放行就在動」和「機長決定放行」的航班。預設關閉。我們沒辦法擋住沒放行的航班（vAMSYS 對我們是唯讀）。這些規則是參考 EASA、FAA 簡化的 Polaris 自訂規則，只用於 VATSIM 模擬飛行
- 自動登機門（AOC）：後台 Gates 頁設定每個機場的登機門規則（例如 `C1-C10, D5`，分國內／國際、窄體／寬體、航廈）。規則畫在 OpenStreetMap 的機場圖上（停機位依規則上色、VATSIM 上有飛機的打叉、派給 Polaris 班機的加圈，點停機位就能加進或移出規則；`/admin/api/stands/busy` 給 VATSIM 佔用的停機位），也有清單模式和「Try it」試算；開啟後每分鐘檢查一次 Polaris 航班，落地前 30 分鐘（可調）用 AOC 發停機位給機組，避開 VATSIM 上停著飛機的位置和前後 45 分鐘派給其他 Polaris 班機的位置（見 `src/stands.js`，每分鐘的 cron `* * * * *`，`src/index.js` 的 `opsTick`）。預設關閉
- OOOI 和準點率：同一個每分鐘的 cron 記下每個 Polaris 航班的 OUT（離開停機位）、OFF（離地）、ON（落地）、IN（停妥）時間，和 vAMSYS 訂位的 STD／STA 比較（D15／A15：15 分鐘內算準點）。後台 On-time 分頁看今天、7、30、90 天的準點率、進行中的航班、已完成航班的時間表，可以替誤點航班選延誤原因（IATA 延誤代碼分組），也能下載 CSV。只在時間有變時寫入 KV（`ooo:v1:live`、`ooo:v1:log`，保留 90 天；見 `src/ooo.js`）
- 後台 Settings 只剩 People（每個人的角色、最後登入時間，KV `admin:v1:seen`，每人最多半小時寫一次）和 Roles，只有 Administrator 看得到；寄件 email 有沒有設好也顯示在這頁上方。Messages 的 From 名稱和 AOC 範本移到 Messages 頁（「From names and AOC templates」）。角色的頁面 `settings` 現在就是 Automatic messages 頁（舊的角色不用改）
- AIRAC 換期提醒（email）：中國和日本的 AIP 資料、航圖要在後台 Nav Data 手動上傳。下一期 AIRAC 生效前 7 天、生效當天、生效後 3 天，如果還有沒上傳的，就寄 email 給所有角色可以更新 Nav Data 的人（Administrator，或在 Settings › Roles 勾了「run Nav Data checks or uploads」的角色；角色功能還沒開時，用 `ADMIN_EMAILS` 清單）。只算已經在用的來源，全部上傳了就不寄；每封每期只寄一次，沒人收到時每 2 小時重試。Nav Data 頁上方會顯示收件人、寄送結果，並有「Send me a test」（見 `src/airacmail.js`，KV `nav:v1:remind`）。
  - 一次性設定：koz8738.com 已在 Cloudflare 後台 → Email → Email Sending 設定好（2026 年 11 月），`EMAIL` 綁定可以寄到任何地址，收件人的 email 不用先驗證（見 `wrangler.toml` 的 `[[send_email]]` 說明）。寄件人是 `wrangler.toml` 的 `MAIL_FROM`（`noreply@koz8738.com`）。
- 任務 email 通知（`src/taskmail.js`，用同一個 `EMAIL` 綁定和 `MAIL_FROM`）：任務發給某人、或發給某部門而還沒人接時，寄給那個人／那個部門的每個人；任務被轉給某人時寄給他；別人完成你發的任務時寄給你；任務在 24 小時內到期還沒完成時，寄一次給負責的人（沒人接就寄給整個部門；每 20 分鐘的排程檢查）。做這個動作的人自己不會收到。每個人可以在 Tasks 頁上方取消勾選「Email me about my tasks」自己關掉（KV `tk:mailoff`）。email 還沒設好時什麼都不寄，Tasks 頁會顯示「email isn’t set up on the server yet」。收件人不用先驗證（同上面的一次性設定）。
- 到達報告（IN report）自動 AOC：OOOI 記到 IN（停到登機門）時，不分國內外，發給機組一則 AOC：OUT／OFF／ON／IN 時間、輪擋和空中時間、滑入分鐘、和 STA 比是否準點（±15 分鐘內算準點）、AOC 給的登機門、到達機場最新 METAR，並推播到機組裝置，落地時 EFB 沒開也收得到。每個航班一次；斷線前已落地的航班在消失 10 分鐘後補發。預設開啟，文字可在訊息範本裡改（見 `src/inreport.js`，在 `src/ooo.js` 的 `oooWatch` 呼叫）
- 航路 SIGMET 自動 AOC：每 10 分鐘看一次在空中的 Polaris 航班，沿著飛機到目的地的大圓航線往前看 900 nm／2.5 小時，用巡航高度（VATSIM 飛行計畫，否則目前高度）推算每一點的高度（爬升約 200 ft/nm、下降 3 度），航線穿過有效的 SIGMET（不含 AIRMET）而且高度在範圍內時，用 AOC 發給機組（附 SIGMET 原文），同一班機同一個 FIR 和天氣現象只發一次，一個航班最多 3 次。預設開啟，可在後台 Auto AOC 分頁關閉（見 `src/sigroute.js`，KV `sigroute:v1:sent`）
- 推播通知、報到（check-in）、Kneeboard 同步，以及 Backup PFD 的轉送

完整的端點清單寫在 `src/index.js` 開頭的註解裡。

## 部署

### 自動部署（目前的做法）

推到 GitHub `main` 時，如果 `workers/polaris-efb-api` 有變動，Cloudflare 會自動部署這個 Worker。設定位置在 Cloudflare 後台 → Workers & Pages → polaris-efb-api → Settings → Build：已連結 `KOZ8738/home`，根目錄是 `workers/polaris-efb-api`，部署指令是 `npx wrangler deploy`。之後不需要再手動執行 `wrangler deploy`。

repo 裡另外有一個 GitHub Actions 的部署流程（`.github/workflows/deploy-efb-worker.yml`）：
- 它只在 GitHub repo 設了 `CLOUDFLARE_API_TOKEN` 這個 Actions secret 時才會部署。
- 沒設的時候會直接跳過，但 Actions 還是顯示綠勾，可以在執行記錄裡看到「Skipping」的提示。
- 這兩種部署方式只要開一種就好。兩種都開的話，每次 push 會部署兩次。

### 第一次設定（從零開始時才需要）

1. 在 VS Code 把 `efb/` 和 `workers/polaris-efb-api/` 一起 commit 並 push。
2. Cloudflare 後台 → Workers & Pages → Create application → Import a repository → 選 `home`。
3. Worker 名稱填 `polaris-efb-api`，要和 `wrangler.toml` 的 `name` 一樣。
4. Path（根目錄）填 `workers/polaris-efb-api`，前後不加斜線。Build command 留空，Deploy command 用預設的 `npx wrangler deploy`。
5. 建議 Build watch paths 填 `workers/polaris-efb-api/*`，之後只有改這個資料夾才會重新部署。
6. 部署完成後，用瀏覽器開 `https://efb-api.koz8738.com/api/efb/health`，看到 JSON 就是通了。

這時航圖、SIGMET、滑行道圖、管制區和雷達就能用了，這些都不需要 vAMSYS 金鑰。

## Secrets

位置：Cloudflare 後台 → `polaris-efb-api` → Settings → Variables and Secrets → Add。**類型一律選 Secret**。

| 名稱 | 要不要設 | 用途 | 沒設時會怎樣 |
|---|---|---|---|
| `VAMSYS_CLIENT_ID` | 必填 | vAMSYS Operations API 的 Client ID | Logbook、Dispatch、Map 的 Polaris 航班、機隊和報到都不能用；`/api/efb/health` 的 `configured` 會是 `false` |
| `VAMSYS_CLIENT_SECRET` | 必填 | vAMSYS Operations API 的 Client Secret | 同上 |
| `OPENAIP_API_KEY` | 建議 | openAIP 的空域圖層（`/api/efb/oaip/...`），以及官方 FIR 邊界（`/api/efb/fir`） | Map 的 openAIP 空域圖層讀不到；FIR 邊界只剩 VATSpy 的資料；`/api/efb/health` 的 `openaip` 會是 `false` |
| `SESSION_KEY` | 建議 | 簽發飛行員的登入狀態，請用一串隨機字串（例如 `openssl rand -base64 32` 產生的） | 改用 `VAMSYS_CLIENT_SECRET` 推算出來的金鑰，所以換 vAMSYS 金鑰時所有人都會被登出；兩個都沒有時，會在 KV 裡自動產生一個 |
| `ADMIN_EMAILS` | 建議 | `/admin` 的額外允許名單，多個信箱用逗號分隔 | 只靠 Cloudflare Access 的政策把關，任何通過 Access 的人都能進後台 |
| `ONEAOC_SEAL_KEY` | MEDIUM5 登入要用 | 加密保存 MEDIUM5 飛行員的 OneAOC 金鑰（AES-256-GCM），請用 32 個隨機位元組的 base64 或 base64url（例如 `openssl rand -base64 32`） | MEDIUM5 登入一律回 503「not set up」，而且在 OneAOC 換碼之前就擋下，授權碼不會被用掉；Polaris 飛行員不受影響。換掉它時，所有 MEDIUM5 飛行員都要重新登入一次 |
| `HEALTH_TOKEN` | 選用 | 讀 `GET /api/health/navdata`（Nav Data 每小時健康檢查的事件，見下面「Nav Data 健康檢查」）用的 Bearer token，請用一串隨機字串（例如 `openssl rand -base64 32` 產生的） | 這個網址一律回 503；健康檢查照樣每小時跑，結果照樣存在 KV |

注意事項：
- 一定要選 Secret，不要選 Text。Text 類型的變數會在下次部署時被 `wrangler.toml` 蓋掉，Secret 不會。`ADMIN_EMAILS` 雖然不算機密，也要選 Secret。
- 金鑰不要寫進 `wrangler.toml`，那個檔案會公開在 GitHub 上。
- 換掉 `SESSION_KEY`（包括第一次設定它），所有已登入的飛行員都會被登出一次。
- 加好後再開一次 `/api/efb/health` 確認。

## `wrangler.toml` 裡的設定（不是機密，會上 GitHub）

| 名稱 | 用途 |
|---|---|
| `VAMSYS_SCOPE` | Operations API 的權限範圍，EFB 只需要 `ops:read` |
| `ALLOWED_ORIGINS` | 只有這些網站的網頁可以讀這個 Worker（CORS） |
| `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` | `/admin` 用的 Cloudflare Access 設定，在 Zero Trust → Access → Applications 裡查；任一個是空的，後台就保持鎖住 |
| `VAMSYS_PILOT_CLIENT_ID` | 「Login with vAMSYS」用的 Pilot API Client ID。vAMSYS 那邊登記的 Redirect URL 是 `https://efb-api.koz8738.com/auth/callback` |
| `EFB_URL` | 飛行員登入後，如果 EFB 沒指定要回到哪裡，就回到這個網址 |
| `ONEAOC_BASE` | OneAOC 的網址，沒設時是 `https://fly.medium5va.org`（目前沒有寫在 `wrangler.toml`）；本機測試時用 `--var` 指到假的 OneAOC（見下面「MEDIUM5 飛行員」） |

## 資料存放

| 綁定 | 類型 | 存什麼 |
|---|---|---|
| `STORE` | Workers KV | 航圖清單、機場滑行道圖、Polaris Mail 和附件、Polaris 公司文件、AOC 訊息、共享的航圖對位、FIR 邊界快取；飛行員的登入紀錄（Polaris `auth:p:<帳號>`，MEDIUM5 `auth:m5:<號碼>`，內含加密的 OneAOC 金鑰） |
| `PM` | Durable Object（`Mailbox`，`src/pm.js`） | 飛行員寫給部門的訊息，以及工作人員的回覆 |
| `CREW` | Durable Object（`Crew`，`src/crew.js`） | 推播訂閱和 VAPID 金鑰、報到、提示通知、飛行中的航跡 |
| `KB` | Durable Object（`Kneeboard`，`src/kb.js`） | 每個飛行員的 Kneeboard 頁面，在他自己的裝置之間同步；只有飛行員本人讀得到 |
| `PFD` | Durable Object（`PfdRelay`，`src/pfd.js`） | Backup PFD 的即時轉送，把模擬器電腦的姿態和速度傳到 iPad；不存任何資料 |

- 這 4 個 Durable Object 在 Workers Free 方案就能用，部署時會依照 `wrangler.toml` 的 `[[migrations]]` 自動建立，不用到後台手動設定。
- 已經有的 `[[migrations]]` 不要改、也不要刪，否則部署會失敗，甚至可能弄丟資料。要加新的 Durable Object 時，另外加一段新的 `[[migrations]]`，並取一個新的 `tag`。

## Polaris 公司文件（`src/docs.js`）

工作人員在後台的 **Documents** 分頁（`/admin#docs`）上傳 PDF，填標題、資料夾和版次；登入的飛行員在 EFB 的 Flight › Documents › Polaris Airways 看到，依資料夾分組，打開一次就存在裝置上，可以離線看。

- 檔案存在 KV（`STORE`）：每 8 MB 一塊（`docs:v1:f:<id>:<版本>:<第幾塊>`），封面是後台用 pdf.js 從第一頁做的小 JPEG（`docs:v1:c:<id>:<版本>`），清單在 `docs:v1:index`。
- 上限：每個檔案 100 MB，全部加起來 700 MB，最多 300 份。KV 免費方案總共 1 GB、每天 1,000 次寫入；上傳一份 100 MB 的檔案大約用 15 次寫入。
- 換檔案（Replace file）會變成新版本，舊版本的檔案在新版本上傳完成後刪掉。EFB 發現新版本時會自己下載換掉，刪掉的文件也會從飛行員的裝置上移除。
- 給飛行員的檔案和封面連結帶簽章，6 到 12 小時後失效，跟 Mail 附件一樣；EFB 會自己重新拿清單。
- 上傳到一半中斷留下的碎片，一天後會在工作人員打開 Documents 分頁時清掉。

## Nav Data 健康檢查（`src/navhealth.js`）

每小時的 cron（`7 * * * *`）做完 Nav Data 的來源檢查後，接著檢查導航資料有沒有正常供應：KV、ops ledger、R2 的航圖讀不讀得到（P0），使用中的 AIRAC 有沒有上傳、KV 的副本有沒有跟上 ledger、FAA 航圖、來源檢查有沒有停擺、openAIP 金鑰（P1），以及衍生資料過期、單一外部來源連續兩次失敗、Polaris Navdata 下載點（P2）。結果存在 KV `health:v1:nav`，不寄信。

- 外部程式用 `Authorization: Bearer <HEALTH_TOKEN>` 讀 `GET /api/health/navdata?since=<seq>`，拿到 `{ ok, at, seq, summary, items, events }`，`events` 只有 `seq` 比 `since` 大的（open / escalate / reminder / resolve）。
- 要暫時不通知某一項：在 KV 放 `health:v1:mute:<id>`（值隨便，記得設 expiration），例如 `health:v1:mute:navdata:exe`。拿掉後會補通知一次。

## 定時工作（每 20 分鐘）

- 補抓美國大型機場的滑行道圖和本期 AIRAC 的航圖清單：只抓缺的或最舊的，每次最多 3 座。
- 檢查已報到航班的目的地和備降場天氣：變差時推播給飛行員，回到 VFR/MVFR 時再通知一次。檢查時段是起飛前 3 小時到落地後 1 小時。

## MEDIUM5 飛行員（OneAOC，`src/oneaoc.js`）

2027 年 1 月第一階段。MEDIUM5 的飛行員在 EFB 登入畫面選 **MEDIUM5**，到 OneAOC 的「API 密钥 › EFB 一次性授权码」產生一組 `oaoc_e_…`（5 分鐘內有效、只能用一次），貼進 EFB。

- Worker 收到後（`POST /auth/m5/exchange`）：先檢查格式和 `ONEAOC_SEAL_KEY`，再向 OneAOC `POST /api/v1/integrations/auth/exchange` 換成飛行員自己的金鑰，用它讀 `auth/me`（帳號要通過 `m5Active` 檢查），用帳號和 OneAOC 飛行員 ID（`pid`）作為 AES-GCM 附加驗證資料，把加密金鑰存進登入紀錄的 `ck` 欄位，發給 EFB 和 vAMSYS 登入一樣的 30 天 token（多一個 `src: 'm5'`）。裝置上只存這個 token，不存 OneAOC 的金鑰。
- 帳號是 `M5-<Dimensionet 號碼>`，紀錄放在 `auth:m5:<號碼>`：不是 `auth:p:`，所以後台 Pilots 不會列出 MEDIUM5 飛行員。每次驗證登入也核對 `pid`。同一號碼換人時會重建紀錄並關閉前一人的 PFD，個人快取、同步、筆記和分享都按帳號及 `pid` 隔離。
- 登入紀錄在最後一個登入結束後 30 天到期。若讓登入自然過期，加密金鑰隨紀錄到期刪除。每次換碼都會新增一筆 OneAOC 授權，伺服器只保留最新一把金鑰。EFB 登出不會撤銷 OneAOC 授權，要收回存取權，請到 OneAOC › API 密钥 › 有效授权 刪除所有 Polaris EFB 項目。
- OneAOC 換碼成功時，Worker 優先使用最外層通過格式檢查的 `api_key`。其他回應形狀只採用符合 OneAOC 格式的候選值，略過識別碼、前綴、雜湊、提示、遮罩、舊金鑰與更新憑證所在的欄位及其子樹。候選值以較長者優先，同長時優先使用常見金鑰欄位。第一次讀 `auth/me` 被拒時，除限流外，4xx 只記憑證欄位名稱、HTTP 狀態及通過格式檢查的 OneAOC 錯誤代碼。401、金鑰失效或未授權，以及 400／422 未附代碼或回報 `VALIDATION_ERROR` 時，請飛行員產生新授權碼並通知 Polaris。其他拒絕會顯示上游 HTTP 狀態及可用的錯誤代碼；403 `API_SCOPE_REQUIRED` 請通知 Polaris，其餘請聯絡 MEDIUM5 或 Polaris。找不到金鑰時回 502，只記欄位名稱和型別。
- 換碼成功後，若 OneAOC 回覆的資料無法辨識飛行員，EFB 回 502，提示授權碼已用過並請飛行員聯絡 Polaris。若 OneAOC 限流、服務中斷、請求逾時，或 EFB 暫時無法讀取或寫入登入紀錄，會回 503 並請飛行員等一分鐘，再到 OneAOC 產生新的 EFB 授權碼。只有換碼尚未成功時的 503 回應帶有 `retry: true`。
- 對 OneAOC 只用 GET（唯一的 POST 是換碼），用飛行員自己的金鑰。EFB 讀的 `/api/efb/pilot`、`bookings`、`pirep`、`live`、`fleet`、`cal` 在 MEDIUM5 登入時改從 OneAOC 來，轉成 EFB 原本讀 vAMSYS 的格式；OneAOC 的 id 一律加 `m5:`，不會和 vAMSYS 的數字 id 混在一起。Live 地圖只有 MEDIUM5 的航班，每個 Cloudflare 機房共用一份（at most once per 30 s per Cloudflare location），依 `min_poll_seconds` 調整，最長 300 秒。同一個 isolate 會合併同時發出的請求。行事曆只有 OneAOC 的 events（唯讀，合併 upcoming 和 past，past 失敗時保留 upcoming，遇到 4xx、5xx 或逾時會暫停查詢 past 一小時，金鑰失效仍會登出）。報告最多取 5 頁，還有下一頁時總數和時數標示 ≥。最新 30 筆缺少航線時，最多補查 10 班，按飛行員快取。
- OneAOC 連不上：10 分鐘內有上一份就回上一份（加 `stale: true`，Live 地圖 2 分鐘），沒有就回 503 `{ source: 'oneaoc' }`，EFB 保留已經載入的資料。KV 讀取失敗或登入紀錄缺少憑證時回 503。找不到登入紀錄時，簽發未滿 5 分鐘回 503，滿 5 分鐘回 401。憑證無法解密、OneAOC 明確拒絕金鑰（`API_KEY_INVALID`、`API_KEY_REVOKED`、`API_KEY_EXPIRED`）或帶金鑰的請求收到 401 `UNAUTHORIZED` 時，這位飛行員所有的 MEDIUM5 登入都結束，金鑰刪掉。最後一台裝置登出時金鑰也刪掉。
- 只給 Polaris 的功能，MEDIUM5 的 token 一律回 403 `{ error: 'Polaris only' }`（`POLARIS_ONLY`，在 `src/index.js`）：報到和簽派放行、Clock 鬧鐘同步、推播、Polaris Mail、給部門的訊息、AOC 訊息（Hoppie 照常）、Polaris 文件、Photos、Polaris Navdata 配對和 Polaris Cam。SimBrief 同步、Kneeboard、Backup PFD、Share my flight、天氣設定、航圖和地圖筆記、航圖對位（ovgeo，也可以寫，跨航空公司、未登入或無法讀取登入紀錄時只顯示 Polaris pilot 或 MEDIUM5 pilot）、中國和日本 AIP 照常可用。
- 後台讀的東西都碰不到 OneAOC：OneAOC 的資料只放在 Worker 記憶體（和 Live 地圖在 Cloudflare 各地的快取），不寫進 ops 快取、報到、AOC、訊息、Mail、Photos、Nav Data，cron 也不呼叫 OneAOC（`test/oneaoc.test.mjs` 有檢查）。

本機測試（不連真的 OneAOC）：

```
node workers/polaris-efb-api/test/oneaoc-fx.mjs --port 8799      # 假的 OneAOC（資料全是編的）
cd workers/polaris-efb-api
npx wrangler@4 dev --ip 127.0.0.1 --port 8788 --persist-to <暫存資料夾> --var ONEAOC_BASE:http://127.0.0.1:8799
```

`.dev.vars` 要有 `ONEAOC_SEAL_KEY`（本機用的隨機值）。假的授權碼從 `http://127.0.0.1:8799/api/v1/integrations/__fx/code` 拿；`POST …/__fx/revoke` 模擬移除授權（`API_KEY_INVALID`），`…/__fx/down`、`…/__fx/up` 模擬 OneAOC 停機和恢復。不要用 8793 port。

## 後台的 Live 分頁（`admin-live/`）

`admin-live/` 裡的程式會打包成 `src/live-bundle.js`。分頁切換（Mail、Live、Inbox、Documents、Pilots）也在 `live.ts` 裡。改了 `admin-live/` 裡的東西之後要重新打包，再 push：

```
cd workers/polaris-efb-api/admin-live
npm install
npm run build
```

細節寫在 `admin-live/README.md`。

## EFB 本體的版本檔（`efb/app-*.js`）

EFB 的主程式放在 `efb/app-MMDD.HHMM.js`，每次改版都會用新的檔名，這樣瀏覽器一定會抓到新版。

改版時：
1. `efb/index.html` 裡有三處要一起改：`<link rel="preload" href="app-….js">` 和 `<script src="app-….js">` 改成新檔名，`<meta name="efb-build" content="…">` 改成新的版本號（檔名中間那段，例如 `1121.1108`）。版本號沒改的話，已經開著的 EFB 不會自動重新載入新版。（GitHub Actions 的 `efb-build-stamp.yml` 會在每次推送 `efb/index.html` 後自動把版本號和 preload 對齊 `<script src>` 的檔名，忘了改也會補上，但仍建議一起改。）
2. 上一版的檔案先留著，因為瀏覽器或 CDN 可能還快取著指向舊檔名的 `index.html`。
3. 同時把上上一版以前的檔案刪掉。`efb/` 裡最多只放「目前版」和「上一版」兩個 `app-*.js`。

## 出錯時

| 狀況 | 處理 |
|---|---|
| 建置失敗，說名稱不符 | Worker 名稱要是 `polaris-efb-api` |
| 找不到 `wrangler.toml` | Path 要填 `workers/polaris-efb-api` |
| 部署時說網域衝突 | DNS 裡已經有 `efb-api` 的紀錄，刪掉後重新部署 |
| 部署時說 migration 有問題 | 檢查是不是改到或刪到已經存在的 `[[migrations]]`（見「資料存放」） |
| 網址打不開 | 剛部署，憑證還在簽發，等幾分鐘 |
| EFB 顯示讀不到伺服器 | 確認 EFB 是從 `https://koz8738.com/efb/` 打開的；其他網址會被 `ALLOWED_ORIGINS` 擋掉 |
| EFB 打開是空白頁 | `index.html` 指向的 `app-*.js` 不存在，檢查檔名是否一致（見「EFB 本體的版本檔」） |
| 所有人突然都被登出 | `SESSION_KEY` 或 `VAMSYS_CLIENT_SECRET` 被換掉了 |
| 推到 GitHub 了，Worker 卻沒更新 | 到 Cloudflare 的 Build 記錄看看有沒有失敗；如果用的是 GitHub Actions，確認 `CLOUDFLARE_API_TOKEN` 有設 |

## 之後搬到 Polaris 官網

1. 把 `wrangler.toml` 的網域、`ALLOWED_ORIGINS` 和 `EFB_URL` 改成官網的。
2. 到 vAMSYS 把 Pilot API 的 Redirect URL 改成新網域的 `/auth/callback`。
3. 在 `efb/index.html`（`preconnect` 那一行）和 EFB 的主程式（`efb/app-*.js`）裡搜尋 `koz8738`，把預設伺服器改成新網址（或在 Settings 手動填）。
