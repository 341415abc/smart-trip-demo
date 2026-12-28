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

導航中規劃傳入 `navigation: true` 會略過匿名摘要。若同時指定 `includeLineTicket: true` 且 LINE 服務已設定，回傳可供目前路線訂閱的 `lineToken`。取得憑證不會建立訂閱。排程內部重算不要求憑證。

查詢型 API 可帶 bbox 篩選地圖範圍，順序是西經度、南緯度、東經度、北緯度。規劃 API 已回傳沿途資料，可直接畫在每一條候選路線上。路線點為 [緯度, 經度]，警示圖形為 GeoJSON。

路況從 TDX 取得，車程以道路路網估計。只有有效、能定位到路段的官方通報會要求避開。資料無法取得、過期及查無警示有不同狀態。匿名摘要只寫入查詢編號、時間、出發時間差、路線比較、推薦理由及來源狀態。

Worker 共用 D1 內近期的公開 TDX 車速和道路事件快照，並依授權端點的限流時間減少重試。快取不包含 TDX 金鑰、權杖或使用者行程。過期道路事件僅供參考，不能作為封閉路段的判斷依據。

跨區路況端點只接受單一參數 `network=regional`。回傳的 `networks.taipei`、`networks.freeway` 和 `networks.highway` 各自標示資料來源、狀態與更新時間。每筆 `items` 依序為路段識別碼字串、車速、壅塞等級、觀測時間（Unix 毫秒）。前端依來源和識別碼查找 `route-traffic.json` 的線形。使用臺北市以外的道路時，市區路況涵蓋程度會受國道與省道路網範圍限制。

## Gemini 行程解析

在 [Google AI Studio](https://aistudio.google.com/apikey) 使用免費方案的專案建立金鑰。到 Cloudflare 的 Worker 設定，在 **Variables and Secrets** 新增型別為 **Secret**、名稱為 `GEMINI_API_KEY` 的變數，輸入金鑰並部署。本機可在 `backend/.dev.vars` 設定同名變數。`/api/v1/health` 的 `geminiConfigured` 只會顯示金鑰是否已設定。

只有主動選用 Gemini 解析時才會把行程文字送至 Google。請使用公開地標，並在規劃前確認地點與出發時間。系統以臺灣時間計算每日最多 30 次 Gemini API 呼叫。額度用完、金鑰未設定或模型無法使用時，規則解析仍可使用。

## LINE 提醒與排程

1. 使用既有 Worker 和 D1 綁定，在同一資料庫執行 `migrations/0004_line_reminders.sql`。此檔只新增提醒表和索引。本機啟動時自動套用，整合測試使用記憶體 SQLite 與模擬 LINE。
2. 在 Worker 秘密變數設定 `LINE_CHANNEL_ID`、`LINE_CHANNEL_SECRET`、`LINE_BOT_ID`（帶 @ 的官方帳號 ID）、`LINE_DATA_KEY`（獨立隨機 32 bytes 的標準 Base64）。資料金鑰請跨版本保留，若更換需先處理未到期訂閱。後端依 [LINE 官方文件](https://developers.line.biz/en/docs/basics/channel-access-token/) 自行申請短效權杖。請勿記錄請求內容、收件人、金鑰或完整通知連結。
3. 部署 Worker 的 fetch 和 scheduled 入口。保留現有網域與資料庫。部署新版本後確認每分鐘一次的 Cron Trigger 已生效，單獨上傳版本不會更新排程。若更換網站網址，同步調整 `src/line-scheduler.js` 中的站內連結。
4. 在 LINE Developers 的 Messaging API 將 Webhook 設為該 Worker 的 `/api/v1/line/webhook`，按 Verify 並啟用。後端會檢查原始請求的 [LINE 簽章](https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/)，只處理一對一綁定、查詢「我的提醒」、取消及封鎖事件。驗證空事件只代表接收網址正常。實際收訊須由測試者主動綁定，在 LINE 裝置端驗收。
5. 在正式環境驗收時，先傳「我的提醒」測試雙向連線，再綁定公開地標行程。官方帳號的[自動回應設定](https://developers.line.biz/en/docs/messaging-api/building-bot/#settings-on-line-official-account-manager)獨立於程式的回覆。若帳號也用於其他服務，先與管理員確認是否調整。Worker 對 LINE 使用 `redirect: 'manual'`，收到重新導向時應視為失敗。測試時同時確認授權、回覆及推播，避免只測試 Webhook 空事件。

網站先呼叫 `GET /api/v1/line/status`。普通規劃在服務可用時回傳有效 20 分鐘的 lineToken。以該憑證、選定路線、時間及通知選項呼叫 `POST /api/v1/line/reminders`，10 分鐘內送出「綁定」和一次性代碼才啟用。另有 POST 路徑 `/api/v1/line/check`、`/api/v1/line/cancel` 和 `/api/v1/line/open`。管理憑證限原分頁，私人連結以網址片段傳遞隨機讀取憑證，開啟後清除片段。訂閱只保存加密的停靠點、路徑、收件識別及檢查狀態，另保留查找用雜湊與必要排程欄位。綁定逾時、提醒到期由排程清除，取消即刪除。

當 `check` 回傳 `active`，代表該筆已綁定。另以 `confirmation` 記錄初次回覆是否仍在傳送（`sending`）、LINE 已受理（`accepted`）或無法確認（`unknown`）。受理不保證手機已收到。回覆逾時不另發推播，以免重複通知。

突發檢查從出發前一小時起每約 3 分鐘執行一次，至預計抵達後 15 分鐘，最晚出發後 3 小時。同一行程已通知的事件不重送，一般新狀況至少相隔 10 分鐘，封路、道路淹水、淹水警戒、颱風優先。行前與新事件同時到期合併一則。排程每輪最多處理 5 筆，使用資料庫鎖和 LINE 重試識別避免重複發送。網站查詢與排程共用官方資料及路線判定。請在正式帳號留意剩餘推播額度。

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
