# Polaris Cam ↔ MIRAI 契約（第 2～4 層，CAM 端）

本文件只描述 **CAM 工作區** 提供的檔案與 CLI。HOMEAI 的 MIRAI 程式不在此實作；之後用 subprocess 呼叫這裡的指令即可。

第 1 層單 take 分析仍見 [`README.md`](README.md)。`analyze_take.py --watch` 可與批次監看同時跑。

根目錄預設：

```text
%LOCALAPPDATA%\Polaris Cam\motion\
```

所有 CLI 都接受 `--motion-dir <path>`，指向 **motion 根目錄**（不是 `batch` 子目錄）。測試請用暫存資料夾，不要開 MSFS。

## 資料夾

```text
<motion>\
  take-*.json / .csv / .mp4          錄影原始檔（分析不得改寫）
  take-*.report.json / .report.md / .contact.jpg
  batch\
    queue\<job_id>.ini               Python 寫入，Viewer 依檔名排序取件
    running\<job_id>.ini             Viewer 開始執行時移入
    done\<job_id>.ini                Viewer 結束後移入
    done\<job_id>.result.json        Viewer 完成／失敗／拒絕時寫入
    stop.flag                        存在則 Viewer 錄完目前這段後不再取下一件
    viewer.heartbeat.json            Viewer 心跳（批次中約每 2 秒更新；見下方）
    state\<batch_id>.json            Python 批次狀態
    decisions\<job_id>.decision.json 過／重錄決策
    mirai\outbox\<job_id>.notify.json
    mirai\outbox\batch-<batch_id>.complete.notify.json
    reports\<batch_id>.summary.md      批次總表（人讀，batch_complete 時或 smoke_batch.py summary 寫）
    reports\<batch_id>.summary.json    批次總表（機器讀）
```

`<motion>` 預設是 `%LOCALAPPDATA%\Polaris Cam\motion`。`polaris-cam.ini` 的 `[motion] output_dir=` 設成本機絕對路徑（例如 `E:\PolarisCamMotion`；不接受 UNC `\\`、相對路徑、`..`、磁碟根目錄、網路磁碟或不存在的磁碟）時，Viewer 改用那個資料夾；Python 端這時要用 `--motion-dir` 指到同一個資料夾。設了 `POLARIS_CAM_SETTINGS` 時仍以它旁邊的 `motion` 為準。`output_dir` 只看視窗自己的 ini：工作檔 `[motion]` 寫了也不採用。

原子寫入：先寫同目錄、檔名含 pid 與亂數的 `*.tmp`，再 rename／replace 成正式檔名。Windows 上若目標檔正被讀取，寫入端會重試。讀取端應忽略 `.tmp`，並容忍半寫或壞掉的 JSON。

每個批次有鎖檔 `state\<batch_id>.lock`。Python 端所有「讀 state → 改 → 寫 state」都在這把鎖內進行。

## `queue\<job_id>.ini`

queue `.ini` 一律為 **UTF-8（無 BOM）**，換行一律 **`\r\n`**。`job_id` 只含英數、點、底線、連字號，且依檔名排序即為執行順序。

**C++ Viewer 端以 UTF-8 直接解析 queue `.ini`（不使用 ANSI `GetPrivateProfileStringW`）。** 沒有 BOM 的 UTF-8 若走 `GetPrivateProfileStringW`，會被當成系統 ANSI（例如 cp950），中文 label 會亂碼。也不要加 UTF-8 BOM，否則第一行 `[job]` 會讀不到。

```ini
[job]
id=<job_id>
batch_id=<batch_id>
label=<shot_label>
attempt=1
skip_confirm_dialog=1

[motion]
; 與 polaris-cam.ini [motion] 相同鍵名。未寫的鍵由 Viewer 套用 polaris-cam.ini 預設。
path=mount
seconds=5
move=0,0,3
```

`[motion]` 允許的鍵：

`camera`、`seconds`、`move`、`turn`、`zoom`、`ease`、`lead`、`tail`、`fps`、`height`、`slate`、`slate_pitch`、`slate_roll`、`settle`、`ground`、`confirm`、`usercfg`、`path`、`start`、`end`、`start_world`、`end_world`

Polaris Cam 0.3.12 起另可寫繞圈（`path=orbit`）與曲線（`path=curve`）的鍵，Viewer 讀法與單次錄影相同：

- `path`：`mount`、`marks`、`orbit`、`curve`（小寫；其他值直接拒絕，不會當成 `mount`）。
- 繞圈：`target`（`r,u,f` 三個數字、各在 ±200 公尺內；`mark`；或 `ahead:<大於 0 的公尺>`）、`target_mark`、`target_mark_world`、`orbit_from`（`start`／`mount`）、`orbit_sweep`（-360～360、不可為 0）、`orbit_rise`（±400）、`orbit_widen`（±600）、`orbit_look`（`frame`／`center`／`fixed`）、`orbit_roll`（`keep` 或 -180～180）。
- 曲線：`curve`（`catmull`／`bezier`）、`curve_look`（`keys`／`target`／`tangent`）、`key1`～`key16`、`key1_world`～`key16_world`。
- 記下的點（`start`、`end`、`target_mark`、`key1`～`key16`）是 7 個 ASCII 數字（位置 3、Pbh 3、fov 1），`*_world` 是 3 個（緯度、經度、高度）。`start`、`end`、`target_mark` 和它們的 `_world` 可留空；`keyN`／`keyN_world` 不可留空（`submit` 與 `decide --override` 都會拒絕）——不想改曲線就整個不寫。`*_world` 要和它的點一起寫。Viewer 端一個點和它的 `_world` 是一組：只寫其中一個，另一個不沿用 `polaris-cam.ini` 的。
- 曲線關鍵點要從 `key1` 連續寫、3～16 個（`curve=bezier` 時 4、7、10、13 或 16 個）；中間跳號、某個點讀不懂、或 `keyN_world` 沒有 `keyN`，Viewer 都會拒絕整個 job，不會只錄前面幾個點。工作檔只要寫了任何一個 `keyN`／`keyN_world`，Viewer 就只用工作檔的整條曲線，不會混進 `polaris-cam.ini` 記的其他點；一個都沒寫時用視窗裡記下的。
- 所有數值只收 ASCII 有限數字（不收 `nan`、`inf`、全形數字），值不可含換行、`[`、`]`。

重錄產生的 job 會多一行 `parent_job_id=<舊 job_id>`。Viewer 可忽略不認識的 `[job]` 鍵。

值不可含換行、`[`、`]`。`job_id`／`batch_id` 不可含路徑分隔或 `..`。

`job_id` 格式：`<batch_id>-<三位序號>-<安全 label>-a<attempt>`，例如 `batch-20261217-072000-001-taxi-straight-01-a1`。

## `done\<job_id>.result.json`

```json
{
  "schema": 1,
  "job_id": "batch-20261217-072000-001-taxi-straight-01-a1",
  "batch_id": "batch-20261217-072000",
  "label": "taxi-straight-01",
  "attempt": 1,
  "ok": true,
  "cancelled": false,
  "failure_kind": null,
  "started_at": "2026-12-17T07:20:01+08:00",
  "finished_at": "2026-12-17T07:20:45+08:00",
  "take_stem": "take-20261217-072001",
  "take_json": "C:\\...\\motion\\take-20261217-072001.json",
  "failed_json": null,
  "summary": "..."
}
```

失敗或拒絕開始：`ok` 為 `false`，`take_stem`／`take_json` 為 `null`，`failed_json` 為路徑或 `null`，`summary` 為原因。

`failure_kind`（Viewer 0.3.12 Level 2 起；舊檔沒有這個欄位時當成未知）：`ok: true` 時為 `null`；`ok: false` 時一定是下列其中一個穩定字串（`failed-*.json` 也有同名欄位）。排程請依這個欄位判斷，不要比對 `summary` 的文字。

| `failure_kind` | 意思 | 批次 |
|------|------|------|
| `sim_quit` | 模擬器關掉 SimConnect 連線（the simulator closed the connection） | 繼續下一段 |
| `bridge_gone` | MSFS 裡的 bridge 沒心跳、沒接上或其他失敗；開錄前連不上也算 | 開錄前連不上時停批，錄影中則繼續 |
| `acquire_timeout` | 等 MSFS 交出鏡頭逾時（例如下機走動的視角） | 繼續 |
| `game_controlled` | MSFS 拿回鏡頭：選單、暫停、過場、add-on camera 被關、鏡頭被別的東西移動 | 繼續 |
| `window_minimized` | MSFS 視窗最小化、被系統隱藏（cloak）、畫面大小為 0，或錄影中視窗消失 | **停批**（開錄前偵測到就不向 MSFS 要鏡頭；Viewer 只讀取視窗狀態，絕不還原或操作 MSFS 視窗） |
| `no_frames` | 5 秒沒有新畫面、擷取失敗，或錄影中視窗大小改變 | 繼續 |
| `addon_blocked` | 偵測到 ChasePlane（`found()`），或鏡頭被另一個外掛拿走 | **停批** |
| `frame_generation` | 畫格生成開著 | **停批** |
| `disk_low` | 輸出資料夾所在磁碟剩餘空間低於 15 GiB（開錄前檢查；寫檔失敗時磁碟也不足亦歸此類） | **停批**，並寫入 `batch\stop.flag`（內容 `stop` 換行 `disk_low`）；清出空間後要先刪掉 stop.flag（或 `batch_run.py stop --clear`）再開始 |
| `session_locked` | Windows 已鎖定（`WTS_SESSION_LOCK`）；鎖定期間失去視窗或畫面也歸此類 | **停批** |
| `cancelled` | 使用者取消、視窗關閉（`WM_CLOSE`／`WM_ENDSESSION`），或上次沒正常結束、下次開始時收尾 | 停批 |
| `bad_job` | 工作檔格式壞掉、id 不一致、參數讓路徑規劃失敗 | 繼續 |
| `encoder` | H.264 編碼器或 MP4 失敗 | 繼續 |
| `unknown` | 其他（例如視窗太小、畫面一直不靜止） | 繼續 |

ChasePlane 的停批仍以 take 的結構化旗標為準（`failed-*.json` 的 `chaseplane`，見下方），與 `failure_kind` 一致時兩者都會讓批次停下。

## `viewer.heartbeat.json`

Viewer 在批次狀態改變時（開始、開錄某段、段間冷卻、停止中、結束）與批次進行中約每 2 秒，以原子寫入更新 `batch\viewer.heartbeat.json`；批次結束、或這次跑過批次的視窗關閉時寫 `state: "idle"`（沒跑過批次的視窗關閉時不會覆寫別次留下的心跳）。沒有 `batch\` 資料夾時不會為了心跳去建立它。

```json
{
  "schema": 1,
  "pid": 12345,
  "state": "recording",
  "active_job_id": "batch-20261217-072000-001-taxi-straight-01-a1",
  "batch_id": "batch-20261217-072000",
  "failure_kind": null,
  "updated_at": "2026-12-18T06:10:00+08:00"
}
```

- `state`：`idle`、`starting`、`recording`、`cooldown`、`stopping`。
- `active_job_id`：只在 `recording` 時有值，否則 `null`。
- `batch_id`：目前或最後一段的批次；這次沒跑過批次時為 `null`。
- `failure_kind`：最後一段的失敗分類，或批次停下的原因；最後一段成功時為 `null`。
- 判斷 Viewer 是否還活著：看 `pid` 是否仍在執行、`updated_at` 是否在幾秒內更新（批次中）。

Viewer 在批次或錄影進行中會要求 Windows 不關螢幕、不睡眠（`SetThreadExecutionState`），結束、取消或關窗時還原。

`result.json` 的檔名主幹（去掉 `.result.json`）必須等於內容裡的 `job_id`。`job_id` 與 `batch_id` 都必須是安全 id。`take_json`、`take_stem`、`failed_json` 解析後必須落在 motion 根目錄內，越界則該 job 判失敗，不會去讀寫目錄外的檔。

`ok: true` 但 take 一直沒出現，或分析連續例外，超過等待上限後會改判 `failed` 並發 `take_failed`，不會永遠 pending。

建議 `failed-*.json` 至少包含：

```json
{
  "reason": "拒絕開始",
  "chaseplane": true,
  "chaseplane_seen": true,
  "camera_addons": "ChasePlane（Community\\p42-util-chaseplane、ChasePlaneModule.wasm、exe.xml）",
  "summary": "偵測到 ChasePlane"
}
```

Python 也會讀 `error`／`why`／`message`。Viewer 寫的 `failed-*.json` 原因在 `why`。

ChasePlane 三個欄位（Viewer 0.3.12 起）：

| 欄位 | 意思 |
|------|------|
| `chaseplane` | 這段錄影中有一次掃描 **found**（真的擋鏡頭）：ChasePlane 程式在跑、`exe.xml` 有啟用的 ChasePlane 項目，或 Community 套件／`ChasePlaneModule.wasm` 在且 `exe.xml` 沒有停用它。Viewer 只在這個為 `true` 時因 ChasePlane 停批。 |
| `chaseplane_seen` | 有沒有看到任何痕跡（**seen**），包含 `exe.xml` 已停用的殘留。只是紀錄，**不**代表被擋。 |
| `camera_addons` | 掃到的內容文字，例如 `ChasePlane（Community\p42-util-chaseplane、ChasePlaneModule.wasm、exe.xml 已停用）`；殘留也會寫，所以**不能**用它有沒有值、或文字裡有沒有 `ChasePlane` 判斷被擋。 |

Python 只在 `chaseplane` 是 JSON `true` 時把這個 job 當成被 ChasePlane 擋住：`take_failed` 的 `summary` 才會加「ChasePlane 擋住鏡頭（camera_addons：…）」，總表那一列的 `chaseplane_blocked` 才是 `true`。`chaseplane` 是 `false`、沒有這個欄位（0.3.12 以前的檔）、或是字串／數字時都不算；只有 `chaseplane_seen: true` 與 `camera_addons` 的殘留不會出現在失敗摘要裡。

## `state\<batch_id>.json`

Python 維護。每個 job 的 `status`：

`queued` → `done_analyzed`（錄影成功且已跑第 1 層）或 `failed`（錄影失敗）→ `passed` 或 `rerecord_requested`

`latest_by_label` 指向每個 label 目前最新 attempt 的 `job_id`。

## MIRAI 通知 `outbox\*.notify.json`

固定欄位：

| 欄位 | 說明 |
| --- | --- |
| `schema` | `1` |
| `event` | `take_ready` \| `take_failed` \| `batch_complete` |
| `notification_id` | 唯一字串，給 `mark-notified` 用 |
| `batch_id` | 批次 id |
| `job_id` | job id；`batch_complete` 為 `null` |
| `label` | shot 名稱；`batch_complete` 為 `null` |
| `attempt` | 第幾次；`batch_complete` 為 `null` |
| `verdict` | `PASS` \| `WARN` \| `FAIL` |
| `summary` | 繁體中文一行，可直接貼 Discord |
| `report_json` / `report_md` / `contact_jpg` / `failed_json` | 絕對路徑或 `null` |
| `created_at` | ISO-8601 |
| `notified` | 初始 `false` |
| `notified_at` | 初始 `null` |
| `channel_message_id` | 初始 `null` |

`take_ready`：錄影成功。`verdict` 來自第 1 層報告（品質 FAIL 仍是 `take_ready`，由人決定過或重錄）。

`contact_jpg` 僅在檔案存在且小於 2 MB 時給路徑，否則 `null`。MIRAI 附圖前仍應自行確認檔案。

`take_failed`：`verdict` 為 `FAIL`。

`batch_complete`：該批次所有 **最新 attempt** 的 job 都已出結果時寫入。同一組最新 job 不重複改寫。若之後重錄產生新 attempt，等新一輪全部出結果會再寫一份（`notified` 回到 `false`）。

`batch_complete` 另有三個**可選**欄位（舊的讀法不受影響；總表寫不成時為 `null`）：

| 欄位 | 說明 |
| --- | --- |
| `summary_md` | `batch\reports\<batch_id>.summary.md` 的絕對路徑 |
| `summary_json` | `batch\reports\<batch_id>.summary.json` 的絕對路徑 |
| `summary_text` | 總表一行摘要，例如「總表 smoke-01：5 段，成功 4、失敗 1；PASS 3、WARN 1、FAIL 1；取景重現 一致 2、不一致 0、不適用 2、未驗證 0」 |

`summary.json`：`schema` 1、`format` `polaris-cam-batch-summary`、`batch_id`、`generated_at`、`complete`、`counts`（`jobs`、`ok`、`failed`、`pending`、`PASS`、`WARN`、`FAIL`、`unanalysed`、`reproduced`）、`text`、`rows[]`（`index`、`label`、`job_id`、`attempt`、`path_mode`、`recorded`、`verdict`、`reproduced`、`reason`、`files`、`chaseplane_blocked`、`take_json`、`failed_json`、`report_json`、`result_json`）。`chaseplane_blocked` 只在 job 失敗且 `failed-*.json` 的 `chaseplane` 為 `true` 時是 `true`（見上方 ChasePlane 欄位）。`reproduced` 是 `一致`、`不一致`、`不適用`、`未驗證`、`失敗未產檔` 或 `未錄`，依 take `.json` 的 `marks`（沒有時依 result 的 `summary`）判斷，和 Viewer 結果的「取景重現」一行相同。

## 決策 `decisions\<job_id>.decision.json`

```json
{
  "schema": 1,
  "job_id": "...",
  "batch_id": "...",
  "decision": "pass",
  "by": "user",
  "note": "",
  "overrides": {},
  "force": false,
  "decided_at": "2026-12-17T07:30:00+08:00",
  "next_job_id": null
}
```

`decision` 為 `pass` 或 `rerecord`。

## CLI：`batch_run.py`

在 `tools/polaris-cam/analysis/` 執行，或給完整路徑。`--json` 時 **stdout 一律為 UTF-8 JSON**（即使 Windows 主控台代碼頁是 cp950）。`watch --json` 收到 Ctrl+C 時也輸出 JSON，不印一般文字。

全域：`--motion-dir`、`--json`（可放在子命令前或後）。

### `submit --list <shots.json>`

清單：

```json
{
  "batch_id": "batch-20261217-072000",
  "shots": [
    {"label": "taxi-straight-01", "motion": {"path": "mount", "seconds": 5, "move": [0, 0, 3]}}
  ]
}
```

`batch_id` 可省略，會產生 `batch-YYYYMMDD-HHMMSS`。`motion` 的值可以是字串、數字或數字陣列。同一批次的 `label` 必須唯一。驗證失敗時不會在 `queue\` 留下任何 `.ini`：先驗證全部 shot，再寫 state，最後才寫 queue。

成功 JSON：`ok`、`batch_id`、`jobs[]`（`job_id`、`queue_ini`、`label`）、`state_json`、`queue_dir`。

### `watch [--config thresholds.ini] [--once]`

持續監看。`--once` 等到本輪沒有 pending 或逾時（預設 30 秒，見 `thresholds.ini` `[watch]`）。Ctrl+C 結束。壞檔只記 log，不退出。

### `process-once [--config thresholds.ini]`

等同 `watch --once`。

### `smoke [--ini <polaris-cam.ini> | --template <views.json>] [--export-template <out>] [--init-template <out>] [--batch-id <id>] [--seconds <n>] [--orbit-sweep <deg>]`

同 `smoke_batch.py submit`：用記下的取景排 5 段 0.3.12 測試（見 `README.md`）。成功 JSON 為 `submit` 的欄位，加 `source`、`encoding`、`keys`、`warnings`、`summary_md`。

### `summary [--batch-id <id>]`

同 `smoke_batch.py summary`：寫 `reports\<batch_id>.summary.md`／`.json`，JSON 輸出即 `summary.json` 的內容加 `ok`。

### `stop [--clear]`

寫入或清除 `batch\stop.flag`。

### `batch_run.py` 結束碼

| 碼 | 意義 |
| --- | --- |
| 0 | 成功（含 watch 正常結束） |
| 1 | 參數或清單驗證失敗 |
| 3 | 其他錯誤 |

## CLI：`mirai_bridge.py`

**stdout 一律為 UTF-8 JSON**（`--json` 可加可不加）。即使 Windows 主控台是 cp950，也請用 UTF-8 解碼 stdout。參數錯誤時 stdout 仍是 `{"ok": false, ...}`，不會只印 usage。MIRAI 請用 subprocess，讀 stdout，看結束碼。

全域：`--motion-dir`。

### `list-pending`

```json
{
  "ok": true,
  "count": 1,
  "notifications": [ { "...notify 欄位...", "notify_json": "C:\\...\\outbox\\....notify.json" } ]
}
```

只回 `notified == false`，依 `created_at` 排序。

### `mark-notified --notification-id <id> [--message-id <discord_msg_id>]`

冪等。成功：

```json
{
  "ok": true,
  "idempotent": false,
  "notification": { },
  "notify_json": "..."
}
```

已標記過則 `idempotent: true`。若給新的 `--message-id` 會更新 `channel_message_id`。

### `batch-status [--batch-id <id>]`

省略 `--batch-id` 時用最新建立的批次。

```json
{
  "ok": true,
  "batch_id": "...",
  "status": "running",
  "complete": false,
  "counts": {"queued": 0, "done_analyzed": 1, "failed": 0, "passed": 0, "rerecord_requested": 0},
  "latest": [ { "job_id": "...", "label": "...", "attempt": 1, "status": "...", "verdict": "WARN" } ],
  "jobs": [ ],
  "state_json": "..."
}
```

`counts` 只統計每個 label 的最新 attempt。

### `decide --job-id <id> --decision <...> [--by <user>] [--note <text>] [--override key=val ...] [--force]`

決策字詞（大小寫不拘的英文，中文需原詞）：

| 輸入 | 正規化 |
| --- | --- |
| `pass`、`ok`、`過`、`通過` | `pass` |
| `rerecord`、`redo`、`retry`、`重錄` | `rerecord` |

`--override` 可重複。只允許合法 `[motion]` 鍵（含 0.3.12 的 `orbit_*`、`target*`、`curve`、`curve_look`、`keyN`），值不可注入換行或區段。每個鍵先單獨檢查，蓋到原 job 的 `[motion]` 上之後再整體檢查；蓋法和 Viewer 相同：覆寫某個點或它的 `_world` 時，原 job 的另一半不保留；覆寫任何 `keyN`／`keyN_world` 時，原 job 的曲線關鍵點全部換成這次給的（要從 `key1` 給完整）。

`pass` 成功：

```json
{
  "ok": true,
  "idempotent": false,
  "job_id": "...",
  "batch_id": "...",
  "decision": "pass",
  "new_job_id": null,
  "decision_json": "..."
}
```

已通過再判一次：`idempotent: true`。

`rerecord` 成功：

```json
{
  "ok": true,
  "idempotent": false,
  "job_id": "...",
  "batch_id": "...",
  "decision": "rerecord",
  "new_job_id": "...-a2",
  "queue_ini": "C:\\...\\batch\\queue\\...-a2.ini",
  "attempt": 2,
  "parent_job_id": "...-a1",
  "decision_json": "..."
}
```

同一舊 job 已重錄過且未加 `--force`：不再寫新 queue 檔，回傳既有 `new_job_id`，`idempotent: true`，並同樣帶 `decision_json`。

`--force`：即使已排過重錄，仍再產生下一個 attempt。

`failed`（沒有影片）的 job 不能直接判 `pass`，必須加 `--force`。

對已排重錄的 job 用 `--force` 判 `pass` 時：若重錄 INI 還在 `queue\`（尚未進入 running／done），會刪除該 INI，把 `latest_by_label` 指回原 job，並把子 job 標成 `cancelled`。

job 尚未出結果、找不到 job、失敗 job 未 `--force` 就判過、或已重錄卻改判 `pass`（未 `--force`）：`ok: false`。

### `mirai_bridge.py` 結束碼

| 碼 | 意義 |
| --- | --- |
| 0 | 成功 |
| 1 | 找不到、驗證失敗、決策不合法、缺少必要參數 |
| 2 | 未知命令 |
| 3 | 其他錯誤 |

失敗時 stdout 仍為 UTF-8 JSON：`{"ok": false, "error": "...", "command": "..."}`。參數解析失敗時 `command` 可能為 `null`。

## 建議接法

1. `batch_run.py submit --list shots.json --json`
2. Viewer 消費 `queue\`（另一工作樹實作）
3. `batch_run.py watch` 常駐（或週期 `process-once`）
4. MIRAI 輪詢 `mirai_bridge.py list-pending --json`，發 Discord 後 `mark-notified`
5. 使用者回覆後 `decide --decision 過` 或 `重錄`
6. 需要總覽時 `batch-status --json`
7. 要整批停下：`batch_run.py stop`

不要改 take 的 `.json`／`.csv`／`.mp4`。縮圖用通知裡的 `contact_jpg`。

## 測試

```text
python -m unittest discover -s tools/polaris-cam/analysis/tests -v
```
