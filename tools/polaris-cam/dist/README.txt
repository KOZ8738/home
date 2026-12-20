Polaris Cam @VERSION@（原型）— MSFS 2024 的直播鏡頭
====================================================

最多四顆鏡頭，可以放在飛機上任何位置（駕駛艙內、機腹、尾翼…），
畫質 1080p 或 720p、每顆鏡頭 5～60 fps 可調，每顆鏡頭一個視窗給 OBS 擷取。

資料夾裡有三個程式，要一起用，不要分開搬：
  taxi-cam.exe            Taxi Cam 的視窗（負責連上模擬器、認飛機）
  taxi-camera-bridge.dll  由 taxi-cam.exe 載入 MSFS 的部分
  polaris-cam.exe         Polaris Cam 的視窗（預覽、設定、給 OBS 的輸出視窗）


一、第一次使用
--------------
1. 電腦如果裝了正式版 Taxi Cam：先在系統匣把它結束（Exit）。兩個不能同時開。
   如果它設成跟著 MSFS 一起啟動，先在它的設定裡關掉。
   MSFS 如果已經被正式版連上過，請把 MSFS 重開（這份 taxi-cam.exe 發現時也會提醒）。
2. 開 MSFS 2024，載入航班，坐進駕駛艙。
3. 執行這個資料夾的 taxi-cam.exe，按 Connect。
   （Windows 第一次會跳 SmartScreen：「其他資訊」→「仍要執行」。）
   讓 taxi-cam.exe 常駐：自己雙擊打開它、打開 Auto-connect（自動連接），之後留在系統匣就好。
   不要用 --background 參數啟動它（那是 MSFS 從 exe.xml 帶起來的方式）：那樣 MSFS 一關它就跟著結束，
   MSFS 重開後沒有人把 bridge 再注入 MSFS，無人值守的批次就會一直等 MSFS。
   飛機如果還沒在 Taxi Cam 設定過，照它的畫面先把飛機設定好；
   直播鏡頭不會用到駕駛艙螢幕，但 Taxi Cam 要先認得這架飛機才會啟動鏡頭。
4. 執行 polaris-cam.exe，打開「直播模式」開關。
   幾秒後右邊的預覽出現鏡頭 1 的畫面。
   左上角的狀態會說現在卡在哪一步（還沒 Connect、航班載入中…）。

換新版時：先完全關閉 MSFS，再換檔案。taxi-camera-bridge.dll 一載入 MSFS 就留在裡面，
直到 MSFS 關掉為止；MSFS 開著時換檔案，用的還是舊版（新版的 polaris-cam.exe 看到會提醒）。
polaris-cam.exe 右上角是它的版本；MSFS 裡的版本不同時，狀態列也會說。


二、調整
--------
畫質    1080p（1920×1080）或 720p（1280×720）。切換時鏡頭會重建，約幾秒。
抗鋸齒 (FXAA)  預設勾選：每張鏡頭畫面送出前再過一次 FXAA，斜線和邊緣的鋸齒會變平順，
        很細的東西（儀表上的小字）會稍微變軟。只多一次很輕的處理，對模擬器 fps 應該幾乎沒影響；
        切換馬上生效，可以勾掉比較。
幀數    每顆鏡頭每秒幾張。模擬器每畫一張鏡頭畫面就要多畫一次場景，
        所以「鏡頭數 × 幀數」越高，模擬器本身的 fps 掉越多。
繪製距離  鏡頭畫面裡的場景畫到多遠。「同主畫面」和主畫面一樣（MSFS 2024 約 357 公里）；
        近一點，鏡頭要剔除、要畫、要留在顯示記憶體的場景就少，但超過的地形、
        建築和雲都不畫，看起來是天空。在地面和滑行時選 5～10 公里，應該只少了
        遠處的山和建築；巡航高度要看到地面和地平線，就要選遠的。改了馬上生效，不用重建鏡頭，
        可以在同一個地方切換，看模擬器 fps 差多少。只有直播鏡頭受影響，主畫面不變。
鏡頭    勾選的才會渲染。某顆鏡頭無法啟動時，它的預覽和狀態列會寫「失敗」；
        把直播模式關掉再打開就會再試一次。先只開一顆，看狀態列的「每張鏡頭畫面約佔幾 ms」，
        再決定要開幾顆、幾 fps。
        （這個數字是拿「鏡頭關著時模擬器的 fps」來比的：連上後先不要勾直播模式，
          讓模擬器跑十秒左右再勾，才算得出來。飛近機場時模擬器自己也會變慢，
          這部分也會被算到鏡頭頭上，所以進場、落地時這個數字會偏高；
          要知道真正的差別，就在同一個地方取消直播模式，看模擬器 fps 回到多少。）
落地重播  鏡頭清單下面的選單：落地後 OBS 自動重播、和後台 Replays 的影片用哪一顆鏡頭（預設鏡頭 1）。
        Polaris Navdata 落地時會問 Polaris Cam 正在錄哪一顆，兩邊都跟著這裡，不用改別的設定。
        選的鏡頭要有勾才錄得到；沒勾時自動改錄第一顆有勾的，旁邊會用橘字寫「鏡頭 1 沒勾，改錄鏡頭 2」。
        換鏡頭後是從那時才開始錄，最好在進場前就選好（落地前至少 20 秒）。
位置    每顆鏡頭的下拉選單有幾個起始位置（二排中、機長側、副駕側、機腹、尾翼、客艙），
        是以 A320 系列概略估的，每架飛機的原點不同，一定要再調。直接在預覽上操作：
          左鍵拖曳        轉向（鏡頭跟著滑鼠轉）
          右鍵拖曳        上下左右平移
          滾輪            往鏡頭看的方向前進／後退
          Ctrl＋滾輪      拉近／拉遠（視角）
          雙擊            把這顆放大成一整格，再雙擊回到四格
        點過預覽後也可以按住鍵盤：W A S D 前後左右、Q E 下上、方向鍵 轉向、+ − 視角；
        按住 Shift 快四倍，Ctrl 慢五倍。「重設」回到這顆鏡頭的起始位置。
        （按鍵說明預設收合在左下角，點一下那一行就會展開。）
        也可以直接在六個欄位打數字（公尺、度）後按 Enter。
        位置會依飛機分開記住。
        調好的位置想當成下拉選單裡的機位：按「存為預設…」，選要取代哪一個
        （例如「二排中」）。之後任何一顆鏡頭選它，就是這個位置，選單裡會寫「自己調的」；
        同一個選單的「還原成原本的預設位置」可以改回來。存的時候沒有鏡頭會動。
        自己調的機位也是依飛機分開存（每架飛機的原點不同），要先連上模擬器、載入飛機才能存。
顯示記憶體快滿時暫停（預設勾選）
        狀態列的「顯示記憶體 x / y GB」是 MSFS 用掉的和 Windows 給它的上限。
        剩不到 0.8 GB 時，鏡頭自動暫停、畫面停在最後一張（OBS 也是），
        MSFS 不用再為鏡頭多留場景；剩餘回到 1.6 GB 以上 15 秒後自動繼續。
        暫停時鏡頭大小不變，所以繼續時不用重建。
        16 GB 的顯示卡在大機場最容易碰到；取消勾選就不會暫停。


三、接到 OBS
------------
1. 打開「開啟給 OBS 擷取的輸出視窗」開關：每顆勾選的鏡頭各開一個視窗，
   視窗標題是 Polaris Cam 1、Polaris Cam 2…，大小就是畫面本身（例如 1920×1080）。
2. OBS：來源 → ＋ → 視窗擷取 → 視窗選 [polaris-cam.exe]: Polaris Cam 1
   擷取方式選「Windows 10 (1903 以上)」，取消「擷取游標」。其他鏡頭同樣各加一個來源。
3. 輸出視窗可以拖到第二個螢幕，或讓它被 MSFS 蓋住，都照樣擷取得到；
   但不要最小化。在輸出視窗上按右鍵可以把它們全部關掉。
   輸出視窗會記住上次的位置和所在螢幕，下次開啟時回到原處。

後台監看（網站後台看鏡頭畫面）
  打開「傳送到後台監看」開關。下面一行會顯示連線狀態。
  自動（「後台連結」留空）：用這台電腦上 Polaris Navdata 的配對（EFB 的 Ground › Simulator PC）
    認出你是哪位機師，不用複製連結；狀態會寫「自動｜你的機師編號」。
    還沒配對時寫「未配對 Polaris Navdata」：在 EFB 配對好，幾秒內會自己連上，不用重開。
    在 EFB 取消配對或登出後寫「Navdata 配對已失效」：重新配對後會自己再連上。
  手動：沒有用 Polaris Navdata 時，照舊把後台複製的連結（Broadcast 的，或你自己的
    …/live/cam/p/機師編號/…）貼到「後台連結」。有貼連結時一律用連結。
  只有後台有人在看時才會送畫面。顯示卡有 H.264 硬體編碼器時用 H.264（最多每秒 30 張），
  沒有或失敗時改送 JPEG（約每秒 5 張，最大 960×540）。網路慢時只會少送幾張，不會越積越慢。
  後台畫質（開關右邊的選單）：H.264 送 540p、720p 或 1080p，不會比鏡頭本身大。
  每顆鏡頭大約要這麼多上傳頻寬：540p 2 Mbit/s、720p 3.2 Mbit/s、1080p 6 Mbit/s；
  四顆都開 1080p 約 25 Mbit/s。同時用 OBS 推流的話，上傳頻寬要夠兩邊用。
  切換畫質時後台的畫面會停一下（約一秒），從新的畫質重新開始。
  不影響直播模式和給 OBS 的輸出視窗。連結就是鏡頭的鑰匙，不要貼給別人。
  Navdata 的配對只有這台電腦的這個 Windows 使用者解得開；Polaris Cam 只拿它向 EFB 伺服器換
  一次性的連線票，不會寫進記錄檔。
  手動貼的連結也一樣：加密存在 %LOCALAPPDATA%\Polaris Cam\remote-link.bin，只有這台電腦的
  這個 Windows 使用者解得開，不寫在設定檔裡（舊版存在 polaris-cam.ini 的連結，第一次開新版時會搬過去）。

落地重播（OBS 自動重播落地）
  落地後 12 秒，OBS 自動切到「REPLAY」場景，播放落地前 20 秒到落地後 8 秒的畫面，
  播完再切回原本的場景。用哪顆鏡頭：polaris-cam.exe 的「落地重播」選單（預設鏡頭 1），
  後台 Replays 的影片也是同一顆。
  需要：
  - 直播模式開著，顯示卡有 H.264 硬體編碼器。「落地重播」選的鏡頭要有勾，
    沒勾時改錄第一顆有勾的鏡頭（選單旁會用橘字說）。
  - 這台電腦的 Polaris Navdata 已連上 OBS（EFB 的 Ground › Simulator PC › Broadcast）。
  - OBS 裡有一個叫「REPLAY」的場景。裡面的媒體來源「Polaris Replay」第一次重播時會自動建立，
    自己先建好也可以（名稱要一樣）。
  Polaris Cam 只把那顆鏡頭最近 60 秒的 H.264 畫面放在記憶體裡（最多 128 MB），平常不寫硬碟；
  換鏡頭時舊的那段就丟掉，新的從那時開始錄。
  重播的畫質跟「後台畫質」一樣（同一個 H.264）。1080p 一顆鏡頭 60 秒約 45 MB，
  開多顆鏡頭重播又選 1080p 時，記憶體上限到了會先丟最舊的，留下的秒數會少於 60 秒。
  只有落地時才把那一段存成 .mp4，放在 %LOCALAPPDATA%\Polaris Cam\replays\（只留最近 20 個）。
  導播在後台手動切場景（TAKE）時，重播會讓開：落地後切過就不播，播放中切走就停在導播選的場景。
  自動導播開著時，重播期間不會切走；重播完切到當時階段的場景。
  只接受這台電腦（127.0.0.1）上、帶著 Polaris Cam 每次啟動時新產生的通行碼
  （%LOCALAPPDATA%\Polaris Cam\replay.json）的要求，網頁發出的要求一律拒絕。
  設定：polaris-cam.ini 的 [replay]：enabled=0 關掉；cameras 哪幾顆鏡頭（「落地重播」選單會寫這裡；
  1＝鏡頭 1，3＝鏡頭 1 和 2）；seconds 留幾秒；memory_mb 最多用多少記憶體；port 埠；keep 留幾個 .mp4。
  時間和場景名稱：%LOCALAPPDATA%\Polaris Navdata\instant-replay.json，例如
    { "delayMs": 12000, "beforeMs": 20000, "afterMs": 8000, "scene": "REPLAY", "source": "Polaris Replay" }
  （"enabled": false 關掉。也可以加 "cam": 0～3 指定 OBS 重播哪一顆（0＝鏡頭 1），
  但只在 Polaris Cam 有錄那一顆時才用；平常不用加，跟著「落地重播」選單就好。）


四、這個原型想回答的三件事
--------------------------
1. 機內視角：把鏡頭放進駕駛艙／客艙，飛行員、儀表、座艙內裝畫不畫得出來？
2. 效能：1080p 30 fps 一顆、兩顆、四顆時，模擬器各掉多少 fps？（看狀態列）
   建議把 MSFS 鎖在 60 或 30 fps：鏡頭是跟著模擬器的畫格畫的，
   模擬器 60、鏡頭 30 時剛好每兩格一張，畫面最順。
3. 穩定度：連續開幾個小時、切外部視角、換機場、暫停，會不會出事？


五、已知限制
------------
- 直播模式開啟時，駕駛艙螢幕上的滑行鏡頭（Taxi Cam 原本的功能）會暫停；
  取消「直播模式」就恢復。
- 勾選或取消鏡頭、切換畫質時，鏡頭要重新調整大小，所有鏡頭會停 1～2 秒。
  直播開始前先選好要用的鏡頭。只有勾選的鏡頭會放大成直播尺寸，沒勾的不佔顯示記憶體。
- 鏡頭畫面沒有主畫面的 TAA／DLSS 和光暈（bloom），MSFS 對這種畫到貼圖上的畫面一律不做；
  抗鋸齒是 Polaris Cam 自己加的 FXAA（見「二、調整」）。曝光與色調跟主畫面一致。
  MSFS 開著 HDR10 輸出時還沒測過，顏色可能不對。
- 一次最多四顆鏡頭。
- 不要和正式版 Taxi Cam 裝在同一台電腦：這份 Taxi Cam 和正式版共用 %LOCALAPPDATA%\Taxi Cam、
  Community 資料夾裡的 taxi-cam-panel-marks 套件，以及 exe.xml 裡的「Taxi Cam」項目，
  兩邊每次啟動都會改寫對方的。
- 用的是 MSFS 沒有公開的內部介面，模擬器更新後可能要等新版。
- 這是注入 MSFS 的程式：防毒軟體可能會擋，MSFS 當掉也可能和它有關。
  測試時請不要同時進行重要的航班。


六、出問題時
------------
這份 taxi-cam.exe 拿掉了「Report a bug」：那會開 Taxi Cam 作者公開的 GitHub，
並要你附上記錄檔，這份修改版不是他負責的。請不要回報到那裡，直接把這兩個檔案給我：
  %APPDATA%\Polaris Cam\polaris-cam.log
  %LOCALAPPDATA%\Taxi Cam\bridge.log


七、運動控制測試（可行性測試）
------------------------------
讓 MSFS 主畫面的鏡頭照路徑一張走一步，Polaris Cam 擷取 MSFS 視窗錄成 MP4，
並把每一張的鏡頭位置寫成記錄檔，匯進 Blender 後兩邊的攝影機一致（合成用）。
這是測試功能，一次錄一段運鏡：直線（從起點到終點，中間的位置、角度、FOV 平順地變），
或繞著一個目標點轉（見「繞圈」）。
直線的起點和終點有兩種給法：
  A. 用 MSFS 自己的鏡頭取景（建議）：在 MSFS 把鏡頭擺到起點，記下；再擺到終點，記下。見「用 MSFS 的鏡頭取景」。
  B. 從一顆 Cam 鏡頭的位置出發，照設定檔的 move／turn／zoom 走。

開始前：
- 畫格生成（Frame Generation）要關：設定 > 一般 > 圖形，NVIDIA DLSS Frame Generation／FSR Frame Generation 選關閉。
  DLSS 超解析度（DLSS Super Resolution）可以開。HDR 要關。
- 遊戲介面藏起來：上方工具列收起，名牌、機場標記、提示文字關掉，滑鼠移出 MSFS 視窗。
- TrackIR／Tobii／VR 關掉。飛機停好（停機煞車），在駕駛艙或機外視角，不在選單、暫停、下機走動。
- 另一個鏡頭外掛（例如 ChasePlane）先停用它的鏡頭。Cam 會在開始前、拿到鏡頭後、開錄前、每次失敗時重掃：
  程式、Community 裡的 p42-util-chaseplane／ChasePlaneModule.wasm，以及 exe.xml 的 ChasePlane 項目。
  程式在跑、exe.xml 還開著，或套件還在且 exe.xml 沒停用，就不能錄。
  exe.xml 項目開著、但它 <Path> 指的程式已不在磁碟上（套件已刪除或移走）時，那只是殘留，不會擋；
  （<Path> 在網路磁碟機上、或用 &#… 寫法的，不去檢查，照舊當成開著。）
  它也不算「已停用」，所以 Community 裡如果還有 p42-util-chaseplane 套件，照樣不能錄。
  程式沒在跑且 exe.xml 已停用時，Community 資料夾還在也可以開始；鏡頭仍被搶再移出套件並重開 MSFS。
  請在 MSFS 上方 ChasePlane 面板停用鏡頭接管，或把 p42-util-chaseplane 暫時移出 Community，
  並在 exe.xml 停用 ChasePlane 項目後重開 MSFS。只關 Bridge 會被模擬器裡的模組叫回來。
  錄影中鏡頭被別的外掛或 MSFS 自己拿走的話，Cam 會停下來、不寫檔，並說明是誰拿走的。
  失敗時會在 motion 資料夾寫 failed-日期-時間.json（不是成功的 take）。
- MSFS 視窗裡的畫面至少要 1920×1080 才有 1080p（視窗比較小就錄比較小）；視窗越大（例如用
  NVIDIA DSR 開到 3840×2160）縮成 1080p 的畫質越好。錄影中不要最小化、不要改視窗大小。

用 MSFS 的鏡頭取景（給法 A）：
1. taxi-cam.exe 按 Connect，polaris-cam.exe 顯示已連上。
2. 在 MSFS 用它自己的鏡頭（例如無人機鏡頭）把畫面擺到運鏡的起點，FOV（變焦）也調好。
   點 polaris-cam.exe 標題列最左邊的圖示，選「運動控制：記下起點（MSFS 現在的畫面）」。會顯示讀到的位置和 FOV。
3. 把 MSFS 的鏡頭移到終點，選「運動控制：記下終點（MSFS 現在的畫面）」。
4. 終點記完之後不要再動 MSFS 的鏡頭，直接做下面「步驟」的第 3 步開始錄。
   Cam 會拿「錄影前你留在終點的畫面」和「它自己跑到終點時的畫面」比對，結果寫在「取景重現」那一行：
   一致，表示 Cam 跑的就是你取的景；不一致，那一份不要拿去合成。
- 記下的起點和終點存在設定檔（[motion] start、end），是相對飛機的位置：同一架飛機、停在哪裡都可以重複用。
- 要改回給法 B，選「運動控制：改回從 Cam 鏡頭出發」；之後再記任何一個點，就又改回用取景。
- 兩點之間走直線，角度走最短的那一邊。鏡頭離飛機最遠 200 公尺，俯仰 ±89° 以內，FOV 2.9°～88.8°。

繞圈（繞著目標點轉，path=orbit）：
1. 把 MSFS 的鏡頭移到要繞的中心（例如機頭），選「運動控制：記下目標點（繞圈中心＝MSFS 現在鏡頭的位置）」。
   只用它的位置。路徑會改成繞圈（[motion] target=mark、path=orbit）。
2. 把 MSFS 的鏡頭移到繞圈的起點、取好景，選「運動控制：記下起點（MSFS 現在的畫面）」。
   先記目標點、最後記起點，記完不要動鏡頭，Cam 才能比對起點的取景有沒有重現。
3. 盯住方式在「運動控制：繞圈的盯住方式」子選單切換（打勾的是現在的設定）：
   保持起點構圖（frame，預設：目標在畫面上的位置大致不變）、目標放正中央（center）、姿態不轉只平移（fixed）。
4. 選「運動控制測試（錄一段運鏡）」。
- 從上方看，orbit_sweep 正的是順時針、負的是逆時針，最多 ±360°。orbit_rise／orbit_widen 讓它邊繞邊升降、邊靠近或遠離。
- 每一張都先算過：超出 200 公尺、俯仰超過 ±89°、看著目標時離目標水平距離不到 0.25 公尺（鏡頭到目標正上／正下方）、
  或一張之間轉超過 45°，都會在開始前拒絕並說是第幾張。轉太快就把 seconds 加長。
- 繞圈的終點是算出來的，只比對起點的取景。
- 也可以不記目標點：target=三個數字（飛機的右、上、前，公尺），或 target=ahead:25（起點鏡頭正前方 25 公尺）。
- 要回到直線：再記一次終點（有起點時就改回 marks），或選「運動控制：改回從 Cam 鏡頭出發」。

曲線（依序經過記下的關鍵點，path=curve）：
1. 把 MSFS 的鏡頭擺到第一個取景，選「運動控制：加一個曲線關鍵點（MSFS 現在的畫面）」。
2. 把鏡頭移到下一個取景，再選一次。共 3～16 個；記到第 3 個時路徑會改成曲線（[motion] path=curve）。
   記完最後一個不要動鏡頭，直接開始錄，Cam 會比對最後一個關鍵點的取景有沒有重現。
3. 鏡頭方向在「運動控制：曲線的鏡頭方向」子選單切換（打勾的是現在的設定）：
   照關鍵點（keys，預設：每個關鍵點的取景，中間平順過渡）、盯住目標點（target）、沿行進方向（tangent）。
4. 選「運動控制測試（錄一段運鏡）」。
- curve=catmull（預設）：曲線一定經過每個關鍵點，靠得很近的兩點之間也不會打結。
  curve=bezier：點數要 4、7、10、13 或 16（錨點、控制桿、控制桿、錨點……）；只經過錨點，控制桿只拉彎曲線，它的取景不用。
- 整條曲線等速（ease 照設定緩入緩出）；在原地轉向的關鍵點會分到轉向的時間。
- 相鄰關鍵點至少差 1 公分；每一張都先算過：超出 200 公尺、俯仰超過 ±89°、FOV 超出 2.9°～88.8°、
  一張之間轉超過 45°，或盯住目標時離目標水平距離不到 0.25 公尺，都會在開始前拒絕並說是第幾張。
- 要重來：選「運動控制：清除曲線關鍵點」（有起點和終點時改回 marks，否則改回 mount）。

定點錄影（鏡頭停在一個取景不動，path=fixed，0.3.15 起）：
1. 記下定點，二選一：
   - 在 MSFS 用它自己的鏡頭取好景，選「運動控制：記下定點（MSFS 現在的畫面，定點錄影）」；
   - 或在取景微調面板把 Cam 鏡頭調好，按「記為定點（目前 Cam 鏡頭）」
     （面板的「記為定點（MSFS 現在的畫面）」和選單那一項一樣）。
   定點寫在 [motion] start，路徑自動改成定點錄影（[motion] path=fixed）。
2. 設定秒數：取景微調面板「路徑」那一列的「錄影秒數」打秒數（例如 10 或 12.5），按「套用秒數」或 Enter
   （寫進 [motion] seconds，所有路徑和選單的「運動控制測試」共用）。
   每秒 30 張時最多 60 秒（共 1800 張），超過會說明並拒絕、不改設定。
3. 選「運動控制測試（錄一段運鏡）」。檢查清單和結果第一段會寫「本次路徑：定點 fixed（錄 N 秒……）」，
   錄影中標題列會寫「運動控制 定點(N 秒)：錄影中 …」。
- 第一張先把鏡頭送到定點、等它停穩；之後不再送鏡頭，照真實時間每 1/fps 秒取一張，
  所以雲、燈光、人物在影片裡是原本的速度。前後不加停留（lead／tail 不用）。
- 錄影中 Cam 會一直看 MSFS 回報的鏡頭位置：被別的東西動過（或讀回中斷）時，會把鏡頭送回定點、等停穩再繼續，
  結果會寫「有 N 次……那幾處的時間會跳一下」。取消、Windows 鎖定、最小化的處理和其他路徑一樣。
- 定點錄影只用起點：終點、目標點、繞圈和曲線的設定、曲線關鍵點都留在 ini 裡，這次不讀也不檢查。
- 用 MSFS 記的定點，記完不要再動 MSFS 的鏡頭，Cam 會比對第一張的取景有沒有重現；
  用 Cam 寫入的定點，結果的「取景重現」會寫沒有驗，這是正常的。
- 切換路徑：標題列圖示的「運動控制：路徑」子選單（打勾的是現在的路徑），或面板「路徑」下拉選單，
  一鍵在 直線（mount）／直線（marks）／繞圈／曲線／定點 之間切換；還不能錄的（例如曲線關鍵點不夠）照樣寫入，
  並告訴你還缺什麼。
- 取景俯視圖：定點畫成紫色圈，加上它的視角範圍和「定點 N 秒」；不畫到終點的線、也不畫繞圈的圓，
  這次用不到的終點／目標點／曲線關鍵點會變淡，標「（未用）」。

取景微調面板（用 Cam 鏡頭調取景、寫入標記，0.3.13 起）：
- 打開：主視窗「鏡頭 N 的位置」那一列的「取景…」，或標題列圖示選「運動控制：打開取景微調面板」。
  面板是另一個小視窗，調的是主視窗選的那顆鏡頭；預覽上拖曳、WASD、主視窗的數字和面板會互相同步。
  關掉面板不影響主視窗。
- 微調：左右／上下／前後每次 ±0.1、±1 公尺；俯仰、轉向每次 ±1°、±5°（俯仰到 ±89° 為止，轉向過 ±180° 會繞回來）；
  視角每次 ±2°。也可以直接打數字。「跳到機外預設點」一鍵跳到 6 個預設位置。
- 對準目標點：鏡頭位置和視角不動，把俯仰、轉向轉到 [motion] 的目標點（和曲線盯住目標點的算法一樣）。
  鏡頭和目標點在同一個位置、目標在正上／正下方（水平不到 0.25 公尺），或要抬頭／低頭超過 89°，會拒絕並說原因。
- 載入已記的點：把起點、終點、目標點、曲線關鍵點（key1、key2…）載入到目前鏡頭再微調。
  記號有側傾（roll）時會提醒（Cam 鏡頭沒有側傾）；目標點是三個數字時只有位置；ahead: 沒有自己的位置，不能載入。
- 寫入標記：用目前 Cam 鏡頭的位置寫入起點、終點、曲線關鍵點（追加在最後，或選一個覆寫；key1～keyN 不會跳號）、
  目標點；寫法和「記下…」一樣（同樣的精度，路徑一樣自動切換 marks／orbit／curve），也可以在面板清除曲線關鍵點。
  用 Cam 寫入的點，MSFS 的畫面不在那裡：錄完「取景重現」會寫沒有驗，這是正常的。
  鏡頭剛好在飛機原點（0, 0, 0）、角度全是 0 時，只有目標點寫得進去；起點、終點、關鍵點（含 curve=bezier）
  會請你先把鏡頭移開一點（例如前後 +0.1 m）。主視窗跳出確認或訊息時，面板會先暫停，按完才能再用。
- 目標點設定：機身中段（0, 0, 0，預設）、駕駛艙（0, 1.5, 16）、機頭（0, 0.2, 20）、尾翼（垂尾）（0, 6, -18），
  或自己打右／上／前（公尺），按「套用為目標點」寫入 target=mark 和 target_mark（角度 0, 0, 0）。
  單段錄影和 analysis\smoke_batch.py 的 5 段批次都讀得到。
- 原本「運動控制：記下…（MSFS 現在的畫面）」的用法完全不變，兩邊可以混用。

取景俯視圖與預覽人形框（看角色站哪、鏡頭拍到誰，0.3.15 起）：
- 打開：取景微調面板的「取景俯視圖…」，或標題列圖示選「運動控制：打開取景俯視圖（角色、鏡頭視角、路徑）」。
  俯視圖是另一個視窗，不擋主視窗、不影響錄影；按右上角關閉只關俯視圖。
- 座標：以飛機基準點為原點，從上往下看，右邊是 +右、上面是 +前，單位公尺；有格線、比例尺，
  滑鼠所在位置的座標顯示在下方。滾輪以滑鼠位置為中心縮放，左鍵拖曳平移，
  「重置視角／自動框選」（或雙擊）把飛機、角色、鏡頭和標記全部框進來。
- 圖上有：飛機輪廓（見下）、角色（站位、名字、朝向箭頭）、每顆 Cam 鏡頭的位置；
  主視窗選的鏡頭另外畫出朝向、水平視角扇形（畫面左右兩邊，俯仰越大越寬，正朝下時不畫）和拍到的地面範圍；
  還有 [motion] 的起點、終點、目標點、key1～key16，以及錄影會走的路徑預覽（直線／繞圈／曲線，
  和真正錄影用同一套算法；錄影會拒絕的路徑會寫出原因）。
- 選中鏡頭畫面裡的角色是綠色（整個人在畫面內）或橘色（只拍到一部分），下方也會列出名字。
- 預覽人形框：主視窗每格預覽上，依那顆鏡頭的位置和 FOV，把每位角色畫成半透明的人形（身高預設 1.6 m、
  肩寬約身高的 0.28）加名字和距離；在鏡頭後面或畫面外的不畫，太靠近的會切掉。
  角色站得很近時名字牌會上下錯開，用細線指回各自的頭頂（俯視圖上的名字也一樣）。
  人形框只畫在預覽上：不會進錄影、不會進 OBS 輸出視窗、後台監看和落地重播。
  俯視圖的「預覽畫面人形框」可以關掉。
- 角色檔 cast.json（預設 %LOCALAPPDATA%\Polaris Cam\cast.json）：
    {"format": "polaris-cam-cast", "format_version": 1,
     "characters": [{"name": "角色甲", "right": 2.5, "up": -4.5, "forward": 30, "facing": 90, "height": 1.6}]}
  right／up／forward 是從飛機基準點到角色腳底的公尺數；facing 是從上往下看的角度：
  0 = 機頭方向（+前），90 = 往右（+右）；height 是腳底到頭頂（不寫就是 1.6）。
  用 Blender 匯出：開舞台檔，Scripting 開 tools/polaris-cam/blender/polaris_cam_cast_export.py → Run Script，
  或命令列 blender --background 舞台.blend --python polaris_cam_cast_export.py --
  （舞台檔只讀、不存檔；apron stage 的角色會自動找到，並依飛機輪廓檔的機頭與地面位置換算到飛機基準點。）
- 飛機輪廓檔 aircraft_outline.json（預設 %LOCALAPPDATA%\Polaris Cam\aircraft_outline.json）：
  命令列 blender --background --factory-startup --python polaris_cam_topdown_outline.py --
  從 Community 的 A350（只讀）算出停機時從上往下看的外形。沒有這個檔時畫通用示意圖（機身、主翼、水平尾翼），
  圖上會註明不是這架飛機的實際外形。
  這個檔是從模型算出來的，只留在這台電腦：不要放進任何 git 儲存庫（兩支腳本都會拒絕寫進 git 資料夾）。
- 檔案位置在 polaris-cam.ini 的 [framing]（不寫就是預設，不會自動寫入預設值）：
    cast=       角色檔（空白＝預設位置；相對路徑從 ini 的資料夾算；可用 %LOCALAPPDATA% 這類變數）
    outline=    飛機輪廓檔（同上）
    figures=1   預覽人形框（0＝關）
    fov_axis=vertical   MSFS 的 FOV 是哪個角（vertical／horizontal／diagonal；量過的都是 vertical）
  俯視圖的「選擇角色檔…」「選擇輪廓檔…」會先讀讀看，讀不了就說原因、繼續用原本的檔；
  「重新載入」重讀兩個檔。檔案不存在、不是 JSON、欄位錯（會說是哪位角色）都只會在俯視圖下方和記錄檔說明，不會當掉。
  批次執行中不會寫 polaris-cam.ini：這時選的檔只用到視窗關閉。

這次錄的是什麼（0.3.12 起會明確顯示）：
- 錄前檢查清單、錄完的結果（失敗也一樣）第一段會寫：本次路徑（直線 mount／直線 marks／繞圈 orbit／
  曲線 curve(catmull)／曲線 curve(bezier)／定點 fixed 和秒數）、鏡頭方向（繞圈 frame／center／fixed；曲線 keys／target／tangent），
  以及有沒有用到「已記下的目標點（target=mark）」。
- 錄影中標題列也會簡短標示，例如「運動控制 繞圈(frame·舊目標點)：錄影中 120 / 210」、
  「運動控制 曲線(catmull·target·舊目標點)：…」。「舊目標點」就是之前記下、還留在設定裡的目標點。

常見誤用與注意事項：
- 目標點、繞圈的盯住方式（orbit_look）、曲線的鏡頭方向（curve_look）都會沿用 polaris-cam.ini 裡上次的設定，
  不會自動重設。例如之前把曲線鏡頭方向設成 target，這次錄曲線就會一路盯著舊的目標點。
  看檢查清單的「鏡頭方向」和「目標點」兩行；不對的話，到「運動控制：曲線的鏡頭方向」或「繞圈的盯住方式」
  子選單改，或重新「記下目標點」。
- 曲線關鍵點未滿 3 個時，路徑不會自動改成曲線：如果之前記過目標點，路徑還是繞圈（path=orbit），
  按「運動控制測試」會錄成繞圈。檢查清單會寫「只記了 N 個曲線關鍵點……這次走的是繞圈 orbit，不是曲線」；
  再加關鍵點到 3 個以上（記到第 3 個時會自動改成曲線）。
- 錄到一半出現「the simulator closed the connection」：MSFS 和 Polaris Cam 之間的 SimConnect 連線斷了
  （多半是 MSFS 關掉、回到主選單，或重新載入了飛行）。這一段沒有寫檔，motion 資料夾會有 failed-*.json。
  回到飛行畫面、等 polaris-cam.exe 顯示已連上後再錄一次（下一段會重新連線）；反覆出現就在 taxi-cam.exe
  重按 Connect，或把 MSFS 整個關掉重開。

步驟：
1. taxi-cam.exe 按 Connect，polaris-cam.exe 顯示已連上。
2. （給法 B 才需要）在 polaris-cam.exe 選一顆鏡頭、調好位置：這顆鏡頭的位置就是運鏡的起點（不用打開直播模式）。
3. 點 polaris-cam.exe 標題列最左邊的圖示，選「運動控制測試（錄一段運鏡）」。
   先跳出檢查清單（它會讀 MSFS 的設定檔，告訴你畫格生成和 HDR 是不是關著），按「是」開始。
4. 鏡頭先左右、上下各擺一下（量延遲和方向），再走路徑。進度在標題列；再選一次同一個選單可以停下來。
5. 結束後跳出結果：延遲幾張、FOV 是哪一種角、方向有沒有驗到、畫格生成是不是關著。
   檔案在 %LOCALAPPDATA%\Polaris Cam\motion：take-日期-時間.mp4 / .csv / .json。
   這顆磁碟請至少留 20 GB（批次開錄前剩不到 15 GB 會熔斷）。
   想放到別顆磁碟：polaris-cam.ini 的 [motion] 寫 output_dir=E:\PolarisCamMotion（要完整的本機路徑；
   網路路徑、相對路徑、有 .. 或磁碟根目錄都不接受，會改回預設資料夾），存檔後重開 polaris-cam.exe。
   批次的 batch 資料夾也會在那裡；原始碼 tools/polaris-cam/analysis 的 Python 工具沒加 --motion-dir 時
   會自己讀這一行跟著用（只讀，不會改 polaris-cam.ini）。MIRAI 的 camMotionDir 也要設成同一個資料夾。
6. Blender：Scripting 開啟 polaris_cam_motion_import.py（在原始碼的 tools/polaris-cam/blender），Run Script，
   選那個 .json。會建立攝影機（每張一個關鍵影格）、背景影片、地面和一個橘色測試方塊。
   把方塊放到畫面裡地上的標線旁，拖時間軸：方塊應該黏在地上不滑動。

路徑在 %APPDATA%\Polaris Cam\polaris-cam.ini 的 [motion]（第一次錄之後會出現）：
  seconds=5        移動幾秒        move=0,0,3   終點相對起點：右、上、前（公尺）
  turn=0,0,0       終點多轉：俯仰、航向、側傾（度）      zoom=1   終點的變焦倍數
  lead=1 tail=1    前後各停幾秒    fps=30  height=1080   輸出
  settle=0         每個位置等幾張才擷取（0＝照量到的）；懷疑有拖影時調大
  ground=          地面在飛機基準點下方幾公尺（空白＝用 MSFS 回報的離地高度）
  path=mount       mount＝給法 B（上面的 move／turn／zoom）；marks＝給法 A（記下的起點和終點，這時 move／turn／zoom 不用）；
                   orbit＝繞圈；curve＝曲線；fixed＝定點錄影（只用 start，停 seconds 秒）。其他的值會被拒絕（不會當成 mount）
  target=0,0,0     繞圈的目標點：右,上,前（公尺）、mark（記下的目標點）或 ahead:公尺（起點正前方）
  orbit_from=start 繞圈從記下的起點出發；mount＝從 Cam 鏡頭的位置
  orbit_sweep=90   繞幾度（正的從上方看順時針，最多 ±360）
  orbit_rise=0 orbit_widen=0   繞完升高幾公尺、半徑多幾公尺（負的＝下降、靠近）
  orbit_look=frame frame／center／fixed（也可以從選單切換）
  orbit_roll=keep  keep＝保持起點的側傾；數字＝繞完時的側傾（0＝收水平）
  繞圈的 FOV 從起點的 FOV 等比變到 起點÷zoom。
  curve=catmull    catmull＝經過每個關鍵點；bezier＝錨點和控制桿（4、7、10、13 或 16 點）
  curve_look=keys  keys／target／tangent（也可以從選單切換）；target 用上面的 target
  key1=…key16=     記下的曲線關鍵點（MSFS 回報的數字，不要手改）
  start= end=      記下的起點和終點（MSFS 回報的數字，不要手改）
  confirm_pos=0.01     讀回位置容差（公尺）
  confirm_deg=0.05     讀回角度容差（度）
  confirm_fov=0.0005   讀回 FOV 容差（弧度）
  confirm_wait=3000    每次送出後等讀回的毫秒
  confirm_tries=8      讀回沒到位時最多送幾次才中止

批次佇列（連續錄多段，段和段之間不再詢問）：
- 把每一段寫成 %LOCALAPPDATA%\Polaris Cam\motion\batch\queue\<工作編號>.ini
  （若設了 POLARIS_CAM_SETTINGS，則在那個資料夾旁的 motion\batch\queue）。
  檔名由小到大依序錄。[job] 寫 id、batch_id、label、attempt、skip_confirm_dialog。
  [motion] 只寫要改的鍵，名稱和單次的 [motion] 一樣；沒寫的鍵沿用 polaris-cam.ini，不會改到那份設定。
- 每一段也可以是繞圈（path=orbit）、曲線（path=curve）或定點（path=fixed，只要 start 和 seconds），上面 [motion] 的鍵都能寫
  （target、orbit_sweep、orbit_look、curve、curve_look、key1～key16 等），檢查方式和單次錄影一樣：
  path 寫錯、繞圈或曲線的設定讀不懂、需要的起點／目標點／關鍵點沒有，那一段就記為失敗，不會改成直線錄。
- 記下的點和它的 _world（start、end、target_mark）是一組：工作檔只寫了其中一個，另一個不會沿用 polaris-cam.ini 的。
- 工作檔只要寫了任何一個 key1～key16（或它的 _world），整條曲線就只用工作檔的關鍵點
  （寫 4 個就是 4 點曲線，不會混進 polaris-cam.ini 記的其他點）；一個都沒寫時，用視窗裡記下的關鍵點。
- 關鍵點要從 key1 連續寫：某個點讀不懂、中間跳號、或有 keyN_world 卻沒有 keyN，那一段就記為失敗（單次錄影也一樣），
  不會只錄前面幾個點。
- 標題列圖示選「運動控制：執行批次佇列（batch）」。只要有任何一段沒設 skip_confirm_dialog=1，
  整批開始前會問一次；之後不再跳窗。每段錄完先把鏡頭還給 MSFS，約等一秒再錄下一段。
- 進度在標題列（運動控制批次 2/5：錄影中 120 / 210）。再點一次同一個選單會停掉目前這段，並且不再錄後面的。
- 從選單開始的批次結束時，結果顯示在一個深色的「批次結束通知」小視窗（0.3.14f1 起，不再是要按確定才能繼續的訊息框）：
  按「確定」、Enter、Esc 或右上角關閉只關這個通知，不會關掉 Cam。通知開著時 Cam 照常運作，
  收到 batch\start.flag（例如 Discord 回「重錄」）或你再開始批次／Watch 時，通知會自動關掉並馬上開始錄。
- 每一段結束後，工作檔會到 batch\done，旁邊有 <工作編號>.result.json（成功、失敗或取消都有）。
  batch\stop.flag 存在，整批會停，還沒錄的留在 queue；畫格生成開著或偵測到 ChasePlane 會「熔斷」（見下）。
  「偵測到 ChasePlane」只算真的擋鏡頭的（程式在跑、exe.xml 開著，或套件在且 exe.xml 沒停用）；
  exe.xml 已停用、或 exe.xml 項目指的程式已不在的殘留，不會讓整批停，失敗原因也不會把它說成 ChasePlane。
  failed-*.json 裡 chaseplane 是「有沒有擋」，chaseplane_seen 是「有沒有看到痕跡（含殘留）」。
- 每段從 queue 拿出來之前會先看三件事；有一件不對，就「等」而不是失敗，工作留在 queue，每秒再看一次：
  Windows 已鎖定 → 暫停（paused_locked；Cam 開啟時就已經鎖定也看得出來），解鎖後先確認 MSFS 交得出鏡頭再續錄（見下）；
  MSFS 不在、或 MSFS 裡的 Polaris Cam 沒回應 → 等 MSFS（waiting_msfs），MSFS 回來穩定 5 秒後自動續錄，
  等超過 2 小時就停止批次；
  MSFS 視窗被最小化、被系統隱藏或畫面大小為 0 → 暫停（paused_minimized；Cam 只讀視窗狀態，不會幫你還原或動
  MSFS 的視窗，也不會向 MSFS 要鏡頭），請自己把 MSFS 視窗還原，還原 2 秒後自動續錄。
  錄影中遇到這些狀況（MSFS 關掉、視窗最小化或消失），這一段會馬上停下、把鏡頭還給 MSFS，
  先記為失敗（done 裡有 result.json），之後才進入等待；不會從半途接著錄。
- Windows 鎖定（0.3.14 起）：錄到一半時鎖定，這一段會馬上停下、把鏡頭還給 MSFS，工作檔從 batch\running
  搬回 batch\queue（不寫 result.json、不算失敗、不用掉自動重錄），暫停等解鎖，之後從頭重錄這一段。
  鎖定時 MSFS 會開暫停／ESC 選單並收回鏡頭，解鎖後通常還停在那裡：這時 Cam 進入 paused_menu，
  大約每 12 秒輕輕問一次 MSFS 交不交得出鏡頭（不給姿勢、不寫檔、不跳視窗），拿到而且 10 秒沒被收回
  才算回到飛行畫面，把鏡頭還回去後從頭重錄。停在選單超過 20 秒會寫告警
  （0.3.14f1 起，已經拿到鏡頭、正在確認那 10 秒時不寫；確認中鏡頭又被收回，下一次檢查時才補寫）：
  「Windows 解鎖後 MSFS 仍停在暫停／ESC 選單，請在 MSFS 按「繼續」回到飛行畫面，回到後會自動從頭續錄這一段。」
  回到後再寫一則恢復（resumed）；等超過 2 小時就停止批次（queue 原封不動）。
  視窗還原或 MSFS 回來後的第一段如果因為鏡頭拿不到（game_controlled、acquire_timeout）而失敗，
  也一樣退回 queue、進 paused_menu（中間有一段錄成之前最多 6 次）。單次的「運動控制測試」照舊立刻報錯。
  MSFS 關掉（sim_quit）時，同一個 MSFS 還在關閉中不算回來；要等它真的結束、或新開的 MSFS 出現，才開始算那 5 秒。
- 「MSFS 回來」只代表 MSFS 裡的 Polaris Cam 已經載入、有回應，MSFS 可能還停在主選單（有沒有進到飛行畫面是
  Level 3 才會判斷的）。所以等 MSFS 之後的第一段，如果因為 MSFS 又不見了（bridge_gone、sim_quit）而失敗
  （鏡頭拿不到的 game_controlled、acquire_timeout 從 0.3.14 起改成上面的 paused_menu）：
  結果照寫，但不算入連續失敗，改成再等 15 秒重試，
  最多 6 次（中間有一段成功就重新算）；超過之後就照一般失敗計算，連續 3 段一樣會熔斷。
  第一段如果是工作檔錯誤、畫格生成、ChasePlane、磁碟不足、編碼失敗等，照常計算或熔斷。
- 熔斷（寫入 batch\stop.flag、不再拿新的工作、標題和心跳顯示 halted）：
  輸出資料夾所在的磁碟剩不到 15 GB（disk_low）、偵測到 ChasePlane 等鏡頭外掛（addon_blocked）、
  畫格生成開著（frame_generation）、結果檔寫不進 batch\done，這幾種馬上熔斷；
  其他失敗連續 3 段也會熔斷（中間有一段成功就重新算，取消不算）。處理好之後刪掉 stop.flag 再開始。
- result.json 和 failed-*.json 都有 failure_kind（成功時是 null），程式判斷請用它，不要比對文字。
- 批次或錄影進行中，Cam 會讓 Windows 不關螢幕、不睡眠；結束、取消或關掉視窗就還原。
- batch\viewer.heartbeat.json 是 Cam 的心跳（批次中約每 2 秒更新，結束或關窗時寫 idle，熔斷後是 halted；
  idle 和 halted 時不會再更新 updated_at，這是正常的）。
  state 會是 idle、starting、recording、cooldown、stopping、standby（常駐待命）、waiting_msfs、
  paused_minimized、paused_locked、paused_menu（0.3.14，MSFS 停在選單）、halted、
  dialog（0.3.14f1：沒在跑批次，但 Cam 自己的確認或訊息視窗開著；關掉後馬上改回 idle）。
- 批次進行中再放進 batch\queue 的工作（例如重錄）會接著錄，標題列的總段數會跟著變。
- 工作編號只能用英數字開頭，之後只有英數字、點、底線、連字號（最多 120 字，不能有 ..）。
  工作檔要是 UTF-8、有 [job] 區段且每行都是 key=value，否則直接記為失敗放到 done，不會用預設值開錄。
- 全部都設 skip_confirm_dialog=1 但找不到 MSFS 的 UserCfg.opt 時，仍會先問一次畫格生成是否已關。
- 錄影中關掉視窗：這一段會取消、鏡頭還給 MSFS，result.json 記為 cancelled。
  上次當機留在 batch\running 的工作，下次開始批次時會先收尾成 cancelled。
- 結果檔寫不進 batch\done 時，整批會停下並說明原因。
- 單次的「運動控制測試（錄一段運鏡）」用法不變。

無人值守（沒有人在電腦前也能跑）：
- polaris-cam.exe --batch：錄完 queue 裡現在的和跑的時候新加進來的工作就結束（視窗留著）。
- polaris-cam.exe --watch：常駐等待（Watch）。queue 空了也不結束，待命（standby），之後放進來的工作
  （例如 Discord 的「重錄」）會自動接著錄；寫入 batch\stop.flag 或再點選單才停。
- Cam 已經開著時再用 --batch／--watch 啟動：會通知開著的那個視窗開始，自己馬上結束，
  不會把 Cam 視窗拉到最前面（不帶參數啟動仍和以前一樣把 Cam 視窗叫出來）。
- batch\start.flag：Cam 閒著時每秒看一次（Cam 自己的確認或訊息視窗開著時先不看，關掉後才開始；
  批次結束通知不算，開著時照常開始並把通知關掉）。內容寫 watch 就是常駐等待，寫 batch 或空白就是跑一批。
  Cam 會先刪掉它再開始（同一個旗標不會開兩次）；batch\stop.flag 還在時不會動它。
  請先寫成 .tmp 再改名成 start.flag，而且要在工作檔都放進 queue 之後才寫
  （寫 batch 但 queue 是空的，旗標會被用掉，只在 log 留一行，不會告警）。
- batch\stop.flag 還在時用 --batch／--watch 啟動：不會開始，同一個 stop.flag 只寫一次 batch_stopped 告警
  （排程每幾分鐘重試也不會洗版；記在 batch\stop.flag.alerted）。
- 從選單開始批次或 Watch 時，batch\stop.flag 還在會先提醒你刪掉它，不會先跳確認視窗。
- 手動批次的確認視窗開著時收到 --watch：按「是」開始後這一批直接改成 Watch，不會等它結束後再自己開一個。
- 標題列圖示的「運動控制：常駐等待批次佇列（Watch）」：開始前問一次，之後全程不再跳窗；
  跑的時候選單上會打勾，再點一次就停止待命並取消正在錄的那段。
  一般批次正在跑時點它，不跳視窗，直接把這一批改成 Watch（和 --watch 一樣）。
- 用以上方式開始的批次不會跳出任何視窗（連結束摘要也沒有，寫在 polaris-cam.log）。
  找不到 MSFS 的 UserCfg.opt 時不再詢問，改寫告警後繼續；畫格生成開著或偵測到 ChasePlane 一樣拒絕開錄並熔斷。
- 需要人處理的事會寫成 batch\alerts\<時間>-<序號>-<種類>.alert.json（UTF-8）：
  開始等 MSFS／視窗最小化暫停／鎖定暫停／MSFS 停在選單暫停（paused_menu，停 20 秒才寫）
  （同一種只寫一次，恢復、換成別種或過 30 分鐘才再寫）、
  恢復（resumed）、熔斷（halted）、無人值守批次有失敗或非預期停止（batch_stopped）、找不到 UserCfg.opt（usercfg_missing）。
  錄影失敗後的等待，只有 queue 裡確實還有工作時才寫告警；MSFS 主選單那種 15 秒重試只寫 log。
  Cam 從不刪告警檔，檔名排序就是時間順序；batch_run.py watch 會把它們轉成 MIRAI 通知，再搬到 batch\alerts\processed。
  欄位說明見原始碼的 tools/polaris-cam/analysis/MIRAI_CONTRACT.md。
- 無人值守時請一直開著原始碼的 python tools/polaris-cam/analysis/batch_run.py watch，它每幾秒會：
  分析錄好的每一段、把結果和告警寫成 MIRAI 通知；
  看門狗：Cam 被關掉、當掉或失聯而留在 batch\running 的工作，收尾成失敗（viewer_gone）；
  MSFS／視窗／鎖定／Cam 失聯這類「不是工作本身」的第 1 次失敗自動重錄一次（不要就加 --no-auto-retry），
  第 2 次還失敗就不再自動重錄；連續 3 段失敗或磁碟不足、ChasePlane、畫格生成時也寫 batch\stop.flag 停批。
  非 Watch 批次的最後一段剛錄完就被自動重錄時，會寫出 batch\start.flag，由 Cam 閒下來時自動接續錄完；
  只在 Cam 還開著、正在收尾或剛閒下來，而且 queue 只剩這一筆重錄時才寫。Cam 還在錄、在等待或暫停、
  Watch 待命、已關掉，或 queue 還有別的工作（例如剛按了取消）時不寫；這筆重錄錄過了、被取消或移走、
  按了 stop，或 Cam 關掉時，watch 會把自己寫的 start.flag 收回（內容是 watch 或你自己寫的不動）。
  Discord 回「重錄」（0.3.14 起）：Cam 開著而且閒著或正在收尾、沒有 stop.flag 也還沒有 start.flag 時，
  會直接寫 batch\start.flag 讓 Cam 自己開始錄（queue 裡有別的工作也一起錄）；沒寫時回覆會說為什麼。
  Cam 開著確認或訊息視窗時（心跳是 dialog，0.3.14f1）不寫，回覆會請你關掉視窗後再回一次「重錄」，
  或回電腦按「執行批次佇列」。
  這個 start.flag 不會被 watch 收回。
  MSFS 回來後那幾次退避（sim_quit、bridge_gone、acquire_timeout、game_controlled）由 Cam 自己計數，
  watch 不把它們算進「連續 3 段失敗」；刪掉 stop.flag（或 batch_run.py stop --clear）後失敗次數從 0 重算。
  一段在 batch\running 超過 600 秒會被收尾，但 Cam 心跳正常、正在錄這一段時放寬到 3600 秒。
- MIRAI 沒開時通知不會遺失：留在 batch\mirai\outbox（notified 是 false），總表的「通知狀態」顯示「通知未送達」，
  MIRAI 上線後自動補送。總表每一列只算那個鏡頭每次錄影的工作通知；Cam 的告警是另外的「系統告警」，
  表格上方分開列出。
- taxi-cam.exe 要常駐（見「一、第一次使用」第 3 步，不要用 --background），MSFS 關掉重開後 Cam 才等得到它回來。
- 一鍵 5 段測試：原始碼的 tools/polaris-cam/analysis/smoke_batch.py 會用你在 MSFS 記下的起點、終點、目標點、
  曲線關鍵點，一次排好 5 段（直線、繞圈 frame／center／fixed、曲線），錄完產生總表
  （%LOCALAPPDATA%\Polaris Cam\motion\batch\reports\<批次編號>.summary.md）。
  它只讀 polaris-cam.ini，不會改它。步驟見 tools/polaris-cam/analysis/ONE_CLICK_BATCH_GUIDE.txt。

限制：
- 不是即時錄影：每個位置都等畫面穩定才擷取一張，所以場景裡自己會動的東西（雲、車、人、旗子）
  在影片裡會比實際快，也不會有動態模糊。飛機要停著。
- 用的是 MSFS SDK 標示為 beta 的 Camera API，模擬器更新後可能要改。
- 錄影時 MSFS 的鏡頭被 Polaris Cam 接管，結束（或 polaris-cam.exe 關掉）後還回去。


授權
----
Polaris Cam 是 Taxi Cam 1.4.2 的修改版。
Taxi Cam：Copyright (C) 2026 Robert Thomson，https://github.com/rthoms334/taxi-cam ，GPL-3.0-only。
修改的部分（直播模式、polaris-cam.exe）：Copyright (C) 2026 Polaris，同樣以 GPL-3.0-only 釋出。
修改日期與內容見原始碼的 README。完整原始碼：
  https://github.com/KOZ8738/home/tree/@COMMIT@/tools/polaris-cam
授權全文見 LICENSE.txt，第三方元件見 THIRD_PARTY_NOTICES.txt。本程式不附任何擔保。
