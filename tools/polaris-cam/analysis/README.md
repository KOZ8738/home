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

監看模式：看 `%LOCALAPPDATA%\Polaris Cam\motion`，三個檔都在且大小穩定後自動分析。已有且比來源新的報告會跳過。半成品（CSV 缺欄、MP4 張數不夠、分析期間檔案又變大）不寫報告，下一輪再試。某一份 take 分析失敗不會讓監看退出。

`--force` 對每份 take 最多強制重做一次，之後仍依報告與來源的時間決定要不要重跑。`--once` 會等到這輪看到的 take 穩定或逾時（預設 30 秒）再結束。`--out-dir` 在監看時同樣有效。

```text
python tools/polaris-cam/analysis/analyze_take.py --watch
python tools/polaris-cam/analysis/analyze_take.py --watch --dir "D:\takes" --once
```

結束碼：`0` PASS、`1` WARN、`2` FAIL、`3` 讀檔失敗。監看模式一直跑，按 Ctrl+C 停止。

門檻在 [`thresholds.ini`](thresholds.ini)，可用 `--config` 換檔。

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
- `metrics.start_occlusion`：前段單色比例、亮度標準差、卡住張數、原因；`occluded_frames` 是從第 1 張算起仍像卡住的張數；`first_clear_picture` 是第一張已脫離的張號（1 起）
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

起點在艙內、前段只是 lead 靜止時，畫面應有紋理，不會單靠「不動」判遮擋。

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

根目錄預設 `%LOCALAPPDATA%\Polaris Cam\motion\batch\`。所有指令都可用 `--motion-dir` 改成別的 motion 根目錄（其下仍使用 `batch\`）。

```text
python tools/polaris-cam/analysis/batch_run.py submit --list shots.json
python tools/polaris-cam/analysis/batch_run.py watch
python tools/polaris-cam/analysis/batch_run.py process-once
python tools/polaris-cam/analysis/batch_run.py stop
python tools/polaris-cam/analysis/batch_run.py stop --clear
```

`submit` 讀批次清單 JSON，原子寫入 `batch\queue\<job_id>.ini` 與 `batch\state\<batch_id>.json`。`watch`／`process-once` 看 `batch\done\*.result.json`：成功則等 take 三檔穩定後跑第 1 層分析；失敗則讀 `failed_json`。壞檔或單一 job 例外不會讓監看退出。`stop` 寫入 `batch\stop.flag`，Viewer 會在目前這段錄完後停止。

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
- `summary [--batch-id <id>]`（不給就用最新一批）把 `batch\done\*.result.json` 加上 take 的 `.json` 與已有的 `.report.json` 彙整成 `batch\reports\<batch_id>.summary.md`（人讀）與 `.summary.json`（機器讀，原子寫入）。每段一列：label／job_id、路徑與模式、錄影成功／失敗、`PASS`／`WARN`／`FAIL`（沒分析過寫「未分析」）、取景重現（一致／不一致／不適用／未驗證／失敗未產檔）、原因摘要、檔名。沒開 `watch` 也能跑。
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

## 測試

```text
python -m unittest discover -s tools/polaris-cam/analysis/tests -v
```

單元測試用合成 CSV／畫面。若本機有 `take-20261215-200816`，會**複製到暫存資料夾**再分析，並核對原始檔雜湊沒變；預期抓到起點被遮擋（約前 64 張），結論為 WARN 或 FAIL。
