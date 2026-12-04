# 臺北市智慧出遊後端

首版包含結構化行程與免金鑰中文解析、24 小時出發時間、路段與事件判斷、沿途攝影機、豪雨／淹水／颱風警示、替代路線與低雨機率時段。網站訪客免登入。大眾運輸比較、LINE 推播和替換景點分別排在後續階段。

## 本機執行

在 backend 目錄使用 Node.js 24 和 pnpm。

~~~powershell
pnpm install
pnpm test
pnpm dev
~~~

開啟 http://127.0.0.1:8787/ 。本機用 SQLite 模擬 D1，並在第一次啟動自動建立資料表。模擬情境可從首頁按鈕進入，或用 /#flood-simulation 打開。選擇「臺北車站 → 士林夜市」可驗收原路線被標示為需避開、選出替代路線，以及匿名摘要寫入。

正式 TDX 交通與道路事件需要在 backend/.dev.vars 或執行環境設定 TDX_CLIENT_ID 和 TDX_CLIENT_SECRET。氣象署預報與警示優先讀取公開資料，有 CWA_API_KEY 時可在公開資料來源失敗時使用開放資料 API。請把所有金鑰放在後端秘密變數。

## API

| 方法與路徑 | 輸入與用途 |
|---|---|
| GET /api/v1/health | 服務及環境基本狀態 |
| POST /api/v1/parse | sentence 為中文行程，回傳 places 與 departureAt，再由使用者確認地點。parser 為 gemini 時使用 Gemini，無法使用時回退規則解析並回傳原因 |
| POST /api/v1/plan | stops 是 2–5 筆 name、lat、lng，departureAt 可用含時區的 ISO 8601 時間或 null，mode 為 driving 或 walking。回傳候選路線、recommendation index、各路線的事件／警示／攝影機、改時間建議與資料來源狀態 |
| POST /api/v1/plan | 傳入 dataMode 為 simulation，可重跑固定的臺北車站至士林夜市示範 |
| GET /api/v1/traffic | 臺北車速和即時道路事件 |
| GET /api/v1/cctv | 臺北市攝影機點位和官方交通網 |
| GET /api/v1/water-alerts | 警示和預報。可帶 departureAt 比對時間 |

查詢型 API 可帶 bbox 篩選地圖範圍，順序是西經度、南緯度、東經度、北緯度。規劃 API 已回傳沿途資料，可直接畫在每一條候選路線上。路線點為 [緯度, 經度]，警示圖形為 GeoJSON。

路況從 TDX 取得，車程以道路路網估計。只有有效、能定位到路段的官方通報會要求避開。資料無法取得、過期及查無警示有不同狀態。匿名摘要只寫入查詢編號、時間、出發時間差、路線比較、推薦理由及來源狀態。

Worker 共用 D1 內近期的公開 TDX 車速和道路事件快照，並依授權端點的限流時間減少重試。快取不包含 TDX 金鑰、權杖或使用者行程。過期道路事件僅供參考，不能作為封閉路段的判斷依據。

## Gemini 行程解析

在 [Google AI Studio](https://aistudio.google.com/apikey) 使用免費方案的專案建立金鑰。到 Cloudflare 的 Worker 設定，在 **Variables and Secrets** 新增型別為 **Secret**、名稱為 `GEMINI_API_KEY` 的變數，輸入金鑰並部署。本機可在 `backend/.dev.vars` 設定同名變數。`/api/v1/health` 的 `geminiConfigured` 只會顯示金鑰是否已設定。

只有按「用 Gemini 解析」才會把一句話的內容送至 Google。請使用公開地標，並在規劃前確認地點與出發時間。系統以臺灣時間計算每日最多 30 次 Gemini API 呼叫。額度用完、金鑰未設定或模型無法使用時，規則解析仍可使用。

## 部署

Cloudflare 的 Worker 使用 wrangler.jsonc 和 DB 綁定。將 Worker 部署在專題擁有者的免費帳號。Wrangler 會在部署時自動配置 D1，部署後執行 migration，再確認 Worker 的 /api/v1/health 與模擬寫入。將正式 Worker 的 HTTPS 網域填入前端的 smart-trip-api meta，GitHub Pages 才會使用正式後端。

~~~powershell
pnpm exec wrangler login
pnpm exec wrangler deploy
pnpm exec wrangler d1 migrations apply DB --remote
pnpm exec wrangler secret put TDX_CLIENT_ID
pnpm exec wrangler secret put TDX_CLIENT_SECRET
~~~

來源：[TDX 路況](https://tdx.transportdata.tw/api-service/swagger/basic/7f07d940-91a4-495d-9465-1c9df89d709c) · [TDX 道路事件](https://tdx.transportdata.tw/api-service/swagger/basic/60abfa19-ffe3-4eef-a4b1-0539435dfca9) · [臺北市 CCTV](https://data.gov.tw/dataset/121253) · [氣象署預報及警報](https://opendata.cwa.gov.tw/dist/opendata-swagger.html) · [民生示警](https://alerts.ncdr.nat.gov.tw/web/developer/alerts-rss) · [NCDR 行政區界線](https://dwgis1.ncdr.nat.gov.tw/server/rest/services/MAP0751/Coastline2025/MapServer/34) · [FOSSGIS OSRM](https://routing.openstreetmap.de/about.html) · [OpenStreetMap](https://www.openstreetmap.org/copyright)
