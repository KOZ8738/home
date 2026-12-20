# Polaris Cam 運動控制：錄完自動分析

獨立工具，讀一份 take 的 `.json`（同名 `.csv`、`.mp4` 自動找），寫出通過／不通過報告和縮圖總覽。不改錄影程式。

之後 MIRAI 私訊使用者時，讀固定路徑的報告與縮圖即可。

## 安裝

需要 Python 3.11 或以上，以及免費套件：

```text
python -m pip install -r tools/polaris-cam/analysis/requirements.txt
```

套件：`numpy`、`opencv-python-headless`（讀 MP4、光流、寫 JPEG）。

## 用法

單檔（路徑可以是 `.json`、`.csv`、`.mp4` 或檔名主幹）：

```text
python tools/polaris-cam/analysis/analyze_take.py "%LOCALAPPDATA%\Polaris Cam\motion\take-20261215-200816.json"
```

報告預設寫在 take 同一個資料夾。測試或只讀來源時用 `--out-dir`：

```text
python tools/polaris-cam/analysis/analyze_take.py take.json --out-dir D:\reports
```

監看模式：看 motion 資料夾（預設 `%LOCALAPPDATA%\Polaris Cam\motion`；`polaris-cam.ini` 的 `[motion] output_dir=` 有設時跟著它，見下方「輸出資料夾」），三個檔都在且大小穩定後自動分析。已有且比來源新的報告會跳過。半成品（CSV 缺欄、MP4 張數不夠、分析期間檔案又變大）不寫報告，下一輪再試。某一份 take 分析失敗不會讓監看退出。

`--force` 對每份 take 最多強制重做一次，之後仍依報告與來源的時間決定要不要重跑。`--once` 會等到這輪看到的 take 穩定或逾時（預設 30 秒）再結束。`--out-dir` 在監看時同樣有效。

```text
python tools/polaris-cam/analysis/analyze_take.py --watch
python tools/polaris-cam/analysis/analyze_take.py --watch --dir "D:\takes" --once
```

結束碼：`0` PASS、`1` WARN、`2` FAIL、`3` 讀檔失敗。監看模式一直跑，按 Ctrl+C 停止。

門檻在 [`thresholds.ini`](thresholds.ini)，可用 `--config` 換檔。

### 輸出資料夾：`[motion] output_dir=`

Viewer 的 take 預設寫在 `%LOCALAPPDATA%\Polaris Cam\motion`。那顆磁碟請至少留 **20 GB**（批次開錄前低於 15 GiB 會熔斷）。不夠時在 `polaris-cam.ini`（`%APPDATA%\Polaris Cam\polaris-cam.ini`）的 `[motion]` 加：

```ini
[motion]
output_dir=E:\PolarisCamMotion
```

要完整的本機路徑（磁碟代號＋至少一層資料夾；不收網路路徑、`..`、磁碟根目錄），存檔後重開 `polaris-cam.exe`。這裡所有 Python 指令（`analyze_take.py --watch`、`batch_run.py`、`smoke_batch.py`、`mirai_bridge.py`）沒給 `--motion-dir`／`--dir` 時都跟 Viewer 用同一個資料夾：有設 `POLARIS_CAM_SETTINGS` 時是那個資料夾下的 `motion`，否則讀 `polaris-cam.ini` 的 `output_dir`（UTF-16LE（含 BOM）、UTF-8、CP950 都讀得懂；**只讀**，不改內容也不動修改時間），不能用（格式不對、磁碟不在、網路磁碟）時退回預設。MIRAI（HOMEAI `cam-notify.js`）的 `camMotionDir` 也要指向同一個資料夾。

## 輸出（與 take 同主幹）

假設 take 是 `take-20261215-200816`：

| 檔 | 用途 |
| --- | --- |
| `take-20261215-200816.report.json` | 機器讀：各項數字、`verdict`、`reasons`、`summary` |
| `take-20261215-200816.report.md` | 人讀；**最後一行**是 `PASS`／`WARN`／`FAIL` 與原因 |
| `take-20261215-200816.contact.jpg` | 均勻抽 12～16 張的縮圖總覽，每格標第幾張（從 1 起，第 1 張＝ CSV `frame` 0），小於 2 MB |

### `report.json` 欄位

- `take`：主幹名
- `verdict`：`PASS` / `WARN` / `FAIL`
- `reasons`：各條原因（含等級）
- `summary`：一行結論，與 `.md` 最後一行相同
- `metrics.position_error_m`：CSV 給定位置與讀回 `rb_*` 的距離，`max` / `mean`
- `metrics.pitch_agree_deg`、`metrics.heading_agree_deg`、`metrics.bank_agree_deg`：俯仰、航向、橫滾最大差與平均差
- `metrics.missing_readback`、`metrics.missing_readback_fraction`：沒有讀回的列數與比例
- `metrics.latency_pictures`、`metrics.latency_ms`：錄前量到的延遲（張、毫秒）
- `metrics.frame_count`：`json` / `csv` / `mp4` 張數
- `metrics.encoder_failures`：JSON `recorded.encoder_failures`
- `metrics.frame_generation`：JSON 原欄（`on`、`setting` 等）
- `metrics.duplicate_frame_count`：相鄰幾乎相同的畫格數
- `metrics.duplicate_frames`、`black_frames`、`white_frames`、`contact_frames`：每筆有 `csv_frame`（0 起）與 `picture`（1 起）
- `metrics.black_frame_count`、`metrics.white_frame_count`
- `metrics.flow_command_correlation`：光流中位大小與指令步進的 Pearson 相關係數
- `metrics.start_occluded`：起點是否被遮擋
- `metrics.start_occlusion`：前段單色比例、亮度標準差、卡住張數、原因；`occluded_frames` 是從第 1 張算起仍像卡住的張數；`first_clear_picture` 是第一張已脫離的張號（1 起）。`stuck_after_move` 是只看畫面的「卡住」訊號；`readback_follows` 是 CSV 讀回能否證實鏡頭在卡住段照指令移動（沒有卡住段時為 `null`），`readback_check` 是其數字（`commanded_m`、`readback_m`、`max_position_m`、`max_angle_deg`）；`break_out` 與 `break_out_gain_ratio` 是畫面是否在移動中突然脫出、每單位指令光流變成幾倍；`low_texture` 為 `true` 表示卡住由讀回解釋為低紋理畫面、不算遮擋（這時 `stuck_run`、`first_clear_*` 只是光流訊號的原始值）
- `metrics.path_kind`：take JSON 的 `path.kind`（`line`、`orbit`、`curve`，0.3.15 起還有定點錄影的 `fixed`；沒寫時當 `line`）。`metrics.start_occlusion.fixed` 是同一件事
- `metrics.start_world_off_m`、`metrics.end_world_off_m`、`metrics.max_world_off_m`：take JSON `marks.start_world_off_m`／`end_world_off_m`（錄影時 MSFS 回報的鏡頭世界位置與記下取景時相差幾公尺）與兩者較大者；take 沒有記下的取景或 Viewer 量不到時為 `null`
- `contact`、`report_json`、`report_md`：輸出路徑

## 門檻說明

見 `thresholds.ini` 各鍵註解。預設大意：

- 位置誤差 warn 2 cm、fail 10 cm；角度 warn 0.25°、fail 1°
- 延遲 warn 6 張、fail 12 張
- 編碼失敗、畫格數不一致、全黑／全白、畫格生成為開 → FAIL
- 重複畫格：相鄰平均色差 ≤ 0.005（0–255）才算重複；有重複 WARN，≥ 5 張 FAIL
- 讀回缺列 warn 10%、fail 50%；一列都沒有讀回 → FAIL
- 光流與指令相關 warn 低於 0.75、fail 低於 0.50。相關只用光流大小與指令步進大小，不核對方向；角度以 `angle_metres_per_deg` 折進指令步進
- 起點遮擋：前 24 張大片單色且畫面平坦，或鏡頭開始移動後連續多張幾乎不動 → 預設 WARN；遮擋超過全片一半 → FAIL。中段才凍結不算起點遮擋
- 起點遮擋以 CSV 為主、光流為輔：「幾乎不動」若 CSV 讀回證實鏡頭在那段照指令移動（每列都有讀回、與給定差在 `[pose]` warn 門檻內、讀回路程至少是指令的 `readback_path_fraction`＝0.5），而畫面沒有在移動中突然脫出（卡住段結束時鏡頭仍在動，且之後每單位指令的光流是卡住段的 `break_out_gain_ratio`＝5 倍以上），就是夜空、海面這類低紋理畫面，不算遮擋。大片單色的開頭、從牆裡脫出的畫面，以及沒有讀回或讀回對不上的卡住，照舊算遮擋
- 已知盲點：讀回分不出「牆」和「天空」（鏡頭卡在機身裡時，讀回一樣照指令走），不是大片單色的開頭只能靠「脫出」判斷。極少數情況下，起點卡在有紋理的牆內、一直到移動減速停下（或停頓）都沒有脫出，因為沒有脫出時那一下高光流的訊號，會被當成低紋理畫面而不發遮擋告警。看到開頭可疑時請看 `.contact.jpg`。門檻與判定邏輯不變
- 飛機機位與取景偏移（`[motion] world_off_warn_m`／`world_off_fail_m`）：超過 2 m → WARN；超過 20 m → FAIL（「飛機機位與當初取景偏移 X.X 公尺，可能在不同停機坪或航向，不要拿這段合成」）。門檻設 0 或負數關掉該級；欄位是 `null` 時不判

起點在艙內、前段只是 lead 靜止時，畫面應有紋理，不會單靠「不動」判遮擋。

定點錄影（`path=fixed`，Viewer 0.3.15）的鏡頭本來就不動，所以：不判重複畫格（照樣算出 `duplicate_frame_count`）、不判光流與指令相關（不會因「算不出來」WARN；報告寫「不適用（定點錄影）」）、不會有「開始移動後卡住」；整段大片單色最多 WARN（「定點畫面大片單色……請看縮圖確認不是卡在機身或牆裡」），不會判成起點遮擋 FAIL。位置、角度、讀回、延遲、畫格數、全黑／全白、編碼、畫格生成照常判。

## MIRAI 怎麼讀

錄影仍寫到：

```text
%LOCALAPPDATA%\Polaris Cam\motion\take-<日期>-<時間>.mp4
%LOCALAPPDATA%\Polaris Cam\motion\take-<日期>-<時間>.csv
%LOCALAPPDATA%\Polaris Cam\motion\take-<日期>-<時間>.json
```

分析完成後，**同一資料夾、同一主幹**會多出：

```text
%LOCALAPPDATA%\Polaris Cam\motion\take-<日期>-<時間>.report.json
%LOCALAPPDATA%\Polaris Cam\motion\take-<日期>-<時間>.report.md
%LOCALAPPDATA%\Polaris Cam\motion\take-<日期>-<時間>.contact.jpg
```

建議：監看行程跑著；MIRAI 看到新的 `take-*.report.json` 再讀 `verdict`、`summary`，把 `.report.md` 最後一行和 `.contact.jpg` 傳給使用者。縮圖小於 2 MB，可走 Discord。不要改 take 的三個原始檔。

日期時間與錄影檔名相同，例如 `take-20261215-200816`。

第 2～4 層（批次、通知、過／重錄）見下方；完整 schema 與結束碼見 [`MIRAI_CONTRACT.md`](MIRAI_CONTRACT.md)。第 1 層 `analyze_take.py --watch` 仍可單獨跑，兩邊互不取代。

## 第 2 層：批次排程

根目錄預設是 motion 資料夾下的 `batch\`（`%LOCALAPPDATA%\Polaris Cam\motion\batch\`，或 `output_dir` 下的 `batch\`）。所有指令都可用 `--motion-dir` 改成別的 motion 根目錄（其下仍使用 `batch\`）。

```text
python tools/polaris-cam/analysis/batch_run.py submit --list shots.json
python tools/polaris-cam/analysis/batch_run.py watch
python tools/polaris-cam/analysis/batch_run.py watch --no-auto-retry
python tools/polaris-cam/analysis/batch_run.py process-once
python tools/polaris-cam/analysis/batch_run.py stop
python tools/polaris-cam/analysis/batch_run.py stop --clear
```

`submit` 讀批次清單 JSON，原子寫入 `batch\queue\<job_id>.ini` 與 `batch\state\<batch_id>.json`。`watch`／`process-once` 每一輪依序做三件事，任何一件出錯都不會讓監看退出：

1. **看門狗**（`running\` 遺留工作）：Viewer 被關掉、當掉或失聯時，留在 `batch\running\` 的工作由 Python 收尾成失敗（`failure_kind: "viewer_gone"`），見下方。
2. **告警轉通知**：Viewer 寫的 `batch\alerts\*.alert.json`（等 MSFS、視窗縮小、鎖定、恢復、熔斷、停批、找不到 UserCfg.opt）轉成 MIRAI 通知，處理過的搬到 `alerts\processed\`。
3. **結果**：`batch\done\*.result.json` 成功則等 take 三檔穩定後跑第 1 層分析；失敗則讀 `failed_json` 與 `failure_kind`。

`stop` 寫入 `batch\stop.flag`，Viewer 會在目前這段錄完後停止。`stop --clear` 刪掉它，並把熔斷的批次（與最新一批）的 `halted`、`consecutive_failures` 歸零（JSON 輸出的 `reset_batches`）。

### 失敗分類、自動重錄與熔斷（Python 端）

- `failure_kind`（Viewer 0.3.12 Level 2 起寫在 `result.json` 與 `failed-*.json`；舊檔沒有時當成未知、照舊處理）存進 `state\<batch_id>.json` 的 job，通知與總表的原因前面會加中文分類，例如「MSFS 視窗縮小 [window_minimized]：…」。
- **自動重錄一次**：第 1 次就失敗、而且原因不是工作本身（`sim_quit`、`bridge_gone`、`acquire_timeout`、`game_controlled`、`no_frames`、`window_minimized`、`session_locked`、`viewer_gone`）時，自動排第 2 次（`by: auto-watchdog`，同一個 label 只排一次）。`bad_job`、`frame_generation`、`addon_blocked`、`disk_low`、`cancelled`、`encoder`、`unknown` 與沒有分類的失敗從不自動重錄。`stop.flag` 在、或這批已熔斷時也不排。`--no-auto-retry` 關掉（`watch` 與 `process-once` 預設開）。
- **非 Watch 批次自動重錄後會寫出 `start.flag`，由 Viewer 閒下來時自動接續錄完**：第 2 次的 `.ini` 進 `queue\` 之後原子寫入 `batch\start.flag`（`batch`），只在 `stop.flag` 與 `start.flag` 都不在、Viewer 的 `pid` 還在而且心跳是 `cooldown`（新的）或 `idle`、`queue\` 只剩這一筆時才寫（最後一段剛錄完）。`recording`、`standby`、等待、暫停、熔斷、Viewer 不在，或 `queue\` 還有別的工作（有人剛取消）時不寫。第 2 次有了結果、離開 `queue\`、`stop.flag` 出現或 Viewer 不在時，Python 把自己寫的那個（仍是 `batch`、修改時間沒變）收回；`watch` 或別人寫的不動。state 沒記到寫入時的修改時間（`start_flag_mtime_ns` 是 `null`）時一律不刪（那時在的 `batch` 可能是 MIRAI 寫的），只清掉記錄。寫失敗只記 log，不影響重錄與 state。
- **不再自動重錄**：第 2 次以後還失敗的 job 標成 `poisoned`，不會再自動排，等使用者用 MIRAI 回覆「過」或「重錄」。
- **MSFS 回來的退避不算**：`sim_quit`、`bridge_gone`、`acquire_timeout`、`game_controlled` 是 Viewer 等完 MSFS 後的退避（Viewer 自己數 6 次再熔斷），Python 不加進 `consecutive_failures`、不標 `poisoned`（仍最多自動重錄一次）。
- **Python 熔斷**：`state` 的 `consecutive_failures` 遇到成功歸零、每段非取消（也不是上面四種 MSFS 分類）的失敗加一；連續 3 段，或遇到 `disk_low`、`addon_blocked`、`frame_generation`（含 ChasePlane）就把這批標成 `halted`、不再自動重錄，並在 `batch\stop.flag` 還不存在時寫入（內容 `stop` 換行 `python_circuit_breaker`）。處理好之後刪掉 stop.flag（或 `stop --clear`）再開始；stop.flag 不在之後處理下一段結果時 `halted` 解除、`consecutive_failures` 從 0 重算，要再連續 3 段失敗才會再熔斷。
- `mirai_bridge.py batch-status` 多了 `halted`、`halted_reason`、`consecutive_failures`、`poisoned_labels`、`notifications`（另分 `jobs`／`batch`／`alerts`）、`pending_notify_count`、`stop_flag`，每個 job 多了 `failure_kind`、`poisoned`、`notify_status`（`latest` 的是該 label 所有 attempt 的工作通知，不含告警）。

### 看門狗（`batch\running\`）

Viewer 開錄時把 `queue\<job_id>.ini` 移到 `running\`，錄完再移到 `done\` 並寫 `done\<job_id>.result.json`。Viewer 在錄影中被關掉或當掉時，工作會留在 `running\`。`watch`／`process-once` 每輪（在該批的鎖裡，鎖忙就下輪再看，不會卡住監看）檢查每個 `running\*.ini`：

- 第一次看到後先等 `running_grace_seconds`（預設 10 秒；`thresholds.ini [watch]`）。檔案移動不會改修改時間，所以「進 running 的時間」是看門狗第一次看到它的時間（記在 `batch\pending\<job_id>.running.json`）。
- `done\<job_id>.result.json` 已經在：只把多留的 `.ini` 移到 `done\`。
- 讀 `batch\viewer.heartbeat.json`（不存在、寫一半或格式不對都當成沒有心跳），用 Windows 的 `OpenProcess`＋`GetExitCodeProcess` 看 `pid` 還在不在（存取被拒算還在）。下面任一種**持續一整個 grace** 就收尾：沒有有效心跳或 `pid` 已結束；心跳是 `idle`、`halted`、`standby`；心跳不是 `idle`／`halted` 卻超過 `viewer_stale_seconds`（預設 60 秒）沒更新；心跳在錄別的 job（`active_job_id` 不是這個）。`starting`、`stopping` 只看心跳是否停住。
- 一段在 `running\` 超過 `running_job_timeout_seconds`（預設 600 秒）也收尾；但心跳是新的、`pid` 還在、`state` 是 `recording` 而且 `active_job_id` 就是這段時，改用 `recording_job_timeout_seconds`（預設 3600 秒，0＝不放寬），長鏡頭不會錄到一半被切掉。
- 收尾照 Viewer 的順序：先把 `running\<id>.ini` 移到 `done\`，再確認 `result.json` 還沒出現，才原子寫入 `ok: false`、`cancelled: false`、`failure_kind: "viewer_gone"`、`summary`「Viewer 已結束、當機或逾時失聯，遺留工作已由 Python 看門狗收尾。」的結果檔；同一輪接著照一般失敗處理（自動重錄一次、MIRAI 通知）。

清單範例：

```json
{
  "batch_id": "batch-20261217-072000",
  "shots": [
    {"label": "taxi-straight-01", "motion": {"path": "mount", "seconds": 5, "move": "0,0,3"}}
  ]
}
```

### 一鍵 5 段測試（0.3.12）與總表

用在 MSFS 記下的取景，一次排 5 段（直線、繞圈 frame／center／fixed、曲線 catmull·keys）：

```text
python tools/polaris-cam/analysis/smoke_batch.py submit
python tools/polaris-cam/analysis/smoke_batch.py submit --seconds 6 --orbit-sweep 180 --batch-id smoke-01
python tools/polaris-cam/analysis/smoke_batch.py submit --export-template views.json
python tools/polaris-cam/analysis/smoke_batch.py submit --template views.json
python tools/polaris-cam/analysis/smoke_batch.py summary
```

- `submit` 讀 `%APPDATA%\Polaris Cam\polaris-cam.ini`（`--ini` 可換）的 `[motion]`：`start`、`end`、`target_mark`、從 `key1` 連續的 3 個以上 `keyN`，以及各自可有可無的 `_world`。**只讀**：以唯讀開檔，不改內容也不動修改時間；UTF-16LE（含 BOM）、UTF-8、CP950 都讀得懂。少了哪個點、關鍵點跳號或讀不懂，會用繁體中文列出要去 MSFS 補記哪一個，`queue\` 不留任何檔。
- 5 段透過 `submit_batch()` 一次排入（全部 `skip_confirm_dialog=1`）：`01-line`（`path=marks`）、`02-orbit-frame`／`03-orbit-center`／`04-orbit-fixed`（`path=orbit`、`orbit_from=start`、`target=mark`）、`05-curve-catmull-keys`（`path=curve`、`curve=catmull`、`curve_look=keys`，帶全部關鍵點）。點都帶各自的 `_world`。`--seconds`、`--orbit-sweep` 有給才寫進工作檔，沒給就照 `polaris-cam.ini`。
- 取景範本：`--export-template <out.json>` 把 ini 的取景匯出成範本（不排工作，不覆蓋已有的檔），`--init-template <out.json>` 產生空白範本，`--template <in.json>` 改從範本排 5 段（不讀 ini）。
- `summary [--batch-id <id>]`（不給就用最新一批）把 `batch\done\*.result.json` 加上 take 的 `.json` 與已有的 `.report.json` 彙整成 `batch\reports\<batch_id>.summary.md`（人讀）與 `.summary.json`（機器讀，原子寫入）。每段一列：label／job_id、路徑與模式、錄影成功／失敗、`PASS`／`WARN`／`FAIL`（沒分析過寫「未分析」）、取景重現（一致／不一致／不適用／未驗證／失敗未產檔）、原因摘要、檔名、通知狀態（這個 label 所有 attempt 的工作通知，不含系統告警；`已送達`：都送出了；`通知未送達`：還有在 `batch\mirai\outbox\` 等 MIRAI 的；`未產生通知`）。表格上方有一行「通知未送達（N 則待 MIRAI 上線補送）：工作通知…；批次完成通知…；系統告警…」，工作通知與系統告警分開算。`.summary.json` 每列有 `notify_status`、`failure_kind`，整份有 `notifications`（`total`、`delivered`、`pending`，另分 `jobs`、`batch`、`alerts`）。沒開 `watch` 也能跑。通知狀態是寫表當下的狀態：`watch` 每輪、MIRAI 標記送達（`mark-notified`）時會更新還有未送達通知的近 7 天總表；也可以再跑一次 `summary`。
- 開著 `batch_run.py watch`（或跑 `process-once`）時，一批全部出結果就自動寫這份總表，`batch_complete` 通知多附 `summary_md`、`summary_json`、`summary_text`。
- `batch_run.py smoke`、`batch_run.py summary` 與上面兩個指令相同。最短步驟見 [`ONE_CLICK_BATCH_GUIDE.txt`](ONE_CLICK_BATCH_GUIDE.txt)。

## 第 3～4 層：MIRAI 介面

```text
python tools/polaris-cam/analysis/mirai_bridge.py list-pending --json
python tools/polaris-cam/analysis/mirai_bridge.py mark-notified --notification-id <id> --json
python tools/polaris-cam/analysis/mirai_bridge.py batch-status --json
python tools/polaris-cam/analysis/mirai_bridge.py decide --job-id <id> --decision 過 --json
python tools/polaris-cam/analysis/mirai_bridge.py decide --job-id <id> --decision 重錄 --override seconds=6 --json
```

分析完成或失敗會寫 `batch\mirai\outbox\*.notify.json`。`decide` 接受 `pass`／`過`／`通過` 與 `rerecord`／`重錄`；重錄會把 `attempt+1` 的新 job 寫進 `queue\`，重複呼叫保持冪等。

Viewer 的告警也會變成 outbox 裡的 `alert-<時間>-<序號>.notify.json`（格式與 HOMEAI `cam-notify.js` 相容，見 [`MIRAI_CONTRACT.md`](MIRAI_CONTRACT.md)）：一律是 `event: "batch_complete"`、`job_id: null` 的系統告警，原本的 job 留在 `alert_job_id`，`summary` 寫明是哪一段，例如「【MSFS 視窗縮小暫停】「01-a」job …：MSFS 的視窗被最小化…」。MIRAI 沒開時通知一直留在 outbox（`notified: false`），不會遺失；總表與 `batch-status` 顯示「通知未送達」，MIRAI 上線後自動補送。

## 測試

```text
python -m unittest discover -s tools/polaris-cam/analysis/tests -v
```

單元測試用合成 CSV／畫面。若本機有 `take-20261215-200816`，會**複製到暫存資料夾**再分析，並核對原始檔雜湊沒變；預期抓到起點被遮擋（約前 64 張），結論為 WARN 或 FAIL。
