# MIKU 需求與回歸清單

使用者要過的每一個行為都列在這裡。**任何改動在推上 main、裝到 Windows / Mac 之前，都要對照這份清單**，
確定沒有把以前做好的東西弄壞。使用者提出新需求時，在對應的區塊加一行（含日期）。

- 平台：`W` = Windows，`M` = Mac，`W+M` = 兩邊都要（預設）。
- 驗證：`auto:<種類>` = `tools/regress.sh` 會自動抓（ui-sweep 的 check.js 種類、guards、diff）；`manual` = 要在實機上看。
- 來源：commit 或需求日期。找不到原始需求時以 commit 為準。

一鍵檢查：`tools/regress.sh [舊版 commit，預設 origin/main]`（說明在本文件最後）。

---

## 1. 播放列（底部）

| ID | 必須成立 | 平台 | 驗證 | 來源 |
|---|---|---|---|---|
| BAR-1 | 播放鍵的三角形在按鈕中間（視覺上），暫停的兩條也在同一個位置，**修三角形不能動到暫停鍵** | W+M | auto:center + diff（要看 paused / nppaused 兩頁） | fe6f175, f6953e7, d369b53 (11-26) |
| BAR-2 | 點播放列上標題旁的空白處打開正在播放頁；只有點到標題 / 演出者文字才跳專輯 / 演出者頁 | W+M | auto:hit | fe6f175 |
| BAR-3 | 有空間時一定顯示歌名；MoodWave 頻道條滑入後歌名不會消失 | W+M | auto:squeeze, blank | d545e9a, edfb2cd |
| BAR-4 | 同一首歌重畫時，歌名不重播進場動畫（不閃） | W+M | auto:blank | edfb2cd |
| BAR-5 | 點播放列上的 MoodWave 頻道條，直接開正在播放頁 | W+M | manual | ec14c6c (10-24) |
| BAR-6 | 從全螢幕正在播放頁點播放列的標題 / 演出者，會離開全螢幕並打開該頁 | W+M | manual | b5b0214 |
| BAR-7 | 輸出裝置名稱與訊號標籤的字不被裁掉上下緣 | W+M | auto:half | 3c82961 |
| BAR-8 | 訊號標籤（Hi-Res / DSD / 升頻 / DSP / 有損）在 MoodWave 下保持原本顏色，看得出格式 | W+M | manual | c2e97e9 (10-23) |
| BAR-9 | 拖動進度條：放開後停在點的位置，直到引擎回報（最多 9 秒），不跳回去 | W+M | manual | 015cff2 |
| BAR-10 | 進度條時間提示在播放鍵上方、看得清楚（玻璃主題也一樣） | W+M | manual | 92deae8, ceba1a1 |
| BAR-11 | 封面 hover 放大後縮回，沒有最後往旁邊跳一下（11-28 再次回報：175% 縮放下移開約 1 秒後封面往左跳 1 個實體像素。封面沒對齊前剛好落在半個像素上，每次重新量測四捨五入的方向不同；已在整數像素上的封面現在保留原本的微調，不再重算） | W+M | auto:guard `bar-art-keep` + manual（100–200% 縮放下滑鼠移到播放列封面再移開，停 2 秒看有沒有再動）；量測：6 個主題 × 5 種縮放 × 3 種視窗寬度，移入移出 3 次後位置不變（舊版 27 組有 20 組會跳） | 0bb6480；11-28 |
| BAR-12 | 隨機播放的圖示是重畫過的那一版 | W+M | auto:diff | 9d3b410 |
| BAR-13 | 播 MoodWave 頻道時換到字型不同的主題或改文字大小，播放列的頻道名稱不壓到旁邊的 👍 / 👎 | W+M | auto:guard `bar-band-refit` + manual | MoodWave 0a062f7 (11-25)；11-26 重建時 submodule 指在 e48b10a 而少了它，11-28 補回 |

## 2. 正在播放頁（全螢幕）

| ID | 必須成立 | 平台 | 驗證 | 來源 |
|---|---|---|---|---|
| NP-1 | 雙擊封面加入最愛：愛心出現在封面中央、正立，從封面擴散出兩圈淡淡的水波，到視窗邊 | W+M | manual | 6eb0207…3d6b7d1 (10-26) |
| NP-2 | 雙擊已是最愛的封面：移出最愛，愛心裂成兩半、停約半秒再落下變灰，全程約 2 秒 | W+M | manual | f16f2dc, 731e0e8, ff9f850, cb72636 |
| NP-3 | **MoodWave 電台或頻道（如「早晨」）播放中，在封面上左右滑 = 👍 / 👎**（Windows 滑鼠拖曳、Mac 觸控板雙指左右滑都要能用；頻道的票與輪盤旁的 👍 / 👎 相同） | W+M | auto:guard `mac-np-swipe` + `np-swipe-ch`（Extensions/MoodWave 須含頻道投票 coverVote，submodule 不可指回沒有它的版本）+ manual（Mac 觸控板，頻道播放中） | ec9bd54, 1732fea；MoodWave 0e96f14/e48b10a（submodule 現指 0a062f7）；11-26 Mac 消失：Mac 安裝檔用了沒有頻道投票的 MoodWave 5e7ec4b，回歸 |
| NP-4 | Mac：在正在播放頁雙指上滑把播放列拉上來、下滑放下 / 關閉；在歌詞上下滑仍是捲歌詞 | M | manual | 1732fea, mac-navigation.js |
| NP-5 | Windows：在正在播放頁滾輪可以升 / 降播放列；全螢幕下捲動可叫出控制 | W | manual | c1cbcf5 |
| NP-6 | 右上角歌詞按鈕打開 5 秒後淡出，滑到上方再出現 | W+M | manual | a590640 (11-12) |
| NP-7 | 歌詞翻譯按鈕顯示開 / 關狀態；翻譯展開收合是動畫，不重畫 | W+M | manual | d002b20, 1ed7e4b |
| NP-8 | 換歌時不殘留上一張專輯的封面 | W+M | manual | 1cb9a6d |
| NP-9 | 「歌詞時間」那列在每個主題都在歌詞下方自己的一條，不疊在別的東西上 | W+M | auto:overlap | eb1c933 |
| NP-10 | 播放頁的資訊、貼紙、歌詞彼此不重疊；按鈕不互碰；歌詞離播放器至少 8px | W+M | auto:overlap, touch | c9c3577 |
| NP-11 | 海報主題 NOW PLAYING 貼紙：在右上角順時針傾斜，跑到左上角時逆時針 | W+M | auto:tilt | 340ca13 |
| NP-12 | MoodWave 頻道模式下，播放頁用該主題的夜間配色（深底白字），字型仍是主題自己的 | W+M | auto:font | c5a51e1, 7903c28 |
| NP-13 | **打開正在播放頁時，封面一次就到最終大小**（任何主題、任何視窗大小 / 比例，不是先大再小、縮放好幾次）；封面仍不疊到歌詞、標題、資訊、進度列、按鈕 | W+M | auto:guard `np-fit-settled` + overlap；manual：縮放視窗後關掉再打開播放頁 | fit.js（11-27） |
| NP-13 | MoodWave 轉盤上的頻道名稱完整，不被「…」截斷（終端機等寬字也一樣） | W+M | auto:short | 6283d15 |
| NP-14 | 碎裂 / 資料流動畫播放時再點一下畫面可以取消 | W+M | manual | b54ec6d (10-24) |
| NP-15 | 窄視窗時 MoodWave 的滑動提示不蓋到封面 | W+M | manual | 1ed8ab5 |
| NP-16 | MoodWave 封面兩側的 👎 / 👍 滑動提示不壓到主題自己畫的框（例如終端機主題歌詞螢幕的外框） | W+M | auto:guard `np-hint-frame` + manual | MoodWave 0200732 (11-25)；11-26 重建時 submodule 指在 e48b10a 而少了它，11-28 補回 |
| NP-17 | 播放頁背景不再有東西在轉（使用者回報「背景後面有三角形在轉」）：模糊封面的第二層（.np-bg .layer.b）原本 38 秒轉一圈，圖片改成事先模糊好之後邊緣變銳利，四個角就掃出會轉的三角形。現在這層固定不動（玻璃、霓虹、黑膠、木質、未來夜間，以及 MoodWave 頻道模式），亮度與顏色照舊；輕量化的「關閉動態背景」在這些主題不再列出 | W+M | auto:guard `np-bg-still` | 11-28 |
| NP-18 | **正在播放頁用滑鼠 / 觸控板按住拖動**：歌詞區外往下拖，整頁跟著往下，放開時超過約 18% 視窗高（至少 110px）或快速往下甩就關閉，否則彈回；播放列浮起時往下拖是先把播放列收下去。往上拖把底部播放列拉起來（跟 Windows 滾輪、Mac 雙指上滑同一個 BarPeek），放開時拉過 40% 或往上甩就停在上面，否則縮回。左右拖仍是封面 MoodWave 投票；沒移動的按一下仍是點擊，拖完不會誤觸 | W+M | auto:guard `npdrag-W` / `npdrag-M` + manual（拖封面、拖空白處、播放列浮起時下拖） | npdrag.js（11-29） |

## 3. 歌詞

| ID | 必須成立 | 平台 | 驗證 | 來源 |
|---|---|---|---|---|
| LY-1 | 換行時歌詞不上下跳、不閃 | W+M | manual | 70d1d70 (11-17), ac5e6db |
| LY-2 | 手動捲歌詞停在第一 / 最後一行（在淡出邊緣），停手後自己回到目前那句 | W+M | manual | 1047958, 49e98f2 |
| LY-3 | 一句歌詞不會只剩一個字單獨一行；無時間軸的歌詞不留單一短字一行 | W+M | auto:orphan | 8087f66, 9ea0829 |
| LY-4 | 捲出上緣的歌詞整句一起離開（終端機、普普卡片），不留半句 | W+M | auto:half | 9ea0829, d6dafa9 |
| LY-5 | 歌詞行內的 `[mm:ss.xx]` 逐字時間要被讀成時間軸，不能當文字顯示 | W+M | manual（用含逐字時間的 LRC） | 5f62e44 (11-26) |
| LY-10 | 終端機：歌曲開始前閃的方塊游標，就在第一句歌詞出現的位置（同一行高度、同一個起點），不能一上一下 | W+M | manual（終端機日 / 夜，前奏較長的歌） | 8caed68 (11-26) |
| LY-6 | 可以匯入 .lrc 檔，之後固定用那份 | W+M | manual | 2640e51 |
| LY-7 | 終端機主題歌曲開始時第一行是亮的；舊行淡出 | W+M | manual | dac3f42, edfb2cd |
| LY-8 | 黑膠主題歌詞沿唱片弧線排列，唱片逆時針轉 | W+M | auto:diff | a54ac6d, d811a52 |
| LY-9 | 每個主題的歌詞都讀得清楚 | W+M | auto:faint | 0673ea3 |
| LY-11 | **歌詞可以用滑鼠 / 觸控板按住上下拖動**（同滾輪：跟著指標、不加緩動、停在第一 / 最後一行）；拖動中不自動跟隨，放開 2.6 秒後回到目前那句；點一下歌詞仍跳到那句，拖完放開不會跳；拉到第一行還往下拖就變成整頁下拉關閉（NP-18）。無時間軸的純文字歌詞照舊可選字、原生捲動 | W+M | manual | npdrag.js（11-29） |

## 4. 主題（15 個以上，每個都有日 / 夜）

| ID | 必須成立 | 平台 | 驗證 | 來源 |
|---|---|---|---|---|
| TH-1 | 每個主題 × 日 / 夜 × 每頁 × 每個視窗大小：沒有被裁掉的按鈕、半行字、橫向截斷、重疊、跑出畫面 | W+M | auto:clip, half, hcut, overlap, offscreen | c9c3577 起 |
| TH-2 | 文字對比至少 2.05:1 | W+M | auto:faint | ui-sweep contrast.js |
| TH-3 | 和紙、未來回到使用者選的「先前版本」設計，不要再改回去 | W+M | auto:diff | 0c22d2d, c38b9b5 (11-24) |
| TH-4 | 主題選擇器：左邊一張大預覽、右邊名稱列表 | W+M | manual | 8539ad0 |
| TH-5 | 只載入目前主題的 CSS | W+M | manual | ba98a83 |
| TH-6 | 輕量模式：只顯示目前主題自己的特效選項 | W+M | manual | 89bf547 |
| TH-12 | 輕量化頁面：每個主題列出自己的一份選項（共用選項在不起作用的主題隱藏、在作用不同的主題改寫說明；換主題時清單立即更新）；新增黃金「拿掉背景光芒」「簡化歌曲列的金條」、終端機「拿掉整頁的掃描線紋」，海報「底片顆粒」整層拿掉顆粒與暗角。**輕量化關閉時所有主題外觀完全不變** | W+M | manual + auto:diff（輕量化關閉的畫面無差異） | 11-28 |
| TH-13 | 電腦較弱（兩核以下，或開啟後量到每秒不到約 30 格）且從沒動過輕量化開關時，提示一次「開啟輕量化」，只提示、不會自己開 | W+M | manual | 11-28 |
| TH-14 | 主題的常駐動畫不能讓整個視窗每格重畫（使用者回報更新後變慢）：金色的旋轉光芒（gd2-rays）與終端機的方塊游標（tm-cur-blink）由 IdleFx 每秒走 24 步；正在播放頁蓋住曲庫時，曲庫後面的光芒停住；海報的 ps-weave / ps-grain 最後一格要寫出來（少了它兩層動畫會互相重啟，背景每格重畫）。外觀不變 | W+M | auto:guard perf-rays-step, perf-rays-covered, perf-weave-end, theme-boot-v（開機時載入的主題樣式也帶 MIKU_THEME_V，改過的主題檔才不會被舊快取蓋掉）；量測：無 GPU 的 Chrome 下金色首頁每秒整頁重畫 124 → 54 次，海報正在播放 77 → 28 次 | 11-28 |
| TH-15 | 玻璃主題後面的畫面（封面模糊圖，#theme-bg .art）與每個主題的播放頁背景，換專輯、換主題、換日夜時都是交叉淡化，不能突然變（使用者回報「點到玻璃主題、點不同專輯後面的畫面都會突變，很躁」）：新圖先在背後模糊好才換上，舊圖留在下面當殘影（.ghost）等新圖淡入；不能先顯示清晰封面再換成模糊圖，也不能用 background-image 的 transition。換主題時背景跟頁面一起在 0.45 秒內到位 | W+M | auto:guard `bg-crossfade`, `bg-ghost`, `glass-art-fade` + manual（玻璃主題連續播不同專輯、從別的主題切到玻璃）；量測（無 GPU 的 Chrome，逐格比對）：玻璃換專輯最大單格變化 12.9 → 2.5（曲庫）、17.7 → 3.1（播放頁）；換一次專輯的繪製 3.7 s → 1.1 s，CPU 慢 6 倍時主執行緒最長停頓 134 → 70 ms | 11-28 |
| TH-16 | 金色主題的 26 顆閃光（fx-gold.js Glints）不能讓頁面每格都重算：每顆閃光是一個動畫（等待、閃一下、再等待到下一個半秒），結束的閃光每半秒一起重新開始，不用各自的 finish 事件和 delay。閃光的大小、旋轉、長度、明暗曲線與每分鐘的數量都和原本一樣（曲線與舊寫法的差異小於萬分之一） | W+M | auto:guard `perf-glint-round`；量測（無 GPU 的 Chrome）：空白頁上 26 顆閃光每秒樣式重算 48 → 8 次；平均同時可見 6.6 → 7.1 顆、每秒 12.4 → 13.1 次（隨機範圍內） | 11-28 |
| TH-17 | 玻璃主題的曲目表頭（.thead，「# 標題」那一列）平常不能有毛玻璃：它的模糊疊在 #main 的面板裡，後面只要有漸層或陰影（例如封面的陰影），表頭那一條就會變成上緣一刀切的色帶（使用者回報「這看起來有點明顯」）。毛玻璃只在表頭黏在頂端、曲目從底下滑過時才出現（scroll-state(stuck: top)，放在 .thead::before，淡入 0.18 秒）；黏住時的樣子和原本一樣。不支援 scroll-state 的引擎維持原本寫法 | W+M | auto:guard `glass-thead-stuck`；量測（Chrome，表頭後面放一塊柔邊陰影）：表頭上緣的亮度落差 日間 26 階、夜間 4 階 → 0（上下連續）；黏住時新舊畫面相同。manual:玻璃主題開一張專輯，表頭那一列和上下的背景連成一片；往下捲，表頭黏住後底下的曲目被霧化 | 11-29 |
| TH-7 | 頁面標題前的主題符號（終端機的 `$`）對齊標題中線，MoodWave 標題也一樣 | W+M | auto:align | 1aa6d3e |
| TH-8 | 程式庫頁角落的主題裝飾（和紙月亮、霓虹線條）不碰到標題列按鈕或搜尋列 | W+M | auto:overlap | 49ca16f, b5d94e1 |
| TH-9 | 沒有「undefined」「NaN」等未填值顯示（設定 > 音訊的緩衝大小） | W+M | auto:junk | b5e4545 |
| TH-10 | 黑膠的唱盤在專輯名稱很長時讓位，名稱不被截 | W+M | auto:short | dac3f42 |
| TH-11 | 收合側邊欄時 logo 在邊界內；金色選取寶石不跑出畫面 | W+M | auto:clip | ac32a45 |

## 5. 側邊欄、頁面、捲動

| ID | 必須成立 | 平台 | 驗證 | 來源 |
|---|---|---|---|---|
| UI-1 | 矮視窗時「設定」固定在側邊欄底部，不用捲就看得到；捲動時沒有一列疊到設定後面 | W+M | auto:offscreen, overlap | 340ca13 |
| UI-2 | 用滑鼠拖曳可以捲動頁面、清單、首頁橫列，放開有慣性，慢甩很快停 | W+M | auto:guard `dragscroll` + manual | 38dbf08, 5409650, 8c88c52 |
| UI-3 | 首頁橫列拖 / 滑時不會吸附到卡片 | W+M | manual | ffb68c9 |
| UI-4 | Mac：雙指滑動返回上一頁不會被吃掉 | M | manual | b941351 (11-24) |
| UI-5 | 專輯頁一律從最上面打開 | W+M | manual | 65ba54b |
| UI-6 | 專輯頁工具列：窄視窗時換到標題下方、整排在視窗內；寬時在標題右邊 | W+M | auto:clip | b5e4545 |
| UI-7 | 專輯大標題不裁掉下緣、不擠到演出者 | W+M | auto:half | ec7a8ed |
| UI-8 | 所有分段控制、開關、格狀切換都有動畫 | W+M | manual | 0c28143 |
| UI-9 | 選單：點選項靠下緣也有反應 | W+M | manual | 1a8e6be |
| UI-10 | 曲目清單播放中圖示、hover 播放鍵、金色硬幣皇冠都對齊編號 | W+M | auto:center | 07d74d7, f6953e7 |
| UI-11 | 封面確認按鈕在窄欄裡完整 | W+M | auto:clip | 7903c28 |
| UI-12 | MoodWave Smart Playlist 卡可點、無底線 | W+M | manual | 10-22 |
| UI-13 | 背景工作（寫標籤 / 封面、轉檔、批次搜尋）在側邊欄顯示進度卡，關掉對話框也繼續 | W+M | manual | b4a2c91 |
| UI-14 | 專輯頁的專輯名稱、演出者、曲名（與曲目演出者）可用滑鼠拖曳反白，Ctrl+C / ⌘C 或右鍵「複製」；再點一下反白的字直接用 MIKU 搜尋（右鍵也有「搜尋」）。點列、雙擊播放、從字旁空白處拖曳捲動、點演出者連結都照舊；拖曳反白不會打開演出者頁 | W+M | auto:guard `textpick` + manual（拖曳反白標題 → 點一下 → 搜尋頁；雙擊曲名仍播放、不留反白） | 11-29 |

## 6. 曲庫、搜尋

| ID | 必須成立 | 平台 | 驗證 | 來源 |
|---|---|---|---|---|
| LIB-1 | 用羅馬拼音、假名、漢字混拼音（「小sa」）搜得到日文名 | W+M | auto:guard `search-ja` + manual | 11e1154, c205528, 3efea51 |
| LIB-2 | 演出者用 、 ， 分開成各自的頁面；同一人的名字變體合併成一頁（月村手毬） | W+M | manual | e663ccd, 40e7597 |
| LIB-3 | 專輯可拖進演出者頁的「專輯」 | W+M | manual | 151c9c3, cadd2de |
| LIB-4 | 多碟（[Disc 1] / 子資料夾不同專輯演出者）合併成一張專輯 | W+M | manual | 14ca35c, 5b93143 |
| LIB-5 | 專輯可依資料夾排序 | W+M | manual | 51b9c7b |
| LIB-6 | 專輯格不顯示已被替換的舊封面 | W+M | manual | 6b9a4e8 |
| LIB-7 | 專輯版本切換時選中的版本有標示 | W+M | manual | 164456e |
| LIB-8 | 標籤編輯寫入的內容 foobar2000 讀起來一樣；保留 RIFF INFO | W+M | manual | aeb0b53, b76afac |
| LIB-9 | 播放清單匯入 m3u / m3u8 / pls / xspf / fpl 等 20+ 格式，用實際檔案位置、寬鬆比對；匯出 m3u8 | W+M | manual | cfd7ff4, 8b1778d |

## 7. 遠端音樂庫、手機

| ID | 必須成立 | 平台 | 驗證 | 來源 |
|---|---|---|---|---|
| RM-1 | 任一台 MIKU 可播另一台的曲庫，邊下載邊播，斷線會重連不直接結束 | W+M | manual | 33f1053, 121b523, 8613d0c |
| RM-2 | 本地 / 遠端切換時（雙向）正在播放的資訊保留；切回本地後下一首遠端歌也保留 | W+M | manual | 2da4bee, bb10be1 |
| RM-3 | 本地 / 遠端開關文字置中，離線狀態是按鈕邊緣的小燈 | W+M | manual | a0b8e00 |
| RM-4 | 離線下載清單可收合，可排除專輯，可選存放資料夾 | W+M | manual | 4414049, aaac0a0 |
| RM-5 | 手機遙控可在手機上聽，也可透過 Tailscale 在外面聽 | W+M | manual | 8455bb3 |
| RM-6 | 啟動不能因為遠端音樂庫或曲庫變大而變慢（使用者回報更新後變慢）：Mac 啟動時照舊讀另一台電腦存下來的清單，但給頁面看的合併清單（幾 MB）等頁面要才寫出來，不在每次啟動、每次重新整理時寫；曲庫建立時同一張專輯的標題只處理一次。**頁面拿到的 library.json、遠端開關的燈號與時序完全不變**（延後讀清單、延後連線都試過並撤回：已配對的使用者啟動時會先看到離線燈號） | W+M（曲庫）；M（遠端清單） | auto:guard `perf-remote-merged`, `perf-split-cache` + manual（開啟遠端後曲庫與封面照舊） | 11-28 |

## 8. 音訊、平台

| ID | 必須成立 | 平台 | 驗證 | 來源 |
|---|---|---|---|---|
| AU-1 | Mac：選獨佔時內建喇叭仍用共享模式播放 | M | manual | 0f2ca55 |
| AU-2 | Mac：在獨佔裝置上調音量時詢問是否切成共享（不要直接改硬體音量，那版已撤回） | M | manual | e7c2e88, 41d5bba |
| AU-3 | Bit-perfect 按鈕看起來是按鈕，文字是一般文字色 | W+M | manual | bc51023, e86ce69 |
| AU-4 | 長時間播放不變卡（記憶體 / CPU 平穩） | W+M | manual（soak） | e1a92d6 (11-19) |
| AU-5 | 緩衝大小可到 200 ms | W+M | manual | cb51b58 |
| AU-6 | **鍵盤的播放 / 暫停、下一首、上一首鍵控制 MIKU**：剛開 App 還沒播、暫停很久、換播放核心（Daphne）後都要有效；MIKU 在背景也有效。Mac 第一次會要求「輔助使用」權限 | W+M | auto:guard `media-keys-*` + manual（按三個鍵） | 11-26 使用者回報無效 |

## 9. 流程規則（每次改動都要）

| ID | 必須成立 |
|---|---|
| FLOW-1 | 每個修正 / 功能 Windows 和 Mac 都要做，除非問題真的只在一邊（要明講）。 |
| FLOW-2 | 改 `windows/wwwroot` 後一定跑 `python3 mac/build/sync_wwwroot.py`，Mac 那份一起 commit（`tools/regress.sh` 會檢查）。 |
| FLOW-3 | 推上 main 後同步更新 Windows（Remote Control 在使用者 PC 上 build）和 Mac（建 pkg、打開安裝程式讓使用者按）。 |
| FLOW-4 | 修一個地方前先跑 diff：只有想改的東西在畫面上變了（例如修三角形不能動到暫停鍵）。 |
| FLOW-5 | 使用者說「以前可以」就是回歸：找出哪個 commit 拿掉的，修回來，並在這份清單加一條自動檢查。 |
| FLOW-6 | `Extensions/` 底下的改動（MoodWave 等）只推到 fork 分支、或只把檔案寫進安裝目錄，都不算完成：同一次要把 MIKU-Player 的 submodule 指到那個 commit 並推上 main，否則下次重建就回到舊版（11-26 的封面左右滑、提示壓框就是這樣不見的）。`tools/regress.sh` 會檢查 submodule 取出的版本和 main 記的一致。 |
| FLOW-7 | 不需要上 GitHub 的檔案不 commit：測試截圖、紀錄、`node_modules`、暫存資料夾、建置產物、一次性工具。新出現這類檔案就加進 `.gitignore`。（11-29） |

---

## 一鍵檢查：`tools/regress.sh`

```
tools/regress.sh               # 和 origin/main 比
tools/regress.sh 1aa6d3e       # 和指定 commit 比
QUICK=1 tools/regress.sh       # 只跑 guards + Mac 同步檢查（幾秒，不開瀏覽器）
```

依序做：

1. **guards**（`tools/guards.txt`）：清單上容易被誤刪的功能，檢查其程式碼還在 Windows 和 Mac 兩份裡。
2. **Mac 同步**：跑 `sync_wwwroot.py`，`mac/app/wwwroot` 若有差異就失敗。
3. **版面檢查**：ui-sweep 對新版跑預設情境，列出 check.js 的所有問題（`OUT/sweep/summary.txt`）。
4. **前後比對**：舊版跑兩次、新版一次，`diff.py` 列出畫面上所有改變的地方（`OUT/diff/summary.txt`、`sheet-*.png`）。
   改變的地方都必須是這次想改的；其他的就是回歸。

需要 node + playwright（`cd windows/tools/ui-sweep && npm i playwright && npx playwright install webkit`）和 python3 + Pillow。
省用量：一般改動跑預設（主要情境、兩個尺寸）就好，不要每次掃全部頁面；只有改到共用版面才加 `FULL=1`。
