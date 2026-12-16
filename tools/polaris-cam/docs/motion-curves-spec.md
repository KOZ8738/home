# Polaris Cam 運動控制：繞目標軌道（Orbit）與多點自由曲線（Curve）規格書

狀態：**已定案**（2026-12-17）。§7 三題使用者已拍板；已納入第三視角規格審查（Grok，對 `0df8dee`）的 P1、P2 與實用的 P3。本文件只定規格，不含實作。
適用版本：Polaris Cam 0.3.10 之後（`c86e862` 為基準）。
實作分兩次 commit：**Commit 1 = 共用路徑抽象 + Orbit**，**Commit 2 = 多點自由曲線**（§6）。

---

## 0. 現況摘要（實作前的基準，已對照原始碼）

| 位置 | 現況 |
| --- | --- |
| `src/shared/motion_link.hpp` | `PoseValues = 7`，順序 `right, up, forward`（公尺，相對飛機參考點）、`pitch`（上 +）、`yaw`（右 +）、`roll`（從鏡頭後方看順時針 +）（度）、`fov`（弧度）。`Path { lead, steps, tail, ease, from[7], to[7] }`；`pose_at(path, index, out, phase)` 在 lead 保持 `from`、move 線性內插（yaw/roll 走 `wrap180` 最短角差）、tail 保持 `to`，最後把 fov 轉成 float。`ease()`：`ease_linear` 或 `ease_in_out`（quintic smootherstep）。`valid_pose()`：位置各軸 ≤ 200 m、`|pitch| ≤ 89`、`|yaw| ≤ 180`、`|roll| ≤ 180`、`0.05 ≤ fov ≤ 1.55` rad（2.9°–88.8°），全部 finite。`camera_basis()`：forward = `(sin y·cos p, sin p, cos y·cos p)`。`Convention` / `pose_of()` / `camera_data()` 處理 SimConnect 的正負號與 PBH 欄位。 |
| `src/viewer/motion_plan.hpp` | `TakeSettings`（fps 10–60、height 360–2160、seconds、lead/tail、`from/to`、`ease`、slate、settle、confirm…；`marks` + `from_data/to_data`（SimConnect 原始 `CameraData`）+ `*_world`）。`plan_take()` 驗證後產生 `Path`；`MaximumTakePictures = 1800`；`steps ≥ 2`。 |
| `src/viewer/motion_take.cpp` | `Work::repath()`：量到新的 `Convention` 後，用 `pose_of(from_data/to_data, convention)` 重算兩端；`restart()` 取 `pose_at(path, 0)` 當拍板起點；`look_first()` 判斷錄影前畫面停在起點或終點（`near_camera`）；`record()` 對每張 `pose_at(path, n)` 送出、等靜止、擷取；寫 `take-*.mp4/.csv/.json`。`.csv` 欄位：`frame,phase,x_m,y_m,z_m,heading_deg,pitch_deg,bank_deg,fov_rad,right_m,up_m,forward_m,mount_pitch_deg,mount_yaw_deg,mount_roll_deg,step,waited_pictures,sim_frames,still,confirmed,retries,set_us,picture_us,rb_*`。`.json` `format: "polaris-cam-motion"`、`format_version: 2`、`path: {lead, steps, tail, ease, from, to}`、`marks: {...}`（只在 `settings.marks` 時）。 |
| `src/viewer/viewer.cpp` | `[motion]` 預設：`camera=0 seconds=5 move=0,0,3 turn=0,0,0 zoom=1 ease=1 lead=1 tail=1 fps=30 height=1080 slate=3 slate_pitch=2 slate_roll=3 settle=0 ground= confirm=1 usercfg= path=mount start= end= start_world= end_world= confirm_pos=0.01 confirm_deg=0.05 confirm_fov=0.0005 confirm_wait=3000 confirm_tries=8`。系統選單：`IdMotionStart 0x1240`（記下起點）、`IdMotionEnd 0x1250`（記下終點）、`IdMotionTake 0x1230`（錄一段運鏡）、`IdMotionMount 0x1260`（改回從 Cam 鏡頭出發）。記下的點以 7 個數字（原始 position、pbh、fov）寫入 INI；兩端都在時自動 `path=marks`。 |
| `blender/polaris_cam_motion_import.py` | 只認 `format == "polaris-cam-motion"`；讀 `.json` 的 `fps/width/height/view/fov.axis/response/convention/readback/frame_generation/level_frame/ground_m/csv/mp4`；讀 `.csv` 的 `frame, phase, x_m, y_m, z_m, heading_deg, pitch_deg, bank_deg, fov_rad`；`phase` 變化處加時間軸標記。**不讀 `path`。** |
| `test/motion_selftest.cpp` | `verify_path()` 測 `ease`、`pose_at`（含 170→−170 跨 180）、`valid_pose`、`plan_take`。 |

> 註：「`cam-auto-test`（第 1 層分析工具）」不在本 repo 內；本規格保證 `.csv` 欄位與 `phase` 值完全不變，所以它不需修改。

---

## 1. 設計原則與向後相容性

1. **既有路徑零改變。** `path=mount` 與 `path=marks`（直線）的 INI 預設值、`plan_take` 的驗證與錯誤訊息、每張姿態的數值都不變。Commit 1 的回歸測試要求新 `pose_at` 對直線路徑與舊公式**逐位元相等**（`==`，不是近似）。
2. **錄影主迴圈只寫一次。** `record()`、拍板（`measure()`）、讀回確認、取景重現完全不知道路徑種類；它們只透過 `pose_at(path, index, …)`（內部改呼叫統一的 `sample_pose(path, t, …)`）拿姿態。
3. **所有幾何都在 Polaris 的 pose 空間計算**（`right, up, forward, pitch, yaw, roll, fov`）。SimConnect 的 `CameraData`、正負號與 PBH 欄位順序仍只由 `pose_of()` / `camera_data()` 處理；從 MSFS 讀來的點保留原始 `CameraData`，量到新 `Convention` 時整條路徑重建（§3.4）。
4. **規劃時全路徑預先驗證。** 開始錄影前，move 段的**每一張**取樣都要通過 `valid_pose`，加上新模式專用的連續性檢查（§2.5）；任何一張不合格就拒絕開始並指出第幾張、哪一項超界。錄到一半不會才發現越界。
5. **`.csv` 欄位、順序、`phase` 值（`lead/move/tail`）完全不變。** Blender 匯入腳本與 `cam-auto-test` 不需修改。
6. **`.json` 只新增欄位**，`format` 與 `format_version: 2` 不變（讀取端以 `path.kind` 是否存在判斷；不存在即直線）。既有欄位語意不變：`path.from` / `path.to` 一律是 move 段第一張與最後一張的姿態。
7. **所有座標仍相對飛機。** 軌道中心、關鍵點都跟著飛機走（滑行中繞機也成立）；世界固定目標不在範圍內（§2.6 非目標）。

---

## 2. 座標系與數學模型

### 2.1 共用定義

- 位置 `p = (r, u, f)`：飛機的 right / up / forward（公尺）。
- 姿態 `(pitch φ, yaw ψ, roll ρ)`（度）：與 `camera_basis()` 相同，鏡頭 forward 向量 `d(ψ, φ) = (sin ψ cos φ, sin φ, cos ψ cos φ)`。
- 反算「從 p 看向 q」的方向：`v = q − p`，`ψ = atan2(v.r, v.f)`，`φ = atan2(v.u, hypot(v.r, v.f))`（度）。凡是由 look-at 算出 yaw 的模式（orbit 的 `center` / `frame`、curve 的 `curve_look=target`），**每一張** `hypot(v.r, v.f) < MinimumHorizontal = 0.25 m` 都拒絕（gimbal 保護）：即使 pitch 還在 ±89° 內（目標就在旁邊、高度差不大），yaw 也會在目標附近亂跳，`valid_pose` 擋不住。
- 角度一律以「度」表示與儲存；代入 `std::sin` / `std::cos` / `std::atan2` 時先乘或除 `π/180`。
- `roll = 0` 代表鏡頭右軸落在飛機水平面上（`camera_basis` 的 `r0 = (cos ψ, 0, −sin ψ)`），不論 pitch 多少，這就是「水平鎖定」；但它是相對飛機的水平，飛機側傾時不是世界水平。
- **進度**：move 段第 `k` 張（`0 ≤ k < steps`）的時間 `t = k / (steps − 1)`，經 `e = ease(t, path.ease)` 得到進度 `e ∈ [0, 1]`。lead 取 `e = 0`，tail 取 `e = 1`。
- **FOV 內插（新模式）**：在 `z = ln(tan(fov / 2))` 空間內插，等比變焦（人眼感覺等速）；結果再轉 float（同現行）。直線模式維持線性弧度不變（Q3 已定案）。
- **角度連續化（unwrap）**：內部用不 wrap 的累加角度計算，只在輸出時 `wrap180`。相鄰兩張的 yaw / roll 差一律用 `wrap180(a − b)` 衡量。

### 2.2 Orbit（繞目標弧形／旋轉軌道）

#### 2.2.1 參數

| 參數 | 意義 | 來源 |
| --- | --- | --- |
| `T = (Tr, Tu, Tf)` | 軌道中心（目標點），相對飛機 | `target`：三個數字、`mark`（選單記下的目標點）、或 `ahead:<m>`（起點鏡頭光軸正前方 m 公尺處；`m ≤ 0` 或非數字 → 拒絕：「target=ahead: 後面要接大於 0 的公尺數」） |
| 起點姿態 `S` | 軌道第一張，決定半徑、高度、起始方位角、取景 | `orbit_from=start`（記下的起點，預設）或 `mount`（`camera` 那顆 Cam 鏡頭的位置） |
| `sweep` | 掃過角度（度），`0 < |sweep| ≤ 360`；**正 = 從上方往下看順時針**（方位角往飛機右方增加），負 = 逆時針 | `orbit_sweep` |
| `rise` | 全程高度變化（公尺，+ 上升），螺旋升降 | `orbit_rise` |
| `widen` | 全程半徑變化（公尺，+ 遠離目標） | `orbit_widen` |
| `look` | `frame`（保持起點相對目標的取景，**預設，Q1 定案**）／`center`（目標放正中央）／`fixed`（姿態不轉，只平移） | `orbit_look`；Cam 視窗系統選單可直接切換（§4.2） |
| `roll` | `keep`（全程保持起點 roll，預設）或終點 roll 度數（從起點 roll 依進度內插，`0` = 收到水平） | `orbit_roll` |
| FOV | 起點 `S.fov` → `S.fov / zoom`（沿用現有 `zoom` 鍵），log-tan 內插。`zoom` 只在 `build_path` 的 orbit 分支除一次；viewer 為直線合成的 `to.fov` 已除過，orbit 不使用那個值，也不可再除 | `zoom` |

#### 2.2.2 起點推導

`D = S.p − T`
- 起始半徑 `R0 = hypot(D.r, D.f)`。
  - `center` / `frame`：`R0 < MinimumHorizontal` → 拒絕，訊息帶實際數字：「起點離目標的水平距離只有 0.12 m（至少 0.25 m）：鏡頭在目標正上方、正下方，或幾乎和目標重合。把起點往外移，或改用 orbit_look=fixed。」
  - `fixed`：不需 look-at，只要 `R0 ≥ 0.001 m`（方位角有定義）；更小 → 拒絕：「起點和目標的水平位置重合，算不出從哪個方向開始繞。」
- 起始高度差 `H0 = D.u`。
- 起始方位角 `θ0 = atan2(D.r, D.f) · 180/π`（度）。`θ = 0` 表示鏡頭在目標正前方（+forward），`θ = 90` 在右方。

#### 2.2.3 每張姿態（進度 e）

```
θ(e) = θ0 + sweep · e          （不 wrap，可到 θ0 ± 360）
R(e) = R0 + widen · e
H(e) = H0 + rise · e
p(e) = T + ( R(e)·sin θ(e),  H(e),  R(e)·cos θ(e) )   （θ 以度儲存；代入 sin/cos 前乘 π/180）
```

方位角對 **ease 之後的進度 `e`** 線性（`ease=0` 時對牆鐘也是等角速度；`ease=1` 時起訖平順加減速），符合攝影上「定速繞圈」的期待；半徑或高度變化時線速度會跟著變，這是預期的。

看向目標的方向（從 `p(e)` 看 `T`）：
```
ψt(e) = θ(e) + 180                      （unwrap 值）
φt(e) = atan2(−H(e), R(e)) · 180/π
```

姿態依 `look`：
- `frame`：起點算出偏移 `Δψ = wrap180(S.yaw − ψt(0))`、`Δφ = S.pitch − φt(0)`；每張 `yaw = wrap180(ψt(e) + Δψ)`、`pitch = φt(e) + Δφ`。目標在畫面上的位置大致保持使用者取景時的構圖。**e = 0 時精確等於起點姿態**，所以起點取景重現比對照常可用。
- `center`：`Δψ = Δφ = 0`。目標正中央。第一張通常不等於起點姿態 → 起點取景重現標記為「不可比對」（§3.5）。
- `fixed`：`yaw = S.yaw`、`pitch = S.pitch`，鏡頭只沿圓弧平移。

`roll`：`keep` → `S.roll`；數值 `ρ1` → `S.roll + wrap180(ρ1 − S.roll) · e`。
`fov`：`exp` 內插於 `ln tan(fov/2)`，從 `S.fov` 到 `S.fov / zoom`。

#### 2.2.4 奇異點與邊界

| 狀況 | 規則 |
| --- | --- |
| 鏡頭接近目標正上／正下方或擦過目標（`center`/`frame`） | 任何一張水平距離 `R(e) < MinimumHorizontal` → 拒絕（不只檢查起點；`widen` 為負時中途或終點也可能過近）；`fixed` 只要求每張 `R(e) ≥ 0.001 m`；`|pitch| > 89`（`MaximumPitch`）→ 由 `valid_pose` 拒絕並報告第幾張、算出的 pitch 值。不做靜默夾值（clamp），因為夾值會讓取景偏離使用者的預期。 |
| `R(e)` 變成 ≤ 0（`widen` 太負） | 拒絕（「半徑縮到 0 以下」）。 |
| yaw 跨 ±180 | 內部 unwrap，輸出 `wrap180`；驗證相鄰兩張 `|wrap180(Δyaw)| ≤ MaximumTurnPerPicture`。sweep 360° 的軌跡 yaw 會跨 ±180 一或兩次，都必須通過。 |
| ±200 m 邊界 | 每張都跑 `valid_pose`；例：`T = (100,0,0)`、`R0 = 150` → 某些方位角 `|r| > 200` → 拒絕並指出第幾張。也檢查 `T` 本身在 ±200 m 內。 |
| sweep | `sweep == 0`、`|sweep| > 360`、非數字 → 拒絕；`±360` 允許（回到起點位置）。 |
| 拍板 | 拍板在 `sample_pose(0)` 上做，與現行相同；`slate()` 已會在越界時改往反方向轉，不需特別處理。 |

### 2.3 多點自由曲線（Curve）

#### 2.3.1 兩種曲線的定位

| | Centripetal Catmull-Rom（α = 0.5，**預設**） | Cubic Bézier（`curve=bezier`，Q2 定案：Commit 2 一起做） |
| --- | --- | --- |
| 使用者給什麼 | 依序記下 3–16 個關鍵點，鏡頭**平滑通過每一點** | `3k + 1` 個點（4、7、10、13、16）：錨點、控制桿、控制桿、錨點…… |
| 適合 | 「在 MSFS 裡走幾個漂亮的取景，串成一條」，最少操作 | 需要精確控制出入方向與彎度（例如貼近機身掠過） |
| 特性 | centripetal 參數化保證段內不產生尖角（cusp）與自交，點距不均時也穩定（uniform CR 會在點距懸殊處打結，chordal 又過度圓滑） | 只通過錨點；控制桿點只取**位置**：只檢查位置在 ±200 m 內且 finite，**不**對其 pitch / yaw / roll / FOV 做 `valid_pose`（避免因為一個用不到的姿態而擋下控制桿）；錨點之間的切線連續由使用者自行對齊 |
| 實作 | 轉成分段三次 Bézier 後與 Bézier 模式共用同一個求值器、弧長表與姿態內插 | 直接使用 |

兩種都支援的理由：程式成本幾乎只有「把點轉成 Bézier 控制點」這一步不同，其餘共用；而 UX 上 Catmull-Rom 是預設、Bézier 只多一個 INI 值（`curve=bezier`），不加選單。**Q2 定案：Commit 2 同時實作 `curve=bezier`，預設仍為 Catmull-Rom。**

#### 2.3.2 Catmull-Rom → Bézier 轉換

關鍵點位置 `P_0 … P_{n−1}`（`3 ≤ n ≤ 16`）。端點補虛擬點（鏡射）：`P_{−1} = 2P_0 − P_1`，`P_n = 2P_{n−1} − P_{n−2}`。

第 i 段（`P_i → P_{i+1}`），令 `a = P_{i−1}, b = P_i, c = P_{i+1}, d = P_{i+2}`，`d1 = |b − a|^α, d2 = |c − b|^α, d3 = |d − c|^α`（α = 0.5）：

```
B0 = b
B1 = ( d1²·c − d2²·a + (2d1² + 3d1·d2 + d2²)·b ) / ( 3·d1·(d1 + d2) )
B2 = ( d3²·b − d2²·d + (2d3² + 3d3·d2 + d2²)·c ) / ( 3·d3·(d3 + d2) )
B3 = c
```

（`d1² = |b − a|^{2α}`，以此類推。）此公式由單元測試對照 Barry–Goldman 金字塔求值法驗證（§6.2 C2-1），實作時以測試為準。

相鄰兩關鍵點距離 `< MinimumKeyGap = 0.01 m` → 拒絕（`d2 = 0` 會除以零；也代表使用者重複記了同一點）。純轉向的取景請用「位置略移 ≥ 1 cm」或改用直線模式（見 §2.3.4 對純轉向段的時間分配）。

> 例外：若希望支援「原地只轉頭」的關鍵點，可在實作時將距離 < 1 cm 的相鄰點合併為一個位置、保留各自姿態；本規格**不**要求，先拒絕即可。

#### 2.3.3 弧長參數化

- 每段以 `N = 256` 等分 `u` 取樣，累加弦長得到表 `s_i(u_j)`，段長 `L_i`，總長 `L`。（16 點 → 15 段 × 257 筆，約 31 KB，建表 < 1 ms。）
- 反查：給段內弧長 `s`，二分搜尋 `j`，在 `[u_j, u_{j+1}]` 內依弦長線性內插得 `u`。誤差 O(1/N²)，對 ≤ 200 m 的段遠小於 1 mm，且等速誤差測試門檻 1%（§6.2）。

#### 2.3.4 時間分配與 ease

純以弧長分配時間，遇到「位置幾乎不動、只轉很多角度」的段會一閃而過。故每段的**時間權重**：

```
A_i = max( |Δyaw_i|, |Δpitch_i|, |Δroll_i|, |Δfov_i (度)| )   （相鄰關鍵點之間，unwrap 後）
w_i = max( L_i,  KAngle · A_i )          KAngle = 0.05 m/°（轉 20° ≈ 走 1 m）
W_i = w_0 + … + w_{i−1}（累計，W_0 = 0），W = 總和
```

（Bézier 模式的 `A_i` 取錨點之間。）

進度 `e = ease(t)` → 目標權重 `w = e · W` → 找段 `i` 使 `W_i ≤ w ≤ W_{i+1}` → 段內比例 `q = (w − W_i) / w_i` → 段內弧長 `q · L_i` → 反查 `u` → 位置 `B_i(u)`。

結果：
- `ease=0`（linear）：平移主導的段落整條**等速**，不因關鍵點疏密忽快忽慢；
- `ease=1`（in-out）：依 smootherstep 對「距離」加減速，起訖速度與加速度皆為 0；
- 轉向主導的段會放慢到足以看清轉向，這是刻意的。

#### 2.3.5 姿態與 FOV 內插

`curve_look`：
- `keys`（預設；`curve_look` 與 `orbit_look` 一樣可在 Cam 視窗系統選單直接切換，§4.2）：yaw、pitch、roll、`ln tan(fov/2)` 四個通道，各自以**單調三次 Hermite（Fritsch–Carlson）**在節點 `W_i` 上內插通過每個關鍵點的值。單調性保證**不超調**：pitch 永遠不會超出相鄰兩關鍵點之間的範圍，所以關鍵點都在 ±89° 內時曲線上也一定在內；FOV 同理。yaw / roll 先 unwrap：`Y_0 = yaw_0`，`Y_i = Y_{i−1} + wrap180(yaw_i − yaw_{i−1})`，即相鄰兩關鍵點之間走最短角差（與直線模式同規則；要轉超過 180° 請多記一個中間點）。
- `target`：yaw/pitch 每張由「位置看向 `target`」算出（目標正中央）；roll 與 FOV 仍照 `keys` 內插。每一張水平距離 `< MinimumHorizontal` → 拒絕（曲線擦過目標旁邊時 pitch 可能仍在 ±89° 內，但 yaw 會亂跳）。第一張通常不等於第一個關鍵點 → 起點／終點取景重現標記為不可比對。
- `tangent`：yaw/pitch 沿行進方向，用該段 Bézier 的**解析導數** `B'(u) = 3[(1−u)²(B1−B0) + 2u(1−u)(B2−B1) + u²(B3−B2)]`（不用弧長 `±1 cm` 差分：段長 ≤ 2 cm 時差分會踏出該段）。`|B'(u)| < 1e-6 m`（導數近 0，方向無定義，例如控制桿與錨點重合的 Bézier 端點）→ 拒絕並指出第幾張。roll 與 FOV 照 `keys` 內插。垂直爬升段會使 pitch 超過 89° → 規劃時拒絕。

選擇獨立 PBH 通道而非四元數 slerp/squad：與現行直線模式一致、Blender 匯入讀的就是 PBH、單調 Hermite 能保證角度不超界；Polaris 的 pitch 限制在 ±89°，不會碰到萬向鎖。

#### 2.3.6 數量與驗證

- `3 ≤ n ≤ 16`；Bézier 另需 `n = 3k + 1`。
- 每個關鍵點（Catmull-Rom 全部點、Bézier 錨點）本身 `valid_pose`；Bézier 控制桿只驗位置；相鄰點距 ≥ 1 cm。
- move 段每張取樣 `valid_pose`（曲線可能鼓出 ±200 m，即使關鍵點都在範圍內）＋ §2.5 連續性檢查。
- 退化性質（測試用）：3 個共線等距、姿態線性變化、**三點 FOV 相同**的關鍵點，曲線的位置與 PBH 等同直線模式（≤ 1e-6），確保與直線一致。FOV 不比（直線是線性弧度、曲線是 log-tan，FOV 不同時必然有差）。

### 2.4 FOV 與 float

所有模式最後仍做 `out[pose_fov] = double(float(out[pose_fov]))`（現行行為），由 `pose_at` 統一處理。

### 2.5 新模式專用的連續性檢查

只套用於 `orbit` / `curve`（直線模式不加，避免改變現有可接受範圍）：
- 相鄰兩張 `|wrap180(Δyaw)|`、`|Δpitch|`、`|wrap180(Δroll)|` 皆 ≤ `MaximumTurnPerPicture = 45°`。目的是攔截 unwrap 錯誤與過短的設定。門檻是**相鄰兩張的實際差**，不是平均：in-out ease 峰值速度是平均的 1.875 倍，例如 sweep 360°、steps 10：平均每張 `360/(10−1) = 40°`，`ease=0` 通過；`ease=1` 峰值約 75°，拒絕。錯誤訊息要提示「加長 seconds」。
- 由 look-at 算 yaw 的模式：每張水平距離 `≥ MinimumHorizontal`（§2.1）。
- 所有值 finite。

### 2.6 非目標（本規格不做）

世界固定的目標點（飛機移動時目標不動）、傾斜的軌道平面（只繞飛機 up 軸）、每段自訂秒數、即時預覽／GUI 曲線編輯器、四元數姿態內插、Blender 端反向匯出路徑。

---

## 3. 統一資料結構與程式架構

### 3.1 檔案配置

- **新增** `src/shared/motion_path.hpp`：純數學、不含 `windows.h`（`Vec3`、orbit 求值、CR→Bézier、弧長表、Fritsch–Carlson、look-at）。可在 Linux 的 selftest 編譯（`build-linux.sh`）。
- `src/shared/motion_link.hpp`：保留 `Path`、`pose_at`、`path_pictures` 的名稱與簽章；`Path` 擴充、`pose_at` 改呼叫 `sample_pose`。`motion_link.hpp` include `motion_path.hpp`。Bridge 也 include `motion_link.hpp`，但 `Path` 不在共享記憶體 `Block` 內，**`Block`/`Request`/`Status` 佈局、`MotionVersion = 3` 完全不變**，不需重新安裝 bridge。
- `src/viewer/motion_plan.hpp`：`TakeSettings` 擴充、新增 `build_path()`；`plan_take()` 的既有檢查不動，最後一步改呼叫 `build_path()`。

### 3.2 型別（示意，名稱供實作參考）

```cpp
// motion_link.hpp
enum PathKind : std::uint32_t { path_line = 0, path_orbit = 1, path_curve = 2 };
enum OrbitLook : std::uint32_t { orbit_frame = 0, orbit_center = 1, orbit_fixed = 2 };
enum CurveKind : std::uint32_t { curve_catmull_rom = 0, curve_bezier = 1 };
enum CurveLook : std::uint32_t { curve_keys = 0, curve_target = 1, curve_tangent = 2 };
inline constexpr unsigned MinimumKeys = 3, MaximumKeys = 16;

struct OrbitPath {              // 由 build_path 從設定與起點推導好的值
  double target[3]{};
  double radius0 = 0, widen = 0, height0 = 0, rise = 0;
  double azimuth0 = 0, sweep = 0;        // 度，不 wrap
  std::uint32_t look = orbit_frame;
  double aim_yaw = 0, aim_pitch = 0;     // frame 的 Δψ, Δφ；fixed 時為 S.yaw/S.pitch
  double roll0 = 0, roll1 = 0;           // keep 時兩者相等
  double fov0 = 0, fov1 = 0;
};
struct CurvePath {
  std::uint32_t kind = curve_catmull_rom, look = curve_keys;
  std::vector<std::array<double, 12>> segments;  // 每段 B0..B3 的 (r,u,f)
  std::vector<std::vector<double>> arc;           // 每段 N+1 筆累計弦長
  std::vector<double> weight;                     // W_0..W_m（累計時間權重）
  std::vector<double> length;                     // L_i
  // 姿態通道：節點值與 Fritsch–Carlson 斜率（yaw/roll 已 unwrap、fov 為 ln tan(fov/2)）
  std::vector<double> yaw, pitch, roll, zfov, dyaw, dpitch, droll, dzfov;
  double target[3]{};                             // look == curve_target
};

struct Path {
  std::uint32_t lead = 0, steps = 0, tail = 0;
  std::uint32_t ease = ease_in_out;
  double from[PoseValues]{}, to[PoseValues]{};  // line: 兩端；orbit/curve: sample(0)、sample(1)
  std::uint32_t kind = path_line;
  OrbitPath orbit;
  CurvePath curve;
};

// 統一取樣：progress ∈ [0,1] 為 ease 之前的時間；內部套 ease。
void sample_pose(const Path& p, double progress, double* out) noexcept;
// 不變的外部介面：lead → sample_pose(0)，move → sample_pose(k/(steps−1))，tail → sample_pose(1)。
void pose_at(const Path& p, std::uint32_t index, double* out, std::uint32_t& phase) noexcept;
```

`kind == path_line` 時 `sample_pose` 的程式碼**照抄**現行 `pose_at` 的 move 分支公式，lead/tail 仍 `memcpy(from/to)`，以確保逐位元相等。`Path` 只存在 viewer 端（`MotionTake::path_`、`Work::path`），用 `std::vector` 沒問題。

### 3.3 `TakeSettings` 擴充

```cpp
struct TakeSettings {
  // ……既有欄位全部保留，語意不變（marks 仍只代表「直線，兩端是記下的點」；orbit / curve 一律 marks = false，
  //     不可為了沿用舊分支把它設成 true，否則空的 to_data 會被當成終點）……
  std::uint32_t kind = path_line;
  // 目標點（orbit 與 curve_look=target 共用）
  enum TargetFrom : std::uint32_t { target_numbers, target_mark, target_ahead } target_from = target_numbers;
  double target[3]{};             // target_numbers：Polaris pose 空間（不隨 Convention 改）
  double target_ahead = 0;        // target_ahead：公尺
  CameraData target_data{};       // target_mark：原始讀值；只用 position
  bool target_world_ok = false; double target_world[3]{};
  // orbit
  bool orbit_from_mark = true;    // true：起點 = from_data（記下的起點，from_world 同理）；false：mount（= from[]，未除 zoom）
  double orbit_sweep = 90, orbit_rise = 0, orbit_widen = 0, zoom = 1;  // zoom 只由 orbit 分支使用一次
  std::uint32_t orbit_look = orbit_frame;
  bool orbit_roll_keep = true; double orbit_roll = 0;
  // curve
  std::uint32_t curve_kind = curve_catmull_rom, curve_look = curve_keys;
  std::vector<CameraData> keys_data;  // 原始讀值，依記下順序
  std::vector<std::array<double, 3>> keys_world; std::vector<bool> keys_world_ok;
};
// 是否有可比對的「記下的」起點／終點（取代 motion_take.cpp 裡直接看 settings.marks 的地方）
const CameraData* start_mark(const TakeSettings&, const Path&);  // line+marks: from_data；orbit+frame/fixed+from_mark: from_data；curve+keys: keys_data.front()；否則 nullptr
const CameraData* end_mark(const TakeSettings&, const Path&);    // line+marks: to_data；curve+keys: keys_data.back()；orbit: nullptr
```

### 3.4 `build_path()`：規劃與重建共用

```cpp
// 依設定與目前已知的 Convention 建好整條路徑並驗證每一張。
bool build_path(const TakeSettings& s, const Convention& c, Path& path, std::wstring& why);
```

- `plan_take()`：fps、height、秒數、slate、settle、confirm、張數上限的檢查與錯誤字串**全部不變** → 算 lead/steps/tail → 呼叫 `build_path(s, Convention{}, path, why)`。
  - **P1-1**：現行 `plan_take` 對 `from` / `to` 做的 `valid_pose`（「起點或終點超出範圍……」）**只在 `kind == path_line` 時做**。viewer 一律把 `move` / `turn` / `zoom` 加進合成的直線終點 `to`；`orbit` / `curve` 用不到這組 `to`，使用者先前留下很大的 `turn`（俯仰加完超過 ±89°）或 `move`（推出 ±200 m）不可擋下合法的繞圈。orbit 的起點（mount 時是 `from`、marks 時是 `from_data` 換算）與每一張取樣由 `build_path` 驗證。
- **P2-2**：`path=` 只接受 `mount` / `marks` / `orbit`（Commit 2 再加 `curve`），大小寫與前後空白不計。其他值（含打錯字、Commit 1 時的 `curve`）一律以現有訊息「polaris-cam.ini 的 [motion] 有一項讀不懂：」拒絕，並指出 `path`，**不可靜默退回 `mount`**。解析放在 `motion_plan.hpp` 的 `parse_path_kind()`，單元測試可直接測。
- `Work::repath()`：改成 `build_path(settings, convention, path, why)`，失敗即 `throw Stop{why}`。`kind == path_line && !marks` 時與現行一樣什麼都不做（mount 的 from/to 是 Polaris 數值，不隨 Convention 變）；`line + marks` 時結果與現行 `pose_of(from_data/to_data)` 完全一樣。
- 量到新的 `sign_x/sign_pitch/sign_yaw` 或 `yaw_field` 時，**所有原始讀值**（起點、目標點、每個關鍵點）都以新 Convention 重新 `pose_of`，整條 orbit / curve 重算（半徑、方位角、弧長表全部重建），再重跑全路徑驗證。數字型 `target` 不重算。`target=ahead:<m>` 依**新**起點姿態的光軸重算（`sign_yaw` / `sign_pitch` 翻轉時目標跟著移到新的光軸上）。
- 驗證步驟（所有 kind）：`for k in 0..steps−1: sample → valid_pose`；orbit/curve 另做 §2.5。錯誤訊息格式：`L"第 %u 張（move 的 %.0f%%）超出範圍：俯仰 %.1f°（上限 ±89°）。"`，另附模式專屬的建議（例：「目標太接近鏡頭正下方，把起點往外移或改 orbit_look=fixed」）。

### 3.5 與拍板校正、取景重現的互動

| 階段 | line（現行） | orbit | curve |
| --- | --- | --- | --- |
| 拍板起點 `restart()` | `pose_at(path,0)` | 同（= `sample_pose(0)`） | 同 |
| 起點取景重現 | `marks` 時比 | `orbit_from=start` 且 `look ∈ {frame, fixed}` 時比（第一張 = 起點，數學上精確）；`center` 或 `mount` 時 `tried=false` | `curve_look=keys` 時比 key 1；其他 look `tried=false` |
| 終點取景重現 | `marks` 時比 | 不比（終點是算出來的） | `curve_look=keys` 時比最後一個 key |
| `look_first()` 的 `view_before` | `near_camera` 對 `from_data/to_data` | 對 `start_mark()`；無終點 | 對 key 1 / key n |
| `*_world_off_m` | from/to 的 world | 起點的 world；終點 `null` | key 1 / key n 的 world |

`motion_take.cpp` 內原本 `if (settings.marks)` 的取景重現與 world 比對改用 `start_mark()` / `end_mark()`；回傳 `nullptr` 時該項不做。line 模式行為不變。

**報告句子（P2-8）**：`motion_take.cpp` 結束訊息的「取景重現」段落依實際比對的端點組句，不可出現「終點差（沒有）」之類的空項：
- line + marks：維持現有句子。
- orbit（只有起點可比）：「取景重現：起點 ✓／✗（差 …）。繞圈的終點是算出來的，不比對。」`orbit_look=center` 或 `orbit_from=mount`：「取景重現：這段繞圈的第一張不是記下的取景（盯住方式 center／從 Cam 鏡頭出發），不比對。」sweep ±360°、`frame`/`fixed`、rise = widen = 0、zoom = 1、roll keep 時，再加一句「終點與起點是同一個取景，未另比。」
- curve（`curve_look=keys`，兩端可比）：「取景重現：第 1 個關鍵點 ✓／✗、第 N 個關鍵點 ✓／✗」。其他 look：不比對並說明原因。
- 「錄影前 MSFS 的畫面還停在終點」那句警告只在有 `end_mark()` 時才可能出現。

### 3.6 `record()` 與檔案輸出

`record()` 不改（仍是 `pose_at(path, n, row.pose, row.phase)`）。`write_files()` 的 `.csv` 不改；`.json` 依 §4.3 新增欄位。

---

## 4. 使用者設定介面

### 4.1 `[motion]` INI（新增鍵與預設值）

鍵名延續現有短小風格，全部是 `[motion]` 內的平坦鍵（目前沒有批次佇列；之後若做批次，每一筆可直接複製這些鍵，不需巢狀結構）。

| 鍵 | 預設 | Commit | 說明 |
| --- | --- | --- | --- |
| `path` | `mount` | — | 新增可用值 `orbit`（C1）、`curve`（C2）；`mount` / `marks` 不變 |
| `target` | `0,0,0` | 1 | 軌道中心：`r,u,f`（公尺，相對飛機參考點）、`mark`（選單記下的目標點）、`ahead:<m>`（起點鏡頭正前方 m 公尺，例 `ahead:25`） |
| `target_mark` | （空） | 1 | 選單「記下目標點」寫入；格式同 `start`（7 個原始數字，只用位置） |
| `target_mark_world` | （空） | 1 | 同 `start_world` |
| `orbit_from` | `start` | 1 | `start`：從記下的起點出發；`mount`：從 `camera` 那顆 Cam 鏡頭出發 |
| `orbit_sweep` | `90` | 1 | 掃過角度，度，`+` 從上方看順時針，`0 < |值| ≤ 360` |
| `orbit_rise` | `0` | 1 | 全程上升公尺（負 = 下降） |
| `orbit_widen` | `0` | 1 | 全程半徑變化公尺（負 = 靠近） |
| `orbit_look` | `frame` | 1 | `frame` / `center` / `fixed`；系統選單「繞圈的盯住方式」子選單可直接切換並寫回（§4.2） |
| `orbit_roll` | `keep` | 1 | `keep` 或終點 roll 度數（`0` = 收水平） |
| `curve` | `catmull` | 2 | `catmull`（centripetal Catmull-Rom）或 `bezier` |
| `curve_look` | `keys` | 2 | `keys` / `target` / `tangent`；系統選單「曲線的鏡頭方向」子選單可直接切換並寫回（§4.2） |
| `key1` … `key16` | 不寫入預設 | 2 | 選單「加一個曲線關鍵點」依序寫入，格式同 `start`；讀取時從 `key1` 連續讀到第一個缺的 |
| `key1_world` … | 不寫入預設 | 2 | 同 `start_world` |

沿用的既有鍵：`seconds`、`ease`、`lead`、`tail`、`fps`、`height`、`zoom`（orbit 的終點 FOV = 起點 / zoom；curve 不用）、slate / settle / confirm 全部。

`MotionDefaults[]` 加入 C1 / C2 各自的鍵（`key*` 除外），舊 INI 會在第一次讀取時補上預設值（現行機制）。數值解析沿用 `motion_numbers()`；文字值（`frame`、`keep`、`ahead:25`、`mark`）新增小型解析函式，讀不懂時沿用現有訊息「polaris-cam.ini 的 [motion] 有一項讀不懂」並指出鍵名。

### 4.2 Viewer 系統選單

維持「在 MSFS 裡擺好鏡頭 → 從 Cam 視窗系統選單記下」的既有模式，重用 `motion_mark_command()` / `motion_mark_tick()` / `motion_mark_report()` 的讀取流程（`MotionMark::which` 從 1/2 擴充為 3 = 目標點、4 = 關鍵點）。

| 選單項目（新增於現有運動控制項目之後） | ID | Commit |
| --- | --- | --- |
| 運動控制：記下目標點（繞圈中心＝MSFS 現在鏡頭的位置） | `IdMotionTarget = 0x1270` | 1 |
| 子選單「運動控制：繞圈的盯住方式」▸ 保持起點構圖（frame） | `IdMotionOrbitFrame = 0x1280` | 1 |
| 　▸ 目標放正中央（center） | `IdMotionOrbitCenter = 0x1290` | 1 |
| 　▸ 姿態不轉，只平移（fixed） | `IdMotionOrbitFixed = 0x12A0` | 1 |
| 運動控制：加一個曲線關鍵點（MSFS 現在的畫面） | `IdMotionKey = 0x12B0` | 2 |
| 運動控制：清除曲線關鍵點 | `IdMotionKeysClear = 0x12C0` | 2 |
| 子選單「運動控制：曲線的鏡頭方向」▸ 照關鍵點（keys） | `IdMotionCurveKeys = 0x12D0` | 2 |
| 　▸ 盯住目標點（target） | `IdMotionCurveTarget = 0x12E0` | 2 |
| 　▸ 沿行進方向（tangent） | `IdMotionCurveTangent = 0x12F0` | 2 |

（ID 低 4 位為 0、< 0xF000，符合系統選單規則，與既有 0x1230–0x1260 不衝突；子選單裡的項目同樣以 `WM_SYSCOMMAND` 送出。）

**盯住方式／鏡頭方向子選單（Q1、Q2 定案）**：
- 以 `CreatePopupMenu` + `AppendMenuW(system_menu, MF_POPUP, …)` 掛在系統選單上，三個項目用 `CheckMenuRadioItem` 呈現單選圓點。
- 勾選狀態每次打開選單時重讀 INI：處理 `WM_INITMENUPOPUP`（`wparam` 等於該子選單時）讀 `[motion] orbit_look`（`curve_look`），讀不懂時不勾任何一項。使用者手改 INI 也會反映。
- 選取即 `WritePrivateProfileStringW(L"motion", L"orbit_look", L"frame"/…)` 並寫一行 log；不改 `path`、不彈訊息框（切換是輕量操作）。錄影中也可切換，只影響下一段。

`path` 自動切換規則（改動現行「兩端都在就設 marks」，使新模式不被覆蓋；對只用直線的使用者，行為不變）：

| 動作 | 寫入 | `path` 變化 |
| --- | --- | --- |
| 記下起點 | `start` | 目前 `mount`/`marks` 且 `end` 存在 → `marks`（同現行）；目前 `orbit`/`curve` → 不變 |
| 記下終點 | `end` | `start` 存在 → `marks`（明確表示要直線） |
| 記下目標點 | `target_mark`、`target=mark` | → `orbit` |
| 加一個曲線關鍵點 | 下一個 `keyN`（已 16 個則拒絕） | `N ≥ 3` → `curve` |
| 清除曲線關鍵點 | 刪 `key1..16`、`key*_world` | 目前 `curve` → `start`、`end` 都在則 `marks`，否則 `mount` |
| 改回從 Cam 鏡頭出發 | — | → `mount`（同現行） |

成功訊息（`confirm=0` 時不顯示，同現行）範例：
- 目標點（P2-3：不可把 MSFS 原始 `position` 稱作 r, u, f；MSFS 的 +x 是飛機左方）：「已記下目標點（MSFS 現在鏡頭的位置）。\n\nMSFS 回報的位置（相對飛機，MSFS 的原始數字）：x, y, z m\n\n路徑改成繞圈：從記下的起點出發、掃 90°。盯住方式在系統選單「繞圈的盯住方式」切換；角度、升降、半徑改 [motion] orbit_sweep／orbit_rise／orbit_widen。」若還沒有起點且 `orbit_from=start`，加一句「還沒有起點：把鏡頭移到起點，選『記下起點』」。
- 關鍵點：「已記下第 N 個關鍵點。」`N < 3`：「再記 3−N 個就能錄曲線」；`N ≥ 3`：「選『運動控制測試』就會沿曲線通過這 N 點」；Bézier 模式且 `N ≠ 3k+1`：提示下一個可用的點數。

`motion_checklist()` 的「路徑：」一行依 kind 顯示：
- orbit：「繞目標點 T（r,u,f）從起點掃 90°（順時針），半徑 R0 m，盯住方式 frame」
- curve：「沿 N 個關鍵點的平滑曲線，全長 L m」

`motion_command()`：解析新鍵（`path` 不認識即拒絕，§3.4 P2-2）→ 填 `TakeSettings` → 呼叫 `motion_take.start()`；`orbit` 需要 `orbit_from=start` 時的 `start`、`target=mark` 時的 `target_mark`、`curve` 需要 ≥ 3 個 key，缺什麼就用一句話告訴使用者要記什麼（比照現有 path=marks 缺點的訊息）。

### 4.3 `take-*.json` 新增欄位

`format`、`format_version: 2`、既有欄位全部不變。

**寫法（P2-6）**：`motion_take.cpp` 的 `format()` 緩衝只有 1536 bytes，超過會被 `vsnprintf` 靜默截斷。`path.orbit` 單獨一次 `format` 即可（固定約 500 字）；`path.curve` 與 `marks.keys` 必須用 `json +=` 分段追加，每個關鍵點各用一次 `pose_json` / `camera_json`，`key_frames`、`segments_m`、`weights` 逐項 `json += format("%u, ", …)`，不可把整段塞進同一個 `format()`。

新增：

```jsonc
"path": {
  "lead": 30, "steps": 150, "tail": 30, "ease": "in-out",
  "from": [...7], "to": [...7],            // 不變：move 第一張與最後一張
  "kind": "line" | "orbit" | "curve",      // 新增；直線也寫 "line"
  "orbit": {                               // kind == orbit 才有
    "target": [r, u, f], "target_from": "numbers" | "mark" | "ahead", "ahead_m": 25 | null,
    "from": "start" | "mount",
    "radius_m": [R0, R1], "height_m": [H0, H1], "azimuth_deg": [θ0, θ0+sweep], "sweep_deg": 90,
    "look": "frame" | "center" | "fixed", "aim_offset_deg": [Δψ, Δφ],
    "roll": "keep" | 0.0, "fov_rad": [f0, f1], "fov_blend": "log-tan"
  },
  "curve": {                               // kind == curve 才有
    "kind": "catmull-rom" | "bezier", "alpha": 0.5 | null, "look": "keys" | "target" | "tangent",
    "keys": [[...7], ...],                 // Polaris pose（以最後的 Convention 換算）
    "key_frames": [30, 71, ...],           // 每個關鍵點（Bézier：錨點）最接近的 .mp4 畫格（含 lead）
    "length_m": 42.7, "segments_m": [...], "weights": [...],
    "speed_spread": 0.004,                 // linear 等效下各張間距相對平均值的最大偏差（品質指標）
    "target": [r, u, f] | null, "fov_blend": "log-tan"
  }
},
"marks": {                                  // 有任何記下的點時才寫（不只 line+marks）
  "from": {...camera} | null, "to": {...camera} | null,           // line/curve 兩端；orbit 只有 from
  "target": {...camera} | null, "keys": [{...camera}, ...] | null, // 新增
  "start_comparable": true, "end_comparable": false,              // 新增：§3.5
  "view_before": ..., "view_read": ..., "start_picture": ..., "end_picture": ...,
  "start_world_off_m": ..., "end_world_off_m": ...
}
```

`marks` 物件在 line 模式寫出的內容與現行一致，只多 `target/keys/start_comparable/end_comparable` 四個鍵。

`.csv`：**不改**。Blender 腳本不需修改；選配（不在兩次 commit 必要範圍）：讀 `path.curve.key_frames` 在時間軸加 `key1…keyN` 標記。

---

## 5. 常數一覽（新增）

| 名稱 | 值 | 用途 |
| --- | --- | --- |
| `MinimumHorizontal` | 0.25 m | look-at 的水平距離下限（gimbal 保護），每張檢查；orbit `center`/`frame` 的半徑下限 |
| `MinimumAzimuthRadius` | 0.001 m | orbit `fixed` 的半徑下限（方位角要有定義） |
| `MaximumSweep` | 360° | orbit |
| `MaximumTurnPerPicture` | 45° | orbit/curve 相鄰兩張的角度上限 |
| `MinimumKeys` / `MaximumKeys` | 3 / 16 | curve |
| `MinimumKeyGap` | 0.01 m | 相鄰關鍵點距離下限 |
| `CentripetalAlpha` | 0.5 | Catmull-Rom |
| `ArcSamples` | 256 / 段 | 弧長表 |
| `KAngle` | 0.05 m/° | 轉向段的時間權重 |

既有常數（±200 m、±89°、FOV 0.05–1.55 rad、1800 張、fps 10–60）不變。

---

## 6. 兩次 Commit 切分與驗證

兩次都：只改 `tools/polaris-cam/` 的 src / test / blender（若需要）/ 版本與 changelog，依 repo 慣例升 patch 版號（例：0.3.11、0.3.12）；`selftest` 在 Windows 與 `build-linux.sh` 皆可跑；**不需要開 MSFS** 即可通過全部單元測試。實機驗證另由使用者在 MSFS 跑一段（每次 commit 後各一段：orbit 90° 繞機頭、曲線 5 點繞機身）。

### 6.1 Commit 1：共用路徑抽象 + Orbit

範圍：
1. `motion_path.hpp`（向量工具、look-at、log-tan FOV、orbit 求值）。
2. `Path` 擴充、`sample_pose`、`pose_at` 改走 `sample_pose`。
3. `TakeSettings` 擴充（target、orbit）、`build_path`、`plan_take` 接上、`Work::repath` 改用 `build_path`、`start_mark/end_mark` 取代 `settings.marks` 的取景重現判斷。
4. `viewer.cpp`：`[motion]` 新鍵與預設、`parse_path_kind`（不認識的 `path` 拒絕）、`IdMotionTarget` 選單與讀取流程、「繞圈的盯住方式」子選單（`IdMotionOrbitFrame/Center/Fixed`，打勾、選取即寫回）、`path` 自動切換規則、checklist 與目標點訊息文字；`dist/README.txt`、`README.md` 補上繞圈的操作說明。
5. `.json`：`path.kind`、`path.orbit`、`marks.target/start_comparable/end_comparable`；結束訊息的取景重現句子（§3.5 P2-8）。
6. `test/motion_selftest.cpp`：新增 `verify_line_regression()`、`verify_orbit()`。

測試案例（皆無 MSFS）：

| # | 案例 | 期望 |
| --- | --- | --- |
| C1-1 | **直線回歸**：固定亂數種子 1000 組 from/to（含 yaw 170↔−170、roll 跨 180、ease 兩種、steps 2–200、lead/tail），新 `pose_at` vs 測試內保留的舊公式 | 每張每個值 `==`（逐位元），phase 相同 |
| C1-2 | 既有 `verify_path()` 全部 | 照舊通過、不改測試 |
| C1-3 | `plan_take` 直線 + marks 與舊版相同 lead/steps/tail/from/to；錯誤訊息字串不變 | 相同 |
| C1-4 | orbit `frame` / `fixed`：`sample_pose(0)` | 等於起點姿態（≤ 1e-9，yaw 以 wrap180 差比較） |
| C1-5 | orbit `center`：T=(0,0,0)、起點 (0,0,−20)、sweep +90、linear | θ0=180；終點位置 (−20, 0, 0)（≤1e-9）；終點 yaw = +90（看向右方的目標）；中途每張水平半徑 = 20 |
| C1-6 | 方向：起點在目標正前方（θ0=0），sweep +10 | 第二張 `r > 0`（往飛機右方，從上看順時針） |
| C1-7 | 螺旋：rise +10、widen −5、linear | e=0.5 時高度差 H0+5、半徑 R0−2.5 |
| C1-8 | sweep 360、center | 最後一張位置 = 起點位置；所有相鄰 `wrap180(Δyaw)` 同號、絕對值 ≤ 45°，總和 = 360（≤1e-6）；輸出 yaw 皆在 (−180, 180] |
| C1-9 | ±180 跨越：起點 yaw ≈ 175，sweep +30，`steps = 60`，linear | 輸出跨過 ±180 時相鄰差 < 2°（平均 0.51°；不出現 355° 跳變） |
| C1-10 | gimbal：目標在起點正下方（R0 = 0.1 m），`frame` 與 `center` | 拒絕，訊息帶實際水平距離與「至少 0.25 m」；同一組改 `fixed` 則接受（R0 ≥ 0.001 m） |
| C1-11 | gimbal：R0 = 1、H0 = 100（俯角 89.4°），center | 拒絕，訊息含第 1 張與 pitch 值 |
| C1-12 | 邊界：T=(100,0,0)、R0=150、sweep 180 | 拒絕，指出第一張越界的張數 |
| C1-13 | sweep 0、361、NaN；widen 使半徑 ≤ 0 | 各自拒絕 |
| C1-14 | sweep 360、steps = 10（平均每張 `360/9 = 40°`） | `ease=0`（linear）**接受**；`ease=1`（in-out，峰值約 75°）**拒絕**，訊息提示加長 seconds |
| C1-15 | FOV log-tan：fov 1.0 → 0.5、linear、中點 | `tan(f/2) = sqrt(tan(0.5)·tan(0.25))`（≤1e-6，float 化前） |
| C1-16 | `target=ahead:20`、roll keep | `center` 與 `frame` 的每一張完全相同（目標在光軸上，偏移為 0） |
| C1-17 | repath：起點與目標都是記下的原始值，換成 `sign_x = +1` 重建 | 半徑、高度不變（兩者同時鏡射），方位角鏡射；仍通過驗證 |
| C1-18 | repath：數字型 target、記下的起點，`yaw_field` 翻轉 | 重建成功，起點姿態 = 新 Convention 的 `pose_of` |
| C1-19 | ease in-out，`steps = 150`（5 s × 30）：e(0.5) 時方位角恰在一半；第 0、1 張方位角差 < linear 同位置的 1% | 通過 |
| C1-20 | `start_mark/end_mark`：line+marks / orbit frame（記下的起點）/ orbit center / orbit 從 mount 出發 | from&to / from&null / null&null / null&null；orbit 的 `settings.marks` 一律 false |
| C1-21 | `target=ahead:20`、記下的起點，`sign_yaw` 翻轉後 repath | 目標移到**新**起點姿態的光軸上 20 m（≤1e-9）；同一情境數字型 `target` 的三個數不變 |
| C1-22 | 擦過目標：`center`，R0 = 5、widen = −4.9（終點半徑 0.1 m，pitch 仍 < 89°） | 拒絕，指出第一張水平距離 < 0.25 m 的張數 |
| C1-23 | `parse_path_kind`：`mount`、`marks`、`orbit`、` Orbit `（空白與大小寫） | 接受；`curve`（Commit 1）、`orbits`、空字串 → 拒絕 |
| C1-24 | **P1-1**：orbit、記下的起點合法，但 TakeSettings 的直線 `to` 殘留超界（pitch 120°、forward 500 m） | `plan_take` 接受；同一組改 `kind = line` 仍以原字串「起點或終點超出範圍……」拒絕 |
| C1-25 | zoom 只除一次：orbit、mount 起點 fov 1.0、zoom 2 | 終點 fov = 0.5（float 化後），不是 0.25 |
| C1-26 | `target=ahead:0`、`ahead:-5` | 拒絕，訊息「要接大於 0 的公尺數」 |
| C1-27 | `orbit_look` / `orbit_roll` / `target` 文字解析（`frame`/`center`/`fixed`、`keep`/數字、`mark`/`ahead:m`/三個數字） | 正確解析；不認識的值拒絕 |

### 6.2 Commit 2：多點自由曲線

範圍：
1. `motion_path.hpp`：CR→Bézier、Bézier 求值與導數、弧長表與反查、Fritsch–Carlson、時間權重。
2. `CurvePath`、`build_path` 的 curve 分支（含 repath 重建）。
3. `viewer.cpp`：`curve` / `curve_look` / `key1..16`、`IdMotionKey`、`IdMotionKeysClear`、自動切換、訊息、checklist。
4. `.json`：`path.curve`、`marks.keys`。
5. `test/motion_selftest.cpp`：`verify_curve()`；可選：`test/verify_motion_import.py` 加一份 curve take 的 fixture 確認 Blender 腳本照常匯入（`.csv` 未變，應無需改腳本）。

測試案例：

| # | 案例 | 期望 |
| --- | --- | --- |
| C2-1 | CR→Bézier 公式 vs Barry–Goldman 求值，多組不均勻點、每段 50 個 u | 位置差 ≤ 1e-9 |
| C2-2 | 曲線通過每個關鍵點 | 段端點位置 = 關鍵點（≤1e-9）；`keys` 模式在節點 W_i 的姿態 = 關鍵點姿態 |
| C2-3 | centripetal 無尖角／自交：經典案例（P1、P2 很近，P0、P3 很遠） | 段內導數永不為 0、與弦方向內積 > 0 |
| C2-4 | 內部關鍵點切線連續（CR） | 左右導數方向夾角 < 1e-6 rad |
| C2-5 | **等速**：點距 0.5 m / 30 m / 2 m / 15 m，linear、steps 300 | 相鄰張距離相對平均值偏差 ≤ 1% |
| C2-6 | ease in-out：相鄰張距離 / (L·Δease) | 偏差 ≤ 1%；首末兩張速度近 0 |
| C2-7 | **與直線一致**：3 點共線等距、姿態線性、**三點 FOV 相同** | 每張位置與 PBH 與 line 模式（from=key1、to=key3）相差 ≤ 1e-6；FOV 不比 |
| C2-8 | 單調不超調：pitch 鍵 80、89、85 | 全程 ≤ 89，通過 `valid_pose` |
| C2-9 | yaw 跨 ±180：鍵 170、−170、−150 | 經過 180 而非 0；相鄰張差皆小 |
| C2-10 | FOV：鍵 60°、30°、30° | 單調、log-tan 內插、後段恆定 |
| C2-11 | 數量：2 點、17 點拒絕；3 與 16 點接受；Bézier 6 點拒絕、7 點接受 | 訊息清楚 |
| C2-12 | 相鄰點距 < 1 cm 拒絕；關鍵點本身越界拒絕 | 通過 |
| C2-13 | 關鍵點都在 ±200 m 內但曲線鼓出界外 | 拒絕並指出張數 |
| C2-14 | Bézier：通過錨點；控制桿點的姿態改變不影響結果 | 通過 |
| C2-15 | `tangent`：水平 S 形曲線 yaw 跟行進方向（以解析 `B'(u)` 為準，≤0.5°）；含垂直段時拒絕；Bézier 控制桿與錨點重合（`B'(0) = 0`）時拒絕 | 通過 |
| C2-15b | `curve_look=target`：曲線擦過目標旁 0.1 m（pitch < 89°） | 拒絕，指出張數 |
| C2-14b | Bézier 控制桿點的 pitch 120°、FOV 3.0（越界但只用位置） | 接受 |
| C2-20 | `.json` 寫 16 個關鍵點的 `path.curve`（長度 > 1536 bytes） | 完整、可被 `json.loads` 解析，`keys` 有 16 項 |
| C2-21 | `parse_path_kind` 在 Commit 2 接受 `curve`；`curve_look` 文字解析 | 通過 |
| C2-16 | 純轉向段（位置差 1 cm、yaw 差 60°）：時間依 KAngle 分配、無 NaN | 該段佔用張數 ≈ 3 m 等效 |
| C2-17 | `key_frames` 單調、首 = lead、末 = lead+steps−1 | 通過 |
| C2-18 | repath（`yaw_field` 翻轉、`sign_x` 翻轉）重建弧長表 | 成功、仍通過驗證、key1 = 新 `pose_of` |
| C2-19 | Commit 1 的 C1-1～C1-27 | 仍全部通過 |

---

## 7. 使用者拍板結果（已定案，2026-12-17）

**Q1. Orbit 的盯住方式 `orbit_look`：預設 `frame`，三種都能在 Cam 視窗系統選單直接切換。**
- `frame`（預設）：保持記下起點時「目標在畫面哪裡」的構圖；第一張與起點完全相同，錄完仍能做起點取景重現比對。
- `center`：目標永遠在正中央；第一張會從你的取景跳到置中，起點重現不比對。
- `fixed`：姿態不轉，只沿圓弧平移。
- 系統選單子選單「運動控制：繞圈的盯住方式」，目前的值打勾，選取即寫回 `[motion] orbit_look`（§4.2，`IdMotionOrbitFrame/Center/Fixed = 0x1280/0x1290/0x12A0`）。

**Q2. Commit 2 同時實作 Cubic Bézier（`curve=bezier`，`3k+1` 個記下的點當錨點與控制桿），預設仍為 centripetal Catmull-Rom。**
- `curve_look`（`keys` / `target` / `tangent`）比照 Q1，做成系統選單子選單「運動控制：曲線的鏡頭方向」，目前的值打勾，選取即寫回 `[motion] curve_look`（`IdMotionCurveKeys/Target/Tangent = 0x12D0/0x12E0/0x12F0`）。

**Q3. `orbit` / `curve` 的 FOV 用 log-tan（等比變焦）；直線模式維持現行線性弧度，完全不變。**
- 被放棄的替代方案（新模式也用線性弧度）的實際效果：**推近**時前段放大慢、後段放大快。例：60° → 15°，線性弧度的中點是 37.5°，只放大約 1.7 倍（`tan 30° / tan 18.75°`）；後半段才從 1.7 倍衝到約 4.4 倍（`tan 30° / tan 7.5°`）。**拉遠**時相反（前段縮得快、後段慢）。log-tan 讓每一張的放大倍率等比變化，中點正好是 `√4.4 ≈ 2.1` 倍。
