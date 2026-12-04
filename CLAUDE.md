# 破風計畫 — 專案交接筆記

給接手這個 repo 的下一個 Claude session 看的。這是「115 年度大專院校能源開放資料創意競賽」的參賽網站：用政府/台電公開資料講台灣風電（陸域＋離岸）跟太陽能，Traditional Chinese 內容。

## 核心原則（最重要，優先於任何美觀/流暢度考量）

**絕不使用模擬、推估或編造的數字。** 抓不到真實資料時，一律顯示「未取得」，不能補 0、不能用估計值填洞。這條規則在整個開發過程中被反覆驗證/強調，任何新功能都要先問「這個數字的來源是什麼、抓不到的時候會顯示什麼」。

## 技術架構

- **`index.html`**：整個前端是單一檔案（無建置流程），內嵌兩段 `<script>`：
  - 第一段（約 line 541 起，`function __init(){...}`）：`FARMS` 資料陣列、即時資料抓取（`fetchWind`/`setLiveState`）、風場詳情彈窗、SVG 折線圖（`makeTrendChart`）、地圖點位。
  - 第二段（約 line 996 起，`function __initAnim(){...}`）：所有 GSAP 動畫（ScrollTrigger 捲動效果、SplitText 標題拆字、reveal-on-scroll）。這段一開頭就檢查 `typeof gsap === 'undefined'`，抓不到就直接 return，所以就算 GSAP 壞掉也不會讓其他功能掛掉。
  - **兩段都各自用 `document.readyState==='loading' ? addEventListener('DOMContentLoaded',...) : 立即執行` 的 pattern 延後執行**——這是刻意的：`<head>` 裡 4 個 CDN 函式庫（leaflet/gsap/ScrollTrigger/SplitText）都加了 `defer`，讓瀏覽器不用等函式庫下載完就能開始解析 `<body>`，兩段 inline script 各自等到 `DOMContentLoaded`（此時 deferred 函式庫保證已經執行完）才真正動作。**如果以後要動這幾個 `<script>` 標籤或這兩段 script 的執行時機，要小心別把這個順序關係弄壞**（拿掉 defer 一定要連帶檢查兩段 script 還能不能正常拿到 gsap/leaflet）。
- **`api/_taipower.js`**：共用的台電 genary.json（即時機組發電資訊）解析器。`FARM_UNIT_NAMES` 把我們的風場 id 對應到 genary 資料裡機組名稱的字串片段，`sumGroupOutput`/`perFarmOutput` 做加總跟比對。**離岸全部、陸域全部（14 個）都是逐機組比對**，不是整組彙總（早期 on-tp/on-pri 兩個彙總卡片的做法已經拆掉，改成每個場站各自一張卡）。
- **`api/wind-total.js`**：即時風力/太陽能總出力端點，10 分鐘記憶體快取（Vercel serverless function 冷啟動時會重置）。
- **`api/_history.js`**：Redis 歷史採樣（最近 6 筆環狀緩衝區），給「即時發電量對比」折線圖跟風場詳情彈窗的趨勢圖用。**防抖動機制刻意不依賴 Redis TTL 是否正確過期**——早期版本靠 `SET NX PX 9分鐘` 當唯一的防抖動機制，結果在 production 卡住超過 2.5 小時都沒解鎖（原因不明），所以現在改成直接比對「上次成功寫入的時間戳記」（我們自己讀寫、不受 TTL 影響），另外只用一把 30 秒的短命鎖防止同時寫入衝突。
- **`api/sample-history.js`** + **`.github/workflows/sample-history.yml`**：因為 Vercel Hobby 方案的 Cron Job 一天只能跑一次，改用 GitHub Actions 排程（設定每 10 分鐘）去 ping 這支端點，讓歷史採樣不完全依賴訪客流量。**但實測 GitHub Actions 的排程對 10 分鐘這種高頻率不可靠**，production 觀察到的實際間隔是每 60~100 分鐘一次（GitHub 官方就說排程在負載高時會延遲/跳過），這不是程式錯誤，是 GitHub 共用 runner 排隊機制的限制，沒辦法用程式碼修。網站文案已經改成「取樣間隔不固定」而非「每 10 分鐘」，如實反映這個現實。
- **`api/energy-history.js`**：讀取歷史資料的端點，給前端折線圖用。

## 環境變數 / 外部服務

- **Upstash Redis**（Vercel Marketplace 的 "Upstash for Redis" 整合，是舊 "Vercel KV" 停用後的後繼者）：注入的環境變數可能是 `KV_REST_API_URL`/`KV_REST_API_TOKEN`，也可能被加上 store 名稱前綴（例如 `KV_REST_API_URL_KV_REST_API_URL`），`api/_history.js` 的 `findEnv()` 有做後綴比對的 fallback。
- 生產網址：`windturbine-government-race-kenethworker-8563s-projects.vercel.app`（使用者已把 Vercel Deployment Protection 關掉讓大家不用登入就能看）。

## 資料來源與已知的資料品質備註

- 全國風力累計裝置容量分母 `NATIONAL_WIND_CAPACITY_MW=4624`（陸域 940+離岸 3684，經濟部能源署能源統計月報 2026 年 2 月）。**注意**：使用者後來又提供另一份「累計安裝 474 座離岸機組、4.4GW（2025 年底）」的數字，但那份數字似乎包含「已安裝但未必已正式併網」的機組（474 座裝了、只有 408 座正式併網發電），跟能源統計月報「已商轉容量」口徑可能不同，**沒有拿去取代 `NATIONAL_WIND_CAPACITY_MW`**，只是另外加了一個資訊表格呈現，兩個數字目前沒有互相矛盾地混用，但如果之後要合併/取捨，要留意這個口徑差異。
- 14 個陸域風場的資料（座標、開發商、風機數量、型號、單機容量、年發電量、商轉時間）幾乎都是使用者提供的多輪 CSV/截圖，經過交叉比對 genary 即時容量欄位驗證過。其中 4 個場站（彰工、苗栗大鵬、中威大安、創維風）原本卡片容量跟外部資料有落差，後來靠「機組數 × 單機容量」算出來剛好對得上 genary 數字，已經在各自的 `note` 欄位寫清楚原因，不是懸而未決的問題。王功、觀威觀音的商轉年份落差也是使用者親自確認後改過的，同樣寫在 `note`/`tl` 裡。
- 鹿威彰濱是最後一個補齊細節資料的陸域場站。
- 觀威觀音／桃威新屋兩個場站在台電 genary 即時 feed 裡其實是合併成同一筆資料（"觀威觀音&桃威新屋"），兩張卡片的「即時發電量」會顯示一模一樣的數字，各自有 `liveAggNote` 說明。
- 「其它台電自有」「其它購電風力」是 genary 裡的雜項機組彙總（沒有單一座標），**刻意不放地圖點位**，但仍計入全國風力總出力。

## 這個 session 做過的重大修復（如果類似問題又出現，直接參考這裡）

1. GSAP `matchMedia()` 條件物件不夠齊全（沒有涵蓋典型桌面情境）導致動畫完全沒觸發過一次——條件一定要互斥且涵蓋所有情境。
2. 台電 genary 資料是 positional array，一列可能同時帶「分類標籤」跟「該列自己的機組資料」，「小計/合計/總計」列要排除，不然總量會重複計算。
3. 歷史採樣的 debounce 機制不能只靠 Redis TTL（見上面 `api/_history.js` 說明）。
4. 折線圖數值標籤重疊：兩個系列的標籤位置改成「固定每個 series 一個方向（例如風力永遠上面、太陽能永遠下面）」，靠近時互相推開，而不是動態依當下像素高低決定上下（那樣會讓標籤位置隨機翻轉，看起來莫名其妙）。
5. 「太陽能 vs 風力」比較圖**曾經改成兩條線各自獨立縱軅比例**（怕風力的小數值被太陽能的大數值蓋過），但使用者實測後發現這樣會讓人誤以為「線比較高＝數值比較大」（因為兩條線同單位卻不能比高度），所以**改回共用同一個線性縱軸**，忠實呈現風力在白天真的遠小於太陽能的事實。
6. 陸域風場「未取得」問題：一開始以為要整組彙總才抓得到即時資料，後來確認其實用逐機組名稱比對就可以，只是原本 `FARM_UNIT_NAMES` 裡的陸域機組片段沒對到當時的即時 feed（可能是暫時性問題），拆成 14 個獨立卡片後改回逐機組比對，運作正常。
7. `<head>` 裡的函式庫 `<script>` 標籤原本會阻塞整個頁面解析（包括即時發電量抓取的程式碼），加上 `defer` 後大幅提早首屏可互動時間（細節見上面「兩段都各自...」那條）。

## 對外文件

- 2026-12-04 起 repo 改為**公開**（為了提供原始碼給工研院「再生能源資訊網」成果展示評估）。公開前已掃過全部分支與歷史，沒有金鑰／密碼／私人網址。**之後絕對不要把任何金鑰、token、ngrok 網址寫進 repo**，一律走環境變數。
- `README.md` 是給外部（工研院技術人員、一般讀者）看的正式說明：作品內容、架構、API、部署方式、環境變數、已知限制。改到架構、端點、環境變數或限制狀態時，要同步更新 README。
- 授權：使用者選擇 **MIT**（2026-12-04）。`LICENSE` 刻意只放標準 MIT 原文（讓 GitHub 能辨識），第三方素材（首頁總統府 Flickr 照片、Esri 衛星影像與 `taiwan-satellite-map.png`、CDN 函式庫／字型、機關公開資料、BNEF 數據）列在 `NOTICE`。**之後新增任何第三方圖片、字型、函式庫或資料來源，都要補進 `NOTICE`。**
- repo 預設分支：使用者要自己在 GitHub Settings 改成 `main`（這個環境的 GitHub 工具不能改 repo 設定）。不影響上面的 push 流程。

## Git 工作流程（使用者已確認的偏好）

- 開發分支：`claude/gsap-modules-setup-t9d4ii`
- 使用者已經明確表示「直接同步」「直接推（不開 PR）」是這個 repo 的固定工作模式：每次改動 commit 後直接 push 到開發分支，然後 fast-forward 同步到 `main`，不用每次都特別問。
- Commit message 要交代「為什麼」（root cause、驗證方式），不要只寫「what」。

## 目前還沒做完 / 可能要留意的事

- **【未解決，2026-12-03】台電從 2026-11-27 起擋掉 Vercel 伺服器，網站即時資料全部「未取得」。**
  - 現象：`/api/sample-history` 回 `taipower http 403`、`/api/wind-total` 回 503；GitHub Actions 採樣最後一次成功是 2026-11-27 10:27（台灣時間），之後每次 502。程式碼 9/13 之後沒動過。
  - 已確認：同一個 genary 網址從使用者台灣家用 IP（桌機 app 內建瀏覽器）打完全正常、格式沒變、持續每 10 分鐘更新。
  - 已試過但無效（已 revert）：(1) `vercel.json` 把 functions 固定到東京 `hnd1`（`x-vercel-id` 確認真的跑在 hnd1）→ genary 照樣 403；(2) 改抓政府資料開放平台 8931 的官方下載檔 `https://service.taipower.com.tw/data/opendata/apply/file/d006001/001.json` 當備援 → 從 Vercel 打直接逾時（8 秒無回應）。結論：台電擋的是所有海外／雲端機房 IP，不只美國。
  - 瀏覽器端直接抓也不行：genary 跟 001.json 都沒有 CORS header（從網站頁面 fetch 都是 `Failed to fetch`）。
  - 備註：001.json 跟 genary 同一份資料、同一個時間戳，row 是物件（`機組類型`/`機組名稱`/`裝置容量(MW)`/`淨發電量(MW)`），同樣有「小計」列要排除，`DateTime` 格式是 `2026-12-03T22:40:00`。要做 parser 的話可以參考 commit f7a1c25（已被 revert）裡的 `parseOpenDataUnits`。
  - 2026-12-04 再測：使用者在 Google Cloud Shell 跑測試，`ipinfo.io/country` 回 `TW`（Google 台灣機房），genary 一樣回 403 → **台電擋的是雲端機房 IP，不是只擋海外**，所以 GCP asia-east1 中繼這條路也不通（當時只測試、沒有建立任何 GCP 專案或服務）。
  - 目前唯一確認抓得到的是家用網路 IP。**使用者已明確表示沒辦法用自己的電腦或樹莓派當中繼**，所以不要再提這個方案。目前的處理方式：維持顯示「未取得」，並透過工研院（「再生能源資訊網」成果展示的承辦單位）向台電／能源署反映。若工研院把作品架在台灣的機關網路上，即時資料有機會在他們那邊恢復，需在該主機實測（README〈已知限制〉有測試指令）。
- 台電資料裡出現新機組「龍三風」（2026-12-03 當時出力 378.7 MW），`FARM_UNIT_NAMES` 跟 `FARMS` 都還沒有對應項目：它有計入全國風力總量，但不會出現在任何風場卡片上。要不要新增卡片、卡片資料（座標、容量等）要問使用者。
- 部分陸域場站的座標是「概略推估」（使用者自己標註過，不是精確測量），已在對應 `note` 裡註明。
- 這個開發環境本身的網路連不到 taipower.com.tw / gov.tw 等網域（WebFetch 一律 403），所以每次要驗證即時資料/新增資料，都得靠使用者貼上真實截圖或 API 回應 JSON，不能自己 fetch 驗證。WebSearch 可以正常使用。
- 如果之後還要繼續擴充地圖點位或修正容量數字，優先信任「genary 即時資料本身的容量欄位」，外部找到的公開資料如果對不上，先在 `note` 裡誠實列出落差、問使用者要用哪個，不要自己猜一個填上去。
