# Polaris Cam 運動控制：錄完自動分析

獨立工具，讀一份 take 的 `.json`（同名 `.csv`、`.mp4` 自動找），寫出通過／不通過報告和縮圖總覽。不改錄影程式。

之後 MIRAI 私訊使用者時，讀固定路徑的報告與縮圖即可。

## 安裝

需要 Python 3.11 或以上，以及免費套件：

```text
python -m pip install -r tools/polaris-cam/analysis/requirements.txt
```

套件：`numpy`、`opencv-python-headless`（讀 MP4、光流）、`Pillow`。

## 用法

單檔（路徑可以是 `.json`、`.csv`、`.mp4` 或檔名主幹）：

```text
python tools/polaris-cam/analysis/analyze_take.py "%LOCALAPPDATA%\Polaris Cam\motion\take-20261215-200816.json"
```

報告預設寫在 take 同一個資料夾。測試或只讀來源時用 `--out-dir`：

```text
python tools/polaris-cam/analysis/analyze_take.py take.json --out-dir D:\reports
```

監看模式：看 `%LOCALAPPDATA%\Polaris Cam\motion`，三個檔都在且大小穩定後自動分析。已有且比來源新的報告會跳過。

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
| `take-20261215-200816.contact.jpg` | 均勻抽 12～16 張的縮圖總覽，每格標畫格編號（CSV 的 `frame`，從 0 起），小於 2 MB |

### `report.json` 欄位

- `take`：主幹名
- `verdict`：`PASS` / `WARN` / `FAIL`
- `reasons`：各條原因（含等級）
- `summary`：一行結論，與 `.md` 最後一行相同
- `metrics.position_error_m`：CSV 給定位置與讀回 `rb_*` 的距離，`max` / `mean`
- `metrics.pitch_agree_deg`、`metrics.heading_agree_deg`：俯仰、航向最大差與平均差
- `metrics.latency_pictures`、`metrics.latency_ms`：錄前量到的延遲（張、毫秒）
- `metrics.frame_count`：`json` / `csv` / `mp4` 張數
- `metrics.encoder_failures`：JSON `recorded.encoder_failures`
- `metrics.frame_generation`：JSON 原欄（`on`、`setting` 等）
- `metrics.duplicate_frame_count`：相鄰幾乎相同的畫格數
- `metrics.black_frame_count`、`metrics.white_frame_count`
- `metrics.flow_command_correlation`：光流中位大小與指令步進的 Pearson 相關係數
- `metrics.start_occluded`：起點是否被遮擋
- `metrics.start_occlusion`：前段單色比例、亮度標準差、卡住張數、原因
- `contact`、`report_json`、`report_md`：輸出路徑

## 門檻說明

見 `thresholds.ini` 各鍵註解。預設大意：

- 位置誤差 warn 2 cm、fail 10 cm；角度 warn 0.25°、fail 1°
- 延遲 warn 6 張、fail 12 張
- 編碼失敗、畫格數不一致、全黑／全白、畫格生成為開 → FAIL
- 重複畫格：相鄰平均色差 ≤ 0.005（0–255）才算重複；有重複 WARN，≥ 5 張 FAIL
- 光流與指令相關 warn 低於 0.75、fail 低於 0.50
- 起點遮擋：前 24 張大片單色且畫面平坦，或鏡頭開始移動後連續多張幾乎不動 → 預設 WARN；遮擋超過全片一半 → FAIL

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

## 測試

```text
python -m unittest discover -s tools/polaris-cam/analysis/tests -v
```

單元測試用合成 CSV／畫面。若本機有 `take-20261215-200816`，會**複製到暫存資料夾**再分析，並核對原始檔雜湊沒變；預期抓到起點被遮擋，結論為 WARN 或 FAIL。
