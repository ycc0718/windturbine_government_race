# 破風計畫（Powind）

**用政府開放資料，看懂台灣風電。**

「115 年度大專院校能源開放資料創意競賽—用 AI．懂能源」參賽作品｜破風計畫 YCC 隊

- 網站：https://windturbine-government-race-kenethworker-8563s-projects.vercel.app （公開，不需登入）
- 形式：單頁捲動式資訊敘事網站（scroll storytelling），內容為繁體中文

> ⚠️ **目前狀態（2026-12）**：自 2026-11-27 起，台電的即時發電資料拒絕雲端主機連線，網站上的即時數據暫時顯示「未取得」，其他內容正常。詳見下方〈已知限制〉。

---

## 作品內容

網站用公開資料逐一檢驗四個常見的風電迷思：

1. 台灣根本沒什麼風，發展風電是浪費錢？
2. 沒風就發不出電，夏天用電高峰時風機根本沒用？
3. 離岸風電超貴，躉購費率根本在坑錢？
4. 颱風一來，離岸風機不就全毀了？

另外還有：

- **AI 使用原則**：「AI 是助手，不是裁判」。AI 只用於資料整理、摘要、文字白話化與視覺設計，所有數字與結論都由團隊回查官方來源後負責。
- **即時發電**：讀取台電即時資料，顯示全國風力與太陽能出力、各風場的即時出力（地圖點位與風場詳情）。
- **反事實計算**：以即時風力出力換算「如果現在沒有風電」的缺口與燃氣補位排碳量（係數與假設皆標示於頁面上）。
- **即時發電量對比 · 季節性容量因數比較**：近期取樣的風力／太陽能趨勢圖。
- **資料與查核**：每個數字都附官方出處。
- **「問問風機」對話小工具**：串接團隊另外建置的 RAG 問答系統（選用功能，見下方〈環境變數〉）。

## 核心原則：只呈現真實數值

**網站不使用任何模擬、推估或編造的數字。** 抓不到真實資料時一律顯示「未取得」，不補 0、不以估計值或舊資料填洞。少數需要換算的地方（例如燃氣排碳係數）會在頁面上明確標示為採用的估算係數及其來源。

## 資料來源

| 來源 | 用途 |
|---|---|
| 台灣電力公司「各機組發電量即時資訊」（[政府資料開放平臺資料集 8931](https://data.gov.tw/dataset/8931)） | 即時風力／太陽能出力、各風場機組出力 |
| 經濟部能源署 [能源統計資料查詢系統（ESIST）](https://www.esist.org.tw) | 裝置容量、發電量（全國風力累計裝置容量 4,624 MW，能源統計月報 2026 年 2 月） |
| [政府資料開放平臺](https://data.gov.tw) | 風力與再生能源相關資料集 |
| 經濟部能源署 | 歷年躉購費率公告、區塊開發容量分配作業要點 |
| 風力發電單一服務窗口 | 測風塔風速資料 |
| [BloombergNEF](https://about.bnef.com) | 全球離岸風電新增裝置容量排名 |

首頁照片：總統府 Flickr「總統出席海洋離岸風場啟動典禮」（政府公開影像，使用請依原始授權標示出處）。

---

## 系統架構

```
瀏覽器（index.html，Vercel 提供靜態檔案）
 ├─ GET  /api/wind-total       → Vercel 函式 → 台電 genary.json（每 10 分鐘更新）
 ├─ GET  /api/energy-history   → Vercel 函式 → Upstash Redis（最近 6 筆取樣）
 └─ POST /api/chat             → Vercel 函式 → RAG 問答系統（選用，另行部署）

GitHub Actions 排程
 └─ GET  /api/sample-history   → Vercel 函式 → 台電 genary.json → 寫入 Upstash Redis
```

- **前端**：單一檔案 `index.html`（HTML／CSS／JavaScript），**不需要建置／編譯**。透過 CDN 載入 Leaflet 1.9.4（地圖）、GSAP 3.13（捲動動畫）、Google Fonts，地圖底圖使用 Esri 衛星影像。
- **後端**：`api/` 底下的 Node.js 無伺服器函式（Vercel Serverless Functions），負責代理讀取台電資料（台電資料不開放瀏覽器跨網域讀取），並解析、加總出全國與各風場出力。
- **資料暫存**：Upstash Redis 只存「最近 6 筆」取樣（環狀緩衝區），供趨勢圖使用；超過 24 小時的舊資料不顯示。
- **定時取樣**：Vercel 免費方案的 Cron 一天只能跑一次，因此改用 GitHub Actions 排程呼叫取樣端點。實際觸發間隔約 60–100 分鐘一次（GitHub 排程的限制），網站文案標示為「取樣間隔不固定」。

## 檔案結構

| 路徑 | 說明 |
|---|---|
| `index.html` | 整個前端（內容、樣式、互動、圖表、地圖、動畫） |
| `api/_taipower.js` | 共用模組：抓取並解析台電 genary.json；`FARM_UNIT_NAMES` 定義各風場對應的機組名稱 |
| `api/wind-total.js` | 即時全國風力／太陽能總出力與各風場出力（10 分鐘快取） |
| `api/_history.js` | 共用模組：Redis 歷史取樣的讀寫與防重複寫入 |
| `api/energy-history.js` | 讀取最近的歷史取樣，給趨勢圖使用 |
| `api/sample-history.js` | 給排程呼叫的取樣端點（每次都向台電抓最新資料） |
| `api/chat.js` | 「問問風機」對話功能的後端代理，轉送到 RAG 問答系統 |
| `.github/workflows/sample-history.yml` | GitHub Actions 定時取樣排程 |
| `package.json` | 唯一的相依套件：`@upstash/redis` |
| `CLAUDE.md` | 開發過程筆記（給 AI 協作工具使用的交接紀錄，含歷次問題排查細節） |

## API 端點

| 端點 | 方法 | 回傳 | 快取 |
|---|---|---|---|
| `/api/wind-total` | GET | `wind_total_mw`、`solar_total_mw`、各風場 `farms`、台電資料時間 `datetime`；抓取失敗時，若同一個函式實例還有上次的結果就回傳並標記 `stale: true`，否則回 503 | 函式內 10 分鐘、CDN 10 分鐘 |
| `/api/energy-history` | GET | `configured`（是否有設定 Redis）、`points`（由舊到新的取樣） | CDN 60 秒 |
| `/api/sample-history` | GET | 取樣結果；抓不到台電資料時回 502（讓排程顯示失敗） | 不快取 |
| `/api/chat` | POST | `{ "message": "..." }` → 轉送 RAG 系統的回答；未設定時回 501 | 不快取 |

---

## 部署方式（Vercel）

1. 在 Vercel 匯入這個 GitHub 儲存庫，使用預設設定即可（不需要建置指令）。
2. 在 Vercel 專案的 Storage／Marketplace 加入 **Upstash for Redis**，會自動注入 `KV_REST_API_URL`、`KV_REST_API_TOKEN` 兩個環境變數。
3. （選用）設定 `RAG_API_URL`、`RAG_API_KEY` 以啟用「問問風機」對話功能。
4. 部署完成後，把 `.github/workflows/sample-history.yml` 裡的 `SITE_URL` 改成新的網址，定時取樣才會打到正確的站。

### 環境變數

| 變數 | 必要性 | 說明 |
|---|---|---|
| `KV_REST_API_URL` | 選用 | Upstash Redis REST 網址。Vercel 有時會加上前綴（例如 `xxx_KV_REST_API_URL`），程式會自動辨識 |
| `KV_REST_API_TOKEN` | 選用 | Upstash Redis REST 金鑰 |
| `RAG_API_URL` | 選用 | RAG 問答系統的對外網址 |
| `RAG_API_KEY` | 選用 | 為本網站核發的 RAG API 金鑰 |

沒有設定時的行為：

- 沒有 Redis：即時數字照常運作，趨勢圖顯示「尚未啟用歷史資料儲存」。
- 沒有 RAG：對話視窗顯示「尚未設定 RAG API」，其他功能不受影響。

### 部署到 Vercel 以外的主機

- 前端是純靜態檔案，任何網頁伺服器都可以直接提供。
- `api/*.js` 採用 Vercel 函式寫法：`module.exports = async (req, res) => {...}`，使用 `res.status().json()`，且 `api/chat.js` 依賴平台自動解析 JSON body。在其他環境（例如 Express）執行時，需要一層轉接把這些介面補上。
- 需要 **Node.js 18 以上**（使用內建的 `fetch`）。
- **主機的網路必須能連到台電資料**，請先看下方〈已知限制〉的測試方式。

### 本機開發

```bash
npm install
npx vercel dev   # 需要 Vercel CLI 並登入；會同時提供 index.html 與 /api 函式
```

直接用瀏覽器開啟 `index.html` 也能看到版面與靜態內容，但 `/api` 開頭的即時資料不會有回應。

---

## 已知限制

### 台電即時資料拒絕雲端主機連線（2026-11-27 起）

- **現象**：`/api/wind-total` 回 503、`/api/sample-history` 回 502，網站即時數據顯示「未取得」。
- **原因**：台電 `https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/genary.json` 對來自雲端主機的連線回應 HTTP 403。
- **已確認**：
  - 問題發生前程式已兩個多月未修改；同一網址從一般家用網路可正常讀取，格式未變、持續每 10 分鐘更新。
  - 改用 Vercel 東京機房、改用資料開放平臺的官方下載網址（`service.taipower.com.tw/.../d006001/001.json`），以及從 Google Cloud 台灣機房測試，全部同樣被阻擋。
  - 台電的資料沒有開放跨網域讀取（CORS），所以也無法改成由瀏覽器直接抓取。
- **影響**：只要後端放在雲端機房，目前就抓不到即時資料。台電恢復允許連線後，網站不需修改即可自動恢復。
- **部署前測試**：在預計部署的主機上執行下列指令，回應 `200` 代表該主機可以取得資料，`403` 代表被阻擋：

  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' -A 'Mozilla/5.0' \
    https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/genary.json
  ```

### 其他資料備註

- 台電資料中「觀威觀音&桃威新屋」為同一筆合併資料，兩個風場卡片會顯示相同的即時出力（頁面上有註明）。
- 「其它台電自有」「其它購電風力」為台電的雜項機組彙總，計入全國風力總量，但沒有單一位置，因此不放地圖點位。
- 台電資料中新出現的機組「龍三風」尚未建立對應的風場卡片：它已計入全國風力總量，但不會出現在任何單一風場卡片上。
- 部分陸域風場座標為概略位置，已在各風場說明中註明。

---

## 授權

- 本團隊撰寫的程式碼與內容採用 [MIT 授權](LICENSE)：可自由使用、修改、轉載，只要保留版權聲明。
- 首頁照片（總統府 Flickr）、Esri 衛星影像、透過 CDN 載入的函式庫與字型，以及各機關的公開資料，不在 MIT 授權範圍內，請依各自的原始條款使用，詳見 [NOTICE](NOTICE)。

---

© 2026 破風計畫 YCC 隊 · 學生競賽作品 · 用 AI．懂能源
