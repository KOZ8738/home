# Polaris Cam ↔ MIRAI 契約（第 2～4 層，CAM 端）

本文件只描述 **CAM 工作區** 提供的檔案與 CLI。HOMEAI 的 MIRAI 程式不在此實作；之後用 subprocess 呼叫這裡的指令即可。

第 1 層單 take 分析仍見 [`README.md`](README.md)。`analyze_take.py --watch` 可與批次監看同時跑。

根目錄預設和 Viewer 相同（見下方 `output_dir`）：

```text
%LOCALAPPDATA%\Polaris Cam\motion\
```

所有 CLI 都接受 `--motion-dir <path>`，指向 **motion 根目錄**（不是 `batch` 子目錄）。測試請用暫存資料夾，不要開 MSFS。HOMEAI `cam-notify.js` 的 `camMotionDir` 必須是同一個資料夾（HOMEAI 不在這裡改）。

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
    stop.flag                        存在則 Viewer 錄完目前這段後不再取下一件（Watch 也結束；start.flag 不會被取用）
    start.flag                       Viewer 閒置時取用：`watch` 常駐等待、`batch` 或空白跑一批（見下方）；Python 自動重錄後在特定條件下也會寫 `batch`，用不到時自己收回；MIRAI 判「重錄」後也可能寫 `batch`（0.3.14，見 `decide`）
    stop.flag.alerted                Viewer 自用：已為哪一個 stop.flag 寫過 batch_stopped 告警（Python 可忽略）
    viewer.heartbeat.json            Viewer 心跳（批次中約每 2 秒更新；見下方）
    alerts\<時間>-<序號>-<kind>.alert.json  Viewer 告警事件（需要人處理時；見下方）
    alerts\processed\               Python 轉成通知後搬來（Level 2 第三輪）
    alerts\rejected\                Python 讀不懂、放超過 1 分鐘的告警檔
    state\<batch_id>.json            Python 批次狀態
    state\_alerts.lock               Python 轉告警時的鎖
    pending\<job_id>.wait.json       Python：等 take 檔案／分析重試
    pending\<job_id>.running.json    Python 看門狗：第一次看到 running\<job_id>.ini 的時間
    decisions\<job_id>.decision.json 過／重錄決策
    mirai\outbox\<job_id>.notify.json
    mirai\outbox\batch-<batch_id>.complete.notify.json
    mirai\outbox\alert-<時間>-<序號>.notify.json   Viewer 告警轉成的通知（Level 2 第三輪）
    reports\<batch_id>.summary.md      批次總表（人讀，batch_complete 時或 smoke_batch.py summary 寫）
    reports\<batch_id>.summary.json    批次總表（機器讀）
```

`<motion>` 預設是 `%LOCALAPPDATA%\Polaris Cam\motion`。`polaris-cam.ini` 的 `[motion] output_dir=` 設成本機絕對路徑（例如 `E:\PolarisCamMotion`；不接受 UNC `\\`、相對路徑、`..`、磁碟根目錄、網路磁碟或不存在的磁碟）時，Viewer 改用那個資料夾。Python 端（Level 2 第三輪起）沒給 `--motion-dir` 時跟 Viewer 一樣：設了 `POLARIS_CAM_SETTINGS` 時用它旁邊的 `motion`；否則以**唯讀**方式讀 `polaris-cam.ini`（`%APPDATA%\Polaris Cam\polaris-cam.ini`；UTF-16LE（含 BOM）、UTF-8、CP950 都讀得懂；不改內容、不動修改時間、不存在時不建立）的 `[motion] output_dir`，照 Viewer 的規則檢查（本機磁碟代號＋至少一層資料夾，`/` 當 `\`，最多 180 字，固定或卸除式磁碟且存在），能用就用，不能用就退回預設。`output_dir` 只看視窗自己的 ini：工作檔 `[motion]` 寫了也不採用。磁碟請至少留 20 GB（低於 15 GiB 時批次熔斷，`disk_low`）。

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

- `path`：`mount`、`marks`、`orbit`、`curve`、`fixed`（小寫；其他值直接拒絕，不會當成 `mount`；`fixed` 是 0.3.15 起）。
- 繞圈：`target`（`r,u,f` 三個數字、各在 ±200 公尺內；`mark`；或 `ahead:<大於 0 的公尺>`）、`target_mark`、`target_mark_world`、`orbit_from`（`start`／`mount`）、`orbit_sweep`（-360～360、不可為 0）、`orbit_rise`（±400）、`orbit_widen`（±600）、`orbit_look`（`frame`／`center`／`fixed`）、`orbit_roll`（`keep` 或 -180～180）。
- 曲線：`curve`（`catmull`／`bezier`）、`curve_look`（`keys`／`target`／`tangent`）、`key1`～`key16`、`key1_world`～`key16_world`。
- 記下的點（`start`、`end`、`target_mark`、`key1`～`key16`）是 7 個 ASCII 數字（位置 3、Pbh 3、fov 1），`*_world` 是 3 個（緯度、經度、高度）。`start`、`end`、`target_mark` 和它們的 `_world` 可留空；`keyN`／`keyN_world` 不可留空（`submit` 與 `decide --override` 都會拒絕）——不想改曲線就整個不寫。`*_world` 要和它的點一起寫。Viewer 端一個點和它的 `_world` 是一組：只寫其中一個，另一個不沿用 `polaris-cam.ini` 的。
- 曲線關鍵點要從 `key1` 連續寫、3～16 個（`curve=bezier` 時 4、7、10、13 或 16 個）；中間跳號、某個點讀不懂、或 `keyN_world` 沒有 `keyN`，Viewer 都會拒絕整個 job，不會只錄前面幾個點。工作檔只要寫了任何一個 `keyN`／`keyN_world`，Viewer 就只用工作檔的整條曲線，不會混進 `polaris-cam.ini` 記的其他點；一個都沒寫時用視窗裡記下的。
- 所有數值只收 ASCII 有限數字（不收 `nan`、`inf`、全形數字），值不可含換行、`[`、`]`。
- 定點錄影（`path=fixed`，Polaris Cam 0.3.15 起）：鏡頭停在記下的起點（`start`，可以只寫在 `polaris-cam.ini`）不動，錄 `seconds` 秒、每秒 `fps` 張，一共 `seconds × fps` 張（四捨五入、至少 2 張；`lead`、`tail` 不用）。只需要 `start` 和合法的 `seconds`／`fps`；`end`、`target`、`target_mark`、`orbit_*`、`curve*`、`keyN` 都不讀、也不要求——工作檔或 ini 裡留著的舊值不會讓它被拒絕（例如只有 2 個 `keyN` 不會被當成「曲線點未滿 3 個」）。一段最多 1800 張（`fps=30` 時 60 秒）：工作檔同時寫了 `seconds` 和 `fps` 時 `submit`／`decide --override` 就會拒絕超過的；只寫其中一個時由 Viewer 依 ini 的另一個判斷。沒有 `start` 時 Viewer 以 `bad_job` 拒絕這段，原因寫「定點（起點 start）還沒有記下」。
- 定點錄影的 take：`.json` 的 `path.kind` 是 `"fixed"`，`path.lead`、`path.tail` 是 0，另有 `path.fixed`（`from` `"start"`、`seconds`、`pictures`、`pace` `"real-time"`）與 `recorded.held_pictures`、`recorded.held_again`、`recorded.window_seconds`；`.csv` 欄位與其他路徑相同，每一列都是定點（`phase` 全是 `move`）。第一張和其他路徑一樣送出姿勢、等畫面靜止；之後每張不再送姿勢，只等 MSFS 的下一張新畫面（照實際時間的節奏），每張之間 MSFS 讀回的鏡頭都要還在定點；被動過（或讀不回）就送回定點、重新等靜止（`held_again` 加 1）。取消、MSFS 拿回鏡頭、視窗縮小或 Windows 鎖定的處理和其他路徑相同。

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

| `failure_kind` | 意思 | 批次（Level 2 第二輪起） |
|------|------|------|
| `sim_quit` | 模擬器關掉 SimConnect 連線（the simulator closed the connection） | 計一次失敗，之後**等 MSFS**（`waiting_msfs`） |
| `bridge_gone` | MSFS 裡的 bridge 沒心跳、沒接上或其他失敗；開錄時連不上運動控制也算 | 計一次失敗，之後**等 MSFS**（開錄前偵測到時不取 job，只等） |
| `acquire_timeout` | 等 MSFS 交出鏡頭逾時（例如下機走動的視角） | 計一次失敗，繼續 |
| `game_controlled` | MSFS 拿回鏡頭：選單、暫停、過場、add-on camera 被關、鏡頭被別的東西移動 | 計一次失敗，繼續（0.3.14：解鎖、視窗還原或 MSFS 回來後的**第一段**以它或 `acquire_timeout` 失敗時，那段退回 `queue\`、不算失敗，批次進 `paused_menu`；見「等待與暫停」） |
| `window_minimized` | MSFS 視窗最小化、被系統隱藏（cloak）、畫面大小為 0，或錄影中視窗消失 | 計一次失敗，之後**暫停**（`paused_minimized`；開錄前偵測到時不取 job、不向 MSFS 要鏡頭；Viewer 只讀取視窗狀態，絕不還原或操作 MSFS 視窗） |
| `no_frames` | 5 秒沒有新畫面、擷取失敗，或錄影中視窗大小改變 | 計一次失敗，繼續 |
| `addon_blocked` | 偵測到 ChasePlane（`found()`），或鏡頭被另一個外掛拿走 | **立即熔斷** |
| `frame_generation` | 畫格生成開著 | **立即熔斷** |
| `disk_low` | 輸出資料夾所在磁碟剩餘空間低於 15 GiB（開錄前檢查；寫檔失敗時磁碟也不足亦歸此類） | **立即熔斷**（`stop.flag` 內容 `stop` 換行 `disk_low`）；清出空間後要先刪掉 stop.flag（或 `batch_run.py stop --clear`）再開始 |
| `session_locked` | Windows 已鎖定（`WTS_SESSION_LOCK`）；鎖定期間失去視窗、畫面或 MSFS 的鏡頭（`game_controlled`、`acquire_timeout`，0.3.14）也歸此類 | 0.3.14 起批次中的這一段**退回 `queue\`**（不寫結果、不算失敗、不用掉重試），之後**暫停**（`paused_locked`；開錄前偵測到時不取 job）；退不回去時才照舊計一次失敗。手動單段錄影照舊立刻報錯 |
| `cancelled` | 使用者取消、視窗關閉（`WM_CLOSE`／`WM_ENDSESSION`），或上次沒正常結束、下次開始時收尾 | 停批，不計入熔斷 |
| `bad_job` | 工作檔格式壞掉、id 不一致、參數讓路徑規劃失敗 | 計一次失敗，繼續 |
| `encoder` | H.264 編碼器或 MP4 失敗 | 計一次失敗，繼續 |
| `unknown` | 其他（例如視窗太小、畫面一直不靜止） | 計一次失敗，繼續 |
| `viewer_gone` | **只有 Python 看門狗寫**：Viewer 被關掉、當機或失聯，工作留在 `running\`（見下方「Python 看門狗」） | Python 收尾，照一般失敗處理 |

「計一次失敗」：連續 3 段失敗（不含取消）就熔斷；中間有一段 `ok: true` 就歸零。例外見下方「MSFS 回來」：等完 MSFS 後的第一段以 `game_controlled`、`acquire_timeout`、`bridge_gone` 或 `sim_quit` 失敗時先退避、不計入（最多 6 次）。結果檔寫不進 `done\`（`not_stored`）也立即熔斷。熔斷時 Viewer 寫入 `batch\stop.flag`（第二行是原因：`disk_low`、`addon_blocked`、`frame_generation`、`not_stored` 或 `consecutive_failures`）、不再取 job、寫一筆 `halted` 告警，心跳的 `state` 變成 `halted`。

ChasePlane 的熔斷仍以 take 的結構化旗標為準（`failed-*.json` 的 `chaseplane`，見下方），與 `failure_kind` 一致時兩者都會讓批次停下。

### Python 端：自動重錄、不再重試、熔斷（Level 2 第三輪）

`batch_run.py watch`／`process-once` 處理每個 `result.json` 時（在該批的鎖裡）：

- 讀 `failure_kind`（`result.json` 沒有時看 `failed-*.json`；兩邊都沒有＝舊檔，存成 `null`，照以前處理）。不是小寫英數底線的值存成 `unknown`；這一版不認得但格式正確的字照存，當成不可自動重錄。存進 state 的 job（`failure_kind`），`take_failed` 的 `summary` 與總表原因前面加中文分類，例如 `MSFS 視窗縮小 [window_minimized]：…`。
- **自動重錄一次**：只在下列條件**全部**成立時，用 `enqueue_rerecord(..., by="auto-watchdog")` 排第 2 次（新 job 有 `requested_by: "auto-watchdog"`，state 的 `auto_retry_count[label]` 加一）：分類屬於 `sim_quit`、`bridge_gone`、`acquire_timeout`、`game_controlled`、`no_frames`、`window_minimized`、`session_locked`、`viewer_gone`；這是第 1 次（`attempt` 1）而且這個 label 還沒自動重錄過；`stop.flag` 不存在；這批沒有熔斷；沒有人已經決策；沒有 `--no-auto-retry`。`bad_job`、`frame_generation`、`addon_blocked`、`disk_low`、`cancelled`、`encoder`、`unknown`、未知與沒有分類的失敗**永不**自動重錄。排了時 `take_failed` 的 `summary` 結尾加「（已自動排第 2 次重錄（<新 job_id>））」，該批不會在這時寫 `batch_complete`（還有一段在排隊）。
- **非 Watch 批次自動重錄後會寫出 `start.flag`，由 Viewer 閒下來時自動接續錄完——只在最後一段剛錄完時**：新 job 的 `.ini` 寫進 `queue\` 之後，Python 以 `.tmp`＋改名原子寫入 `batch\start.flag`（內容 `batch` 換行），而且只在下列條件**全部**成立時才寫（也就是最後一段剛錄完、Viewer 正在收尾或剛閒下來，佇列只剩這一筆重錄）：
  - `stop.flag` 不存在，`start.flag` 也還不存在（不覆寫 Watch 或人寫的）；
  - `viewer.heartbeat.json` 在、`pid` 還在執行，而且 `state` 是 `cooldown`（`updated_at` 在 `viewer_stale_seconds` 內）或 `idle`（`idle` 只寫一次、`updated_at` 不再更新，只看 `pid`）；
  - `queue\` 裡的 `.ini` **只有**剛排的這一筆。

  心跳是 `recording`、`standby`、`waiting_msfs`、`paused_minimized`、`paused_locked`、`paused_menu`、`halted`、`starting`、`stopping`、`dialog`（0.3.14f1：Viewer 自己的對話框開著，關掉前不取 `start.flag`），沒有心跳，或 `pid` 已不在（含 `viewer_gone`）時**一律不寫**：Viewer 還在跑這批時它自己會從 `queue\` 取到第 2 次；`queue\` 還有別的工作而 Viewer 已閒著，代表有人剛取消，不能替他重開；Viewer 不在時，也不讓下次開 `polaris-cam.exe` 時一開就錄。寫了時 state 的那個 job 有 `auto_retry_start_flag: true`，批次層記 `start_flag_job_id`（第 2 次的 job_id）、`start_flag_mtime_ns`、`start_flag_written_at`。
- **用不到的 `start.flag` 由 Python 自己收回**：這個 `start.flag` 還在、內容仍是 `batch`（去掉 BOM 與空白後第一個字，不分大小寫）、而且修改時間就是寫入時那一個時，下列任一情況就把它刪掉：第 2 次已經有結果（成功、失敗或取消）；它已離開 `queue\`（被 Viewer 在同一批取走，或被人移走）；`stop.flag` 在（`batch_run.py stop` 當下就收回，`watch` 每一輪也會檢查）；Viewer 已不在（沒有心跳或 `pid` 結束）。state 沒記到 `start_flag_mtime_ns`（`null`：舊的 state，或寫完當下就被取走）時一律不刪：那時在的 `batch` 可能是 MIRAI 或別人寫的，只清掉記錄（`stop` 的 `start_flag_released` 也不列這批）。收回後清掉 `start_flag_job_id`，記 `start_flag_released_at` 與 `start_flag_release_reason`（`result`、`left_queue`、`stop_flag`、`viewer_gone`）；job 的 `auto_retry_start_flag` 留著當紀錄。內容是 `watch` 或別人另外寫的 `start.flag` 一律不動。
- 寫 `start.flag` 失敗（例如被防毒軟體鎖住而丟出 `OSError`）只記一行 log：第 2 次照樣留在 `queue\`、state（含 `auto_retry_job_id`）照常存檔，下次開始批次時會錄到。
- **不再重試（poisoned）**：`attempt` ≥ 2 的 job 又失敗（不含取消、不含下面「MSFS 回來」的四種分類）時標 `poisoned: true`，label 加進 state 的 `poisoned_labels`，從此不自動重錄；`summary` 加「第 N 次仍失敗，不再自動重錄」。使用者仍可回覆「重錄」。
- **MSFS 回來的退避不算（Level 2 第三輪補修）**：分類是 `sim_quit`、`bridge_gone`、`acquire_timeout`、`game_controlled` 的失敗，Python 的 `consecutive_failures` **不加一也不歸零**，也**不標 `poisoned`**（ChasePlane 擋住的除外，照樣立即熔斷）。這是 Viewer 等完 MSFS 後的退避（`MsfsReturn`，最多 6 次，之後它自己計數並熔斷），由 Viewer 負責；Python 不重複計算。每個 label 仍最多自動重錄一次：第 2 次又是這幾種分類時只標失敗、`summary` 加「第 N 次仍失敗（MSFS 回來時的等待，不計入熔斷），不再自動重錄」，不會排第 3 次。
- **Python 熔斷**：state 的 `consecutive_failures` 遇到 `ok` 的 take 歸零，每段非取消（`cancelled` 不是 `true`、分類不是 `cancelled`）、不是上面四種 MSFS 分類的失敗加一。達到 3，或分類是 `disk_low`、`addon_blocked`、`frame_generation`（或 `failed-*.json` 的 `chaseplane: true`）時：state `halted: true`、`halted_reason`（`consecutive_failures` 或那個分類）、`halted_at`，不再自動重錄；`batch\stop.flag` 還不存在時寫入 `stop` 換行 `python_circuit_breaker`（已存在就不動，例如 Viewer 自己熔斷寫的）。熔斷那一段的 `summary` 加「批次已熔斷（…），已寫入 stop.flag」。
- **解除熔斷**：`halted: true` 的批次處理下一個結果時，若 `stop.flag` 已經不在（有人手動刪掉或 `stop --clear`），先把 `halted` 設回 `false`、`consecutive_failures` 歸零（記 `halted_cleared_at`）再計數，所以要再連續 3 段失敗才會再熔斷，不會一段失敗就又熔斷。`batch_run.py stop --clear` 刪 stop.flag 時也直接重設：所有 `halted` 的批次，以及最新一批（`consecutive_failures` 大於 0 時），JSON 輸出的 `reset_batches` 列出重設了哪幾批（該批的鎖 2 秒拿不到就跳過）。

## Python 看門狗（`running\`，Level 2 第三輪）

`batch_run.py watch`／`process-once` 每一輪先檢查 `batch\running\*.ini`（每個 job 在它那批的鎖裡做，鎖 2 秒拿不到就留到下一輪；任何錯誤只記 log，不會讓監看停下）。門檻在 `thresholds.ini [watch]`：`running_grace_seconds`（10）、`viewer_stale_seconds`（60）、`running_job_timeout_seconds`（600）、`recording_job_timeout_seconds`（3600）。

1. 檔案移動不會改修改時間（`running\` 的 `.ini` 時間是排進 queue 的時間），所以看門狗把**第一次看到它的時間**記在 `pending\<job_id>.running.json`，之後都從這個時間算。離開 `running\` 的 job，記錄會刪掉。0.3.14 起 Viewer 會把 Windows 鎖定或 MSFS 選單中止的那一段從 `running\` 退回 `queue\`（見「等待與暫停」）：看門狗下一輪看不到它，只刪掉這份記錄，不寫 `viewer_gone`；它再被取走時從那時重新計時。
2. 第一次看到後的 `running_grace_seconds` 內不動它。
3. `done\<job_id>.result.json` 已經在：只把 `running\<job_id>.ini` 移到 `done\`。
4. 讀 `viewer.heartbeat.json`（不存在、半寫、不是 JSON、`pid` 不是正整數或沒有 `state` 都算沒有心跳），用 `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)`＋`GetExitCodeProcess == STILL_ACTIVE` 看 `pid`（和 `state\*.lock` 相同；`ERROR_ACCESS_DENIED` 算還在，只有 `ERROR_INVALID_PARAMETER` 或已結束才算不在）。下列任一情況**連續一整個 `running_grace_seconds`** 就收尾（只讀到一次不算）：
   - 沒有有效心跳，或心跳的 `pid` 已經不在；
   - 心跳 `state` 是 `idle`、`halted`、`standby` 或 `dialog`（Viewer 沒在錄任何一段；`dialog` 見下方「`viewer.heartbeat.json`」）；
   - 心跳 `state` 不是 `idle`／`halted`，但 `updated_at` 超過 `viewer_stale_seconds` 沒更新（Viewer 卡住）；
   - 心跳在錄另一段（`active_job_id` 不是這個 job；`starting`、`stopping` 這兩個過渡狀態不看這一條）；
   - 心跳是等待狀態（`waiting_msfs`、`paused_minimized`、`paused_locked`、`paused_menu`）而沒有 `active_job_id`：Viewer 錄到一半的工作都會退回 `queue\`，這時留在 `running\` 的不是它在錄的。等待本身可以持續到 2 小時，`queue\` 裡的工作不受看門狗影響。
5. 在 `running\` 超過 `running_job_timeout_seconds`（600 秒）也收尾——但心跳是新的（`updated_at` 在 `viewer_stale_seconds` 內）、`pid` 還在、`state` 是 `recording` 而且 `active_job_id` 就是這個 job 時，改用 `recording_job_timeout_seconds`（3600 秒；兩者取大，設 0＝不放寬），長鏡頭（最多 1800 張、每張確認）不會錄到一半被切掉。沒有心跳、心跳過期、心跳在錄別段或在其他狀態時照 600 秒。
6. 收尾照 Viewer `complete_job` 的順序：先 `assert_safe_id(job_id)`、從 `.ini` 讀 `batch_id`、`label`、`attempt`，再把 `running\<id>.ini` 移到 `done\<id>.ini`；移之前已經不見（Viewer 剛好自己收了）或移完 `result.json` 已出現時就不寫。否則原子寫入：

```json
{
  "schema": 1,
  "job_id": "...",
  "batch_id": "...",
  "label": "...",
  "attempt": 1,
  "ok": false,
  "cancelled": false,
  "failure_kind": "viewer_gone",
  "started_at": "看門狗第一次看到的時間",
  "finished_at": "...",
  "take_stem": null,
  "take_json": null,
  "failed_json": null,
  "summary": "Viewer 已結束、當機或逾時失聯，遺留工作已由 Python 看門狗收尾。",
  "reaped_by": "python-watchdog",
  "reap_reason": "為什麼（例如 Viewer（pid 12345）已經不在執行）"
}
```

之後同一輪照一般結果處理：`viewer_gone` 會自動重錄一次並發 `take_failed`。逾時收尾時 Viewer 若其實還在錄，它之後寫的 `result.json` 會蓋過這份，但這個 job 已處理過，不會再處理。

## `viewer.heartbeat.json`

Viewer 在批次狀態改變時（開始、開錄某段、段間冷卻、待命、等待／暫停、停止中、結束）與批次進行中約每 2 秒，以原子寫入更新 `batch\viewer.heartbeat.json`；批次結束、或這次跑過批次的視窗關閉時寫 `state: "idle"`（熔斷後是 `"halted"`；沒跑過批次的視窗關閉時不會覆寫別次留下的心跳）。沒有 `batch\` 資料夾時不會為了心跳去建立它。

0.3.14f1 起，沒在跑批次（原本是 `idle`）而 Viewer 自己的對話框（`MessageBoxW`：確認、警告、錯誤，主視窗或取景微調面板上的；疊開的也算，用計數）開著時，心跳改寫 `state: "dialog"`：第一個對話框打開的當下寫一次，最後一個關掉的當下再寫回原本的狀態（`idle`）。對話框開著時 Viewer 不取用 `start.flag`，所以這時不能把它當成「閒著、會自己開始」。這次執行沒寫過心跳的視窗不會因為對話框去改別次留下的心跳；`halted` 不會被改成 `dialog`。批次進行中（含段間的 `cooldown`）對話框開著時批次照常進行（計時器照跑，會自己從 `queue\` 取下一段），心跳照實寫，不改成 `dialog`。由選單開始的批次結束時的「批次結束通知」是不擋住的獨立小視窗，不算對話框（見「告警」）。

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

- `state`：`idle`、`starting`、`recording`、`cooldown`、`stopping`，以及（Level 2 第二輪起）`standby`（Watch 待命，佇列空）、`waiting_msfs`、`paused_minimized`、`paused_locked`、`halted`（熔斷後，直到下一次開始批次），以及（0.3.14 起）`paused_menu`（MSFS 停在暫停／ESC 選單或主選單，等它交回鏡頭），以及（0.3.14f1 起）`dialog`（沒在跑批次，但 Viewer 自己的對話框開著；見上）。
- `active_job_id`：只在 `recording` 時有值，否則 `null`。
- `batch_id`：目前或最後一段的批次；這次沒跑過批次時為 `null`。
- `failure_kind`：等待／暫停中是在等什麼（`waiting_msfs` 為 `sim_quit` 或 `bridge_gone`，`paused_minimized` 為 `window_minimized`，`paused_locked` 為 `session_locked`，`paused_menu` 為 `game_controlled`）；其他時候是最後一段的失敗分類，或批次停下的原因；最後一段成功時為 `null`。
- 判斷 Viewer 是否還活著：看 `pid` 是否仍在執行、`updated_at` 是否在幾秒內更新（批次中，包含 Watch 待命與等待中）。
- `idle`、`halted` 與 `dialog` 時 `updated_at` 不會再更新（只在變成這些狀態時寫一次），這是正常的；這時請只看 `pid`。
- Python 看門狗怎麼用心跳：見上方「Python 看門狗」。

Viewer 在批次（含 Watch 待命）或錄影進行中會要求 Windows 不關螢幕、不睡眠（`SetThreadExecutionState`），結束、取消或關窗時還原。

## 無人值守啟動：`--batch`、`--watch`、`start.flag`、Watch 選單（Level 2 第二輪）

- `polaris-cam.exe --batch`：跑完 `queue\` 現有與執行中新增的工作就結束批次（視窗留著）。
- `polaris-cam.exe --watch`：常駐等待（Watch）。佇列空了進 `standby`，每秒再看一次 `queue\`，之後寫入的 job 會自動接著錄；`stop.flag` 或再點一次選單才結束。兩個都帶時當成 `--watch`。
- 視窗已經在跑（`Local\PolarisCam.Window` 已存在）時再用 `--batch`／`--watch` 啟動：新程序以 `WM_COPYDATA`（`dwData` `0x50434231` 批次、`0x50434232` Watch）通知原視窗，原視窗閒下來就開始，新程序結束（結束碼 0 已送達、2 找不到視窗、3 沒回應、4 沒接受）。不會把原視窗還原或拉到最前面。不帶參數啟動時仍和以前一樣叫出原視窗。原視窗正在跑一般批次時收到 `--watch`，那一批會改成 Watch 繼續。
- `batch\start.flag`：Viewer 閒置（沒有批次、沒有錄影、沒有在記點、沒有自己的對話框開著——0.3.14f1 起也包含取景微調面板上的對話框，這時心跳是 `dialog`）時每秒看一次。上一批的「批次結束通知」（0.3.14f1）不算對話框：開著時照常取用，開始時自動關掉它。第一個非空白行（不分大小寫，可有 UTF-8 BOM）是 `watch` 就開 Watch，`batch`、空白或其他內容就跑一批。Viewer 讀完後先 `DeleteFileW`，刪成功才開始（不會重複觸發；寫入端還開著檔案時會等下一秒）。`stop.flag` 存在時不取用 `start.flag`（留著，等 stop.flag 刪掉才開始）。請用 `.tmp` 寫好再 rename 成 `start.flag`。
- **`start.flag` 一定要在 job 的 `.ini` 都寫進 `queue\` 之後才寫**：內容是 `batch` 而佇列是空的時候，旗標會被取用（刪掉），只留一行 log，不寫告警、不留任何狀態。
- 系統選單「運動控制：常駐等待批次佇列（Watch）」：開始前確認一次，之後同上；跑的時候選單打勾，再點一次停止待命並取消正在錄的那段。一般批次（不論手動或 `--batch`）正在跑時點它，不跳對話框，直接把那一批改成 Watch（和 `WM_COPYDATA` 收到 `--watch` 相同）。
- 手動批次或 Watch 的確認框開著時收到的 `--batch`／`--watch`（`WM_COPYDATA`）會在那一批開始時用掉：`--watch` 讓那一批直接變成 Watch，不會等它結束後自己再開一次。（確認框開著時不看 `start.flag`。）
- 系統選單的「執行批次佇列（batch）」與 Watch 在跳任何確認框之前先看 `stop.flag`：還在就提醒使用者先刪掉，不開始。
- 以上方式開始的批次（`unattended`）全程不跳任何 `MessageBox`：不確認、找不到 `UserCfg.opt` 時寫 log 與 `usercfg_missing` 告警後繼續、前置錯誤與 `running\` 收尾失敗只寫 log 與 `batch_stopped` 告警、結束摘要只寫 log。畫格生成開著與 ChasePlane `found()` 仍拒絕開錄並熔斷。`--batch`／`--watch` 時 `stop.flag` 還在就不開始，**同一個 `stop.flag`（以它的最後寫入時間判斷，記在 `stop.flag.alerted`）只寫一筆** `batch_stopped` 告警；排程定時重試不會洗版。stop.flag 刪掉後又被寫入（例如再次熔斷）會再寫一筆。
- 開始批次時 Viewer 不寫 `polaris-cam.ini`（`output_dir` 以唯讀方式讀）。

## 等待與暫停（Level 2 第二輪）

每段從 `queue\` 取出之前，Viewer 先看：Windows 鎖定 → `paused_locked`（Viewer 啟動時 session 已經鎖著也看得出來：註冊通知後以 `WTSQuerySessionInformationW(WTS_CURRENT_SESSION, WTSSessionInfoEx)` 查一次，`SessionFlags == WTS_SESSIONSTATE_LOCK`（0）即為鎖定；Windows 7 的旗標相反，所以只在 Windows 8 以上查）；MSFS 不在或運動控制沒回應（bridge 心跳、運動控制區塊心跳與版本，和「記下起點」用的檢查相同）→ `waiting_msfs`；MSFS 視窗最小化／隱藏／大小 0 → `paused_minimized`（只讀，不還原、不送鏡頭指令）。有一項不對就**不取 job**（留在 `queue\`），每秒再看一次；MSFS 回來穩定 5 秒、視窗還原或解鎖穩定 2 秒後自動續錄。`waiting_msfs` 超過 2 小時就停止批次（`batch_stopped`，不寫 stop.flag）。等待中 `stop.flag` 或使用者取消也會停批。錄影中遇到這些狀況的 job 先寫好 `done\<job_id>.result.json`（`ok: false`）並把 `.ini` 移到 `done\`，之後才進入等待；不會從半途續錄（例外：0.3.14 起 Windows 鎖定與 MSFS 選單，見下方，那一段退回 `queue\` 之後從頭重錄）。等待告警只在佇列裡確實還有下一件時才寫（一般批次佇列空了就直接結束；Watch 佇列空了是 `standby`，不等 MSFS）。

- **`sim_quit` 之後**：MSFS 關閉要好幾秒，這段時間它的 bridge 仍在寫心跳與 `status.pid`。Viewer 記下 `sim_quit` 當下的 `pid`；只要 bridge 回報的還是這個 `pid`，就仍算 `waiting_msfs`（不開始穩定計時、不取 job）。等 bridge 消失、或出現另一個非 0 的 `pid`（新開的 MSFS），才開始那 5 秒。MSFS 一直沒有真正結束時，2 小時後照常停批。
- **Windows 鎖定（0.3.14）**：批次錄影中收到 `WTS_SESSION_LOCK` 時，Viewer 立刻溫和中止這一段（還回鏡頭，不寫 `failed-*.json`），把 `running\<job_id>.ini` 原子搬回 `queue\<job_id>.ini`（內容不變），不寫 `done\` 的結果、不計入熔斷、不用掉 Python 的自動重錄，這次批次的件數也退回去，然後進 `paused_locked`。錄影中因失去視窗、畫面或 MSFS 的鏡頭而失敗、當時 Windows 已鎖定的那一段也一樣退回。`.ini` 搬不回去（例如被防毒軟體鎖住）時才照舊寫一筆 `session_locked` 結果。手動單段錄影不受影響，照舊立刻報錯。
- **MSFS 停在暫停／ESC 選單（0.3.14，`paused_menu`）**：Windows 鎖定時 MSFS 會開暫停選單並拿回鏡頭，解鎖後仍停在那裡。因此解鎖穩定 2 秒後不直接取 job，而是進 `paused_menu`（心跳 `paused_menu`、`failure_kind` 為 `game_controlled`；工作留在 `queue\`）。另外，解鎖、視窗還原或 MSFS 回來之後的**第一段**若以 `game_controlled` 或 `acquire_timeout` 失敗，那一段也照上面退回 `queue\`、不算失敗，進 `paused_menu`（有一段寫進 `done\` 前最多 6 次，之後照一般失敗計算）。`paused_menu` 中 Viewer 約每 12 秒以和「記下起點」相同的輕量方式向 MSFS 要一次鏡頭（不給姿勢、不寫任何檔、不跳視窗）：6 秒內沒拿到，或拿到後被 MSFS 收回，就還回去、等下一次；拿到且連續 10 秒沒被收回才算回到飛行畫面，這時還回鏡頭、從頭重錄那一段（寫 `resumed` 告警，內容「MSFS 已回到飛行畫面，批次從頭續錄這一段。」）。`paused_menu` 持續 20 秒才寫 `paused_menu` 告警（中途已回到飛行畫面就不寫），之後同一種等待每 30 分鐘再寫一次；解鎖後的告警內容是「Windows 解鎖後 MSFS 仍停在暫停／ESC 選單，請在 MSFS 按「繼續」回到飛行畫面，回到後會自動從頭續錄這一段。」。超過 2 小時沒回到飛行畫面就停止批次（`batch_stopped`，不寫 stop.flag，佇列原封不動）。等待中 Windows 又鎖定、MSFS 不在或視窗被縮小，照那一種等待處理。
- **Level 2 的「MSFS 回來」**指的是 MSFS 裡的 Polaris Cam bridge 已載入且有心跳（運動控制有回應），**不是** Level 3 的「已離開主選單、在飛行中」閘門；MSFS 回到主選單時 bridge 就有心跳了。因此等完 MSFS 後的**第一段**若以 `bridge_gone` 或 `sim_quit` 失敗（0.3.14 起 `game_controlled`、`acquire_timeout` 改成上面的 `paused_menu`）：結果照常寫進 `done\`（`ok: false`），**不計入熔斷**，批次再回到 `waiting_msfs`，這次穩定 15 秒（只寫 log，不寫告警；心跳仍是 `waiting_msfs`），之後的第一段同樣處理。這種退避最多 6 次（有一段 `ok: true` 就歸零），超過之後照一般失敗計算，連續 3 段一樣熔斷。第一段的其他失敗（`bad_job`、`frame_generation`、`addon_blocked`、`disk_low`、`encoder` 等）照常計算或熔斷。沒有人在 MSFS 前面時，MSFS 重開後停在主選單的情況 Level 2 無法自己解決，最後會熔斷（`consecutive_failures`）。

## `alerts\<時間>-<序號>-<kind>.alert.json`（Level 2 第二輪）

Viewer 在需要人處理時寫一個告警檔（原子寫入；讀取端只讀 `*.alert.json`，忽略 `.tmp`）。檔名例：`20261218-064000-001-paused_minimized.alert.json`；同一秒內序號遞增，已用過的「時間＋序號」會跳過，不會覆寫也不會重複 `alert_id`。UTF-8（無 BOM）。

```json
{
  "schema": 1,
  "alert_id": "alert-20261218-064000-001",
  "kind": "paused_minimized",
  "failure_kind": "window_minimized",
  "batch_id": "batch-20261218-063000",
  "job_id": "batch-20261218-063000-002-orbit-a1",
  "message": "MSFS 的視窗被最小化或隱藏了，已暫停批次（Cam 不會去動 MSFS 的視窗，也沒有再送鏡頭指令）。請還原 MSFS 視窗，還原 2 秒後自動續錄。",
  "created_at": "2026-12-18T06:40:00+08:00"
}
```

| `kind` | 什麼時候 | `failure_kind` |
|------|------|------|
| `waiting_msfs` | 開始等 MSFS | `sim_quit` 或 `bridge_gone` |
| `paused_minimized` | MSFS 視窗最小化／隱藏而暫停 | `window_minimized` |
| `paused_locked` | Windows 鎖定而暫停 | `session_locked` |
| `paused_menu` | MSFS 停在暫停／ESC 選單（或主選單）拿不到鏡頭而暫停，持續 20 秒才寫（0.3.14） | `game_controlled` |
| `resumed` | 上面四種已說過的等待結束、批次繼續 | `null` |
| `halted` | 熔斷（已寫 stop.flag） | 觸發的那段的分類（結果寫不進去時可能是 `null`） |
| `batch_stopped` | 無人值守批次結束且有失敗，或非預期停止（視窗關閉、等 MSFS 超過 2 小時、無法開始）；熔斷已寫 `halted` 時不再重複 | 最後一段的分類或 `null` |
| `usercfg_missing` | 無人值守時找不到 `UserCfg.opt`（無法確認畫格生成），批次照常繼續；同一個 `usercfg=` 只寫一次 | `null` |

- 防洗版：同一種等待／暫停只寫一次，直到真的恢復（寫 `resumed`）、換成另一種、或同一種持續超過 30 分鐘才再寫。
- `batch_id`／`job_id`：沒有時為 `null`；等待告警的 `job_id` 是正在等的那一件（還在 `queue\`）；錄影失敗後的等待也只在佇列裡確實有下一件時才寫，`job_id` 就是那一件。
- 由手動「執行批次佇列（batch）」開始的批次結束時仍顯示摘要，不寫 `batch_stopped`；等待、恢復、熔斷的告警則一律寫。0.3.14f1 起摘要是深色的「批次結束通知」小視窗，不再是 `MessageBox`：不擋住 Viewer（`start.flag` 照常取用，心跳照常是 `idle`），按確定、Enter、Esc 或關閉只關通知；收到 `start.flag`、`--batch`／`--watch` 或從選單開始批次／Watch 時自動關掉。
- `paused_menu` 告警（0.3.14f1）：Viewer 已經從 MSFS 拿到鏡頭、正在確認那 10 秒時不寫（12/19 第二次詢問在第 12 秒拿到鏡頭，第 20 秒仍寫了「請按繼續」，第 22 秒就恢復）；確認中被 MSFS 收回時，下一次檢查（已滿 20 秒）才補寫；確認通過就直接續錄，不寫 `paused_menu`。
- **Viewer 從不刪除或搬移 alerts 檔**；處理過的告警由 Python 搬走或刪掉，否則資料夾會一直變大。
- 檔名（`<yyyyMMdd-HHmmss>-<序號>`，本機時間）依字串排序就是時間順序；同一秒內以序號區分。
- MSFS 主選單退避（見「等待與暫停」）只寫 log，不寫告警。

### Python 把告警轉成 MIRAI 通知（Level 2 第三輪）

`batch_run.py watch`／`process-once` 每一輪（拿 `state\_alerts.lock`，2 秒拿不到就下一輪）依**檔名順序**（＝時間順序）讀 `alerts\*.alert.json`（`.tmp` 不看）。要 `schema` 是 `1`、`alert_id` 是安全 id（英數開頭，只有英數、點、底線、連字號，沒有 `..`，最多 120 字）、`kind` 是小寫英數底線。不合格的檔（壞 JSON、不是 UTF-8、不是物件、欄位不對）先跳過，放超過 1 分鐘仍不合格就搬到 `alerts\rejected\`。

每個告警寫成 `mirai\outbox\alert-<…>.notify.json`（`alert_id` 已是 `alert-` 開頭時檔名就是 `<alert_id>.notify.json`，否則前面加 `alert-`；job 的通知檔名以 `-a<attempt>` 結尾，不會撞名），`notification_id` 是 `notify-` 加檔名主幹。只寫一次：同名檔已存在（同一個 `alert_id`）就不覆寫，保留它的 `notified`。寫好後把告警原子搬到 `alerts\processed\`。MIRAI 沒開時通知一直留在 outbox（`notified: false`），上線後照常送出。

格式與 HOMEAI `cam-notify.js`（不改它）完全相容：`schema` 1，`event` 一律是 `batch_complete`（Level 2 第三輪補修起；`job_id: null`，cam-notify.js 不會把告警記成那個 job 的訊息，回覆告警也不會變成對 job 的決策），`verdict` 是 `PASS`／`WARN`／`FAIL`，`notification_id` 符合 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,4095}$`，`job_id` 符合 `^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$`，都沒有 `..`，`contact_jpg` 為 `null`。

| 告警 `kind` | `verdict` | `summary` 開頭 |
|------|------|------|
| `waiting_msfs` | `WARN` | 【等待 MSFS 回來】 |
| `paused_minimized` | `WARN` | 【MSFS 視窗縮小暫停】 |
| `paused_locked` | `WARN` | 【Windows 鎖定暫停】 |
| `paused_menu` | `WARN` | 【MSFS 停在選單暫停】 |
| `resumed` | `PASS` | 【已恢復續錄】 |
| `usercfg_missing` | `WARN` | 【未找到 UserCfg.opt】 |
| `halted` | `FAIL` | 【批次已熔斷】 |
| `batch_stopped` | `FAIL` | 【批次已停止】 |
| 這一版不認得的 `kind` | `WARN` | 【Polaris Cam 告警：<kind>】 |

每一則都是 `event: "batch_complete"`、`job_id: null`、`label`／`attempt` 為 `null`、`summary_md: null`。告警有合法 `job_id` 時，`summary` 在開頭之後寫出是哪一段：`「<label>」job <job_id>：`（label 從那批的 state 查，查不到就只寫 `job <job_id>：`），接著是告警的 `message`（一行；沒有時用該 `kind` 的預設說明），`failure_kind` 的中文分類不在文字裡時加在括號內。例：`【MSFS 視窗縮小暫停】「01-a」job batch-al-001-01-a-a1：MSFS 的視窗被最小化或隱藏了，已暫停批次。…（MSFS 視窗縮小 [window_minimized]）`。

`batch_id`：告警的 `batch_id` 合法時照用，否則 `"system-alert"`。另有 `source: "viewer_alert"`、`alert_id`、`alert_kind`、`alert_job_id`（告警原本的 `job_id`；通知的 `job_id` 一律是 `null`）、`alert_job_label`（查到的 label，查不到為 `null`；只在告警有 `job_id` 時有這欄）、`failure_kind`、`alert_json`（搬到 `processed\` 後的路徑）。`mark-notified` 標記告警時，不會把該批的 `complete_notified` 設成 `true`。告警不算進任何 job 的 `notify_status`（見下方總表）。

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

Level 2 第三輪起另有（舊檔沒有時當成 0／`false`／空）：批次的 `consecutive_failures`、`halted`、`halted_reason`、`halted_at`、`poisoned_labels`、`auto_retry_count`（label → 已自動重錄次數）；job 的 `failure_kind`、`chaseplane_blocked`、`poisoned`、`auto_retry_job_id`、`requested_by`（自動重錄為 `auto-watchdog`，`decide` 為 `--by`）、`rerecord_by`。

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

`summary.json`：`schema` 1、`format` `polaris-cam-batch-summary`、`batch_id`、`generated_at`、`complete`、`counts`（`jobs`、`ok`、`failed`、`pending`、`PASS`、`WARN`、`FAIL`、`unanalysed`、`reproduced`、`notify_pending`）、`notifications`（`total`、`delivered`、`pending`：outbox 裡 `batch_id` 是這批的通知數，含告警；另外分成 `jobs`（工作通知：`take_ready`／`take_failed`）、`batch`（批次完成通知：非告警的 `batch_complete`）、`alerts`（系統告警）三組，各有 `total`、`delivered`、`pending`）、`text`、`rows[]`（`index`、`label`、`job_id`、`attempt`、`path_mode`、`recorded`、`verdict`、`reproduced`、`reason`、`files`、`chaseplane_blocked`、`take_json`、`failed_json`、`report_json`、`result_json`、`failure_kind`、`notify_status`）。`notify_status`：這一列的 label **所有 attempt**（含自動或手動重錄）的工作通知（`job_id` 不是 `null` 的 `take_ready`／`take_failed`；**不含**告警與批次完成通知）全部 `notified: true` 為 `已送達`，有任何一則還是 `false` 為 `通知未送達`，沒有任何一則為 `未產生通知`。`summary.md` 多一欄「通知狀態」，表格上方一行把工作通知與系統告警分開寫，例如「通知未送達（2 則待 MIRAI 上線補送）：工作通知 2 則（已送達 1、待送 1）；批次完成通知 0 則；系統告警 1 則（已送達 0、待送 1）」（都送了是「通知已全部送達（N 則）：…」），每一列的通知狀態只和「工作通知」那一組對得上。這是寫表當下的狀態；`watch` 每一輪會重寫近 7 天內還有未送達通知、而且數字變了的總表，`mark-notified` 也會重寫那一批已有的總表。`chaseplane_blocked` 只在 job 失敗且 `failed-*.json` 的 `chaseplane` 為 `true` 時是 `true`（見上方 ChasePlane 欄位）。`reproduced` 是 `一致`、`不一致`、`不適用`、`未驗證`、`失敗未產檔` 或 `未錄`，依 take `.json` 的 `marks`（沒有時依 result 的 `summary`）判斷，和 Viewer 結果的「取景重現」一行相同。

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

`decision` 為 `pass` 或 `rerecord`。`rerecord` 的決策檔另有 `auto_started`、`auto_start_reason`、`auto_start_message`（0.3.14，見下方 `decide`；同一舊 job 重複判重錄（`idempotent`）時不改寫決策檔，保留第一次的）。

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

### `watch [--config thresholds.ini] [--once] [--no-auto-retry]`

持續監看。每一輪：看門狗（`running\`）→ 告警轉通知（`alerts\`）→ 結果（`done\*.result.json`）→ 更新總表的通知狀態。`--once` 等到本輪沒有 pending 或逾時（預設 30 秒，見 `thresholds.ini` `[watch]`）。Ctrl+C 結束。壞檔只記 log，不退出。`--no-auto-retry` 關掉自動重錄（預設開）。`--json` 的 `counts` 多了 `reaped`（本輪看門狗收尾幾件）與 `alerts`（本輪轉了幾則告警）。

### `process-once [--config thresholds.ini] [--no-auto-retry]`

等同 `watch --once`。

### `smoke [--ini <polaris-cam.ini> | --template <views.json>] [--export-template <out>] [--init-template <out>] [--batch-id <id>] [--seconds <n>] [--orbit-sweep <deg>]`

同 `smoke_batch.py submit`：用記下的取景排 5 段 0.3.12 測試（見 `README.md`）。成功 JSON 為 `submit` 的欄位，加 `source`、`encoding`、`keys`、`warnings`、`summary_md`。

### `summary [--batch-id <id>]`

同 `smoke_batch.py summary`：寫 `reports\<batch_id>.summary.md`／`.json`，JSON 輸出即 `summary.json` 的內容加 `ok`。

### `stop [--clear]`

寫入或清除 `batch\stop.flag`。`--clear` 同時重設熔斷（見上方「解除熔斷」）：JSON 輸出 `{"ok": true, "stopped": false, "stop_flag": "...", "cleared": true, "reset_batches": ["<batch_id>", ...], "start_flag_released": [...]}`。兩種都會先收回 Python 為自動重錄寫、已用不到的 `start.flag`（`start_flag_released` 列出是哪幾批的），使用者之後刪掉 stop.flag 時 Viewer 不會自己重開。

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
  "latest": [ { "job_id": "...", "label": "...", "attempt": 1, "status": "...", "verdict": "WARN", "failure_kind": null, "poisoned": false, "notify_status": "已送達" } ],
  "jobs": [ ],
  "state_json": "...",
  "halted": false,
  "halted_reason": null,
  "consecutive_failures": 0,
  "poisoned_labels": [],
  "notifications": {"total": 3, "delivered": 2, "pending": 1, "jobs": {"total": 2, "delivered": 2, "pending": 0}, "batch": {"total": 0, "delivered": 0, "pending": 0}, "alerts": {"total": 1, "delivered": 0, "pending": 1}},
  "pending_notify_count": 1,
  "stop_flag": false
}
```

`counts` 只統計每個 label 的最新 attempt。`halted` 之後的欄位是 Level 2 第三輪加的（舊的欄位不變）；`pending_notify_count` 是這批在 outbox 還沒送出的通知數（含告警），`notifications` 的分組同上方 `summary.json`。`latest` 的 `notify_status` 與總表相同（該 label 所有 attempt 的工作通知）；`jobs` 的 `notify_status` 只看那一個 job 自己的工作通知。兩者都不含告警。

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
  "decision_json": "...",
  "auto_started": true,
  "auto_start_reason": "started",
  "auto_start_message": "已排入重錄，Viewer 會自動開始錄這一段。"
}
```

**重錄後自動開始（0.3.14）**：新 job 的 `.ini` 寫進 `queue\` 之後，`decide` 在下列條件**全部**成立時以 `.tmp`＋改名原子寫入 `batch\start.flag`（內容 `batch` 換行，`"batch\n"`），讓沒人在電腦前時從 Discord 回「重錄」也會開始錄：`stop.flag` 不存在；`start.flag` 不存在（不覆寫 Watch、Python 或人寫的）；`viewer.heartbeat.json` 在、`pid` 還在執行，`state` 是 `idle` 或 `cooldown`（`cooldown` 的 `updated_at` 在 60 秒內；和 Python 自動重錄的 `viewer_handing_off` 同一個判斷；`dialog` 不算，見下）。佇列裡**可以有其他工作**（Viewer 會一起錄）。這個 `start.flag` 不是 Python 自動重錄的：state 不記 `start_flag_job_id`／`start_flag_mtime_ns`，Python 的收回邏輯（只收回修改時間就是自己寫的那一個）永遠不會刪它。輸出多三欄：

| 欄位 | 說明 |
| --- | --- |
| `auto_started` | `true`＝已寫 `start.flag` |
| `auto_start_reason` | `started`；沒寫時：`stop_flag`（stop.flag 在）、`start_flag_exists`（start.flag 已經在，不再寫）、`viewer_busy`（Viewer 正在跑批次：`recording`、`starting`、`standby`、等待／暫停中——它會自己接著錄到；或已停下：`halted`、`stopping`；或 0.3.14f1 起 `dialog`：Viewer 自己的對話框開著，關掉前不取 `start.flag`，訊息是「已排入重錄，但目前 Polaris Cam 開著確認視窗，沒有自動開始；關掉視窗後可再觸發，或請回電腦按「執行批次佇列」。」，關掉後同一段再判一次「重錄」（`idempotent`）就會寫 `start.flag`；或重複判重錄時這段已不在 `queue\`）、`viewer_not_running`（沒有心跳、`pid` 不在，或 `cooldown` 心跳超過 60 秒沒更新）、`write_failed`（寫檔失敗，例如被鎖住） |
| `auto_start_message` | 給人看的一句繁體中文，可直接回覆在 Discord，例如「已排入重錄，但 Polaris Cam Viewer 沒有在執行，沒有自動開始；開啟 Viewer 後按「開始批次」。」 |

沒寫 `start.flag` 時新 job 一樣留在 `queue\`，下次開始批次時會錄到。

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
3. `batch_run.py watch` 常駐（或週期 `process-once`）；無人值守時 `taxi-cam.exe` 要自己開著常駐（Auto-connect 打開，不要帶 `--background`，否則 MSFS 一關它就結束，MSFS 重開後沒人注入 bridge）
4. MIRAI 輪詢 `mirai_bridge.py list-pending --json`（或直接看 outbox），發 Discord 後 `mark-notified`；MIRAI 沒開時通知留在 outbox，上線後補送
5. 使用者回覆後 `decide --decision 過` 或 `重錄`
6. 需要總覽時 `batch-status --json`
7. 要整批停下：`batch_run.py stop`

不要改 take 的 `.json`／`.csv`／`.mp4`。縮圖用通知裡的 `contact_jpg`。

## 測試

```text
python -m unittest discover -s tools/polaris-cam/analysis/tests -v
```
