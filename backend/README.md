# 臺北市智慧出遊後端

網站訪客免登入，可輸入中文行程、設定未來 24 小時內的出發時間，並查看道路事件、沿途攝影機、豪雨、淹水及颱風警示。系統根據已取得的道路通報比較路線，預報資料充足時也會建議降雨機率較低的時段。

## 本機執行

在 backend 目錄使用 Node.js 24 和 pnpm。

~~~powershell
pnpm install
pnpm test
pnpm dev
~~~

開啟 [本機網站](http://127.0.0.1:8787/)。本機使用 SQLite，第一次啟動會自動建立資料表。選擇臺北市內的起點與終點後規劃路線，可以檢查沿途資訊和匿名摘要寫入結果。

正式 TDX 交通與道路事件需要在 backend/.dev.vars 或執行環境設定 TDX_CLIENT_ID 和 TDX_CLIENT_SECRET。氣象署預報與警示優先讀取公開資料，有 CWA_API_KEY 時可在公開資料來源失敗時使用開放資料 API。請把所有金鑰放在後端秘密變數。

## API

| 方法與路徑 | 輸入與用途 |
|---|---|
| GET /api/v1/health | 服務及環境基本狀態 |
| POST /api/v1/parse | sentence 為中文行程，回傳 places 與 departureAt，再由使用者確認地點。parser 為 gemini 時使用 Gemini，無法使用時回退規則解析並回傳原因 |
| POST /api/v1/plan | stops 是 2–5 筆 name、lat、lng，departureAt 可用含時區的 ISO 8601 時間或 null，mode 為 driving 或 walking。回傳候選路線、recommendation index、各路線的事件／警示／攝影機、改時間建議與資料來源狀態 |
| GET /api/v1/traffic | 臺北車速和即時道路事件 |
| GET /api/v1/traffic?network=regional | 回傳臺北市、國道及省道的即時觀測，供跨區路線比對 |
| GET /api/v1/cctv | 臺北市攝影機點位和官方交通網 |
| GET /api/v1/water-alerts | 警示和預報。可帶 departureAt 比對時間 |

規劃 API 的所有停靠點都必須位於臺北市。超出範圍時回傳 HTTP 422 和 `outside_taipei`。可省略 `dataMode` 或指定 `live`，其他值會收到 HTTP 400 和 `unsupported_data_mode`，也不會寫入摘要。

查詢型 API 可帶 bbox 篩選地圖範圍，順序是西經度、南緯度、東經度、北緯度。規劃 API 已回傳沿途資料，可直接畫在每一條候選路線上。路線點為 [緯度, 經度]，警示圖形為 GeoJSON。

路況從 TDX 取得，車程以道路路網估計。只有有效、能定位到路段的官方通報會要求避開。資料無法取得、過期及查無警示有不同狀態。匿名摘要只寫入查詢編號、時間、出發時間差、路線比較、推薦理由及來源狀態。

Worker 共用 D1 內近期的公開 TDX 車速和道路事件快照，並依授權端點的限流時間減少重試。快取不包含 TDX 金鑰、權杖或使用者行程。過期道路事件僅供參考，不能作為封閉路段的判斷依據。

跨區路況端點只接受單一參數 `network=regional`。回傳的 `networks.taipei`、`networks.freeway` 和 `networks.highway` 各自標示資料來源、狀態與更新時間。每筆 `items` 依序為路段識別碼字串、車速、壅塞等級、觀測時間（Unix 毫秒）。前端依來源和識別碼查找 `route-traffic.json` 的線形。使用臺北市以外的道路時，市區路況涵蓋程度會受國道與省道路網範圍限制。

## Gemini 行程解析

在 [Google AI Studio](https://aistudio.google.com/apikey) 使用免費方案的專案建立金鑰。到 Cloudflare 的 Worker 設定，在 **Variables and Secrets** 新增型別為 **Secret**、名稱為 `GEMINI_API_KEY` 的變數，輸入金鑰並部署。本機可在 `backend/.dev.vars` 設定同名變數。`/api/v1/health` 的 `geminiConfigured` 只會顯示金鑰是否已設定。

只有主動選用 Gemini 解析時才會把行程文字送至 Google。請使用公開地標，並在規劃前確認地點與出發時間。系統以臺灣時間計算每日最多 30 次 Gemini API 呼叫。額度用完、金鑰未設定或模型無法使用時，規則解析仍可使用。

## 部署

部署前確認 Wrangler 設定的 Worker 名稱與 D1 資料庫 `DB` 綁定。首次部署後執行資料庫遷移，設定 TDX 金鑰，並將 Worker 的 HTTPS 網域填入前端的 `smart-trip-api` meta。更新既有服務時沿用原本的 Worker、資料庫和金鑰。檢查 `/api/v1/health` 的資料庫及 TDX 設定狀態，再用臺北市內行程確認 `/api/v1/plan` 回傳 `storage: "saved"`。

~~~powershell
pnpm exec wrangler login
pnpm exec wrangler deploy
pnpm exec wrangler d1 migrations apply DB --remote
pnpm exec wrangler secret put TDX_CLIENT_ID
pnpm exec wrangler secret put TDX_CLIENT_SECRET
~~~

來源：[TDX 路況](https://tdx.transportdata.tw/api-service/swagger/basic/7f07d940-91a4-495d-9465-1c9df89d709c) · [TDX 道路事件](https://tdx.transportdata.tw/api-service/swagger/basic/60abfa19-ffe3-4eef-a4b1-0539435dfca9) · [臺北市 CCTV](https://data.gov.tw/dataset/121253) · [氣象署預報及警報](https://opendata.cwa.gov.tw/dist/opendata-swagger.html) · [民生示警](https://alerts.ncdr.nat.gov.tw/web/developer/alerts-rss) · [NCDR 行政區界線](https://dwgis1.ncdr.nat.gov.tw/server/rest/services/MAP0751/Coastline2025/MapServer/34) · [FOSSGIS OSRM](https://routing.openstreetmap.de/about.html) · [OpenStreetMap](https://www.openstreetmap.org/copyright)
