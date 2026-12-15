# Báo cáo Kiểm thử, Hiệu năng & Bảo mật — WebChat SOA

**Cách dựng & Môi trường:** Thực nghiệm trên 11 container Docker Compose (`identity`, `social`, `chat`, `web`, 3x Postgres 16, Redis 7, MinIO, Ollama `qwen3:4b-instruct`, Nginx Gateway `:8080`, Web `:5173`), bật sẵn **Google OAuth 2.0 + PKCE** và **Azure Speech TTS**. Máy chạy Linux `7.3.3-200.fc44.x86_64`, CPU `Intel Core i5-12450HX` (12 threads), RAM `19.23 GiB`.

---

## 1. Unit Test (Pass 100%)

Toàn bộ Unit Test của các service và Frontend đạt **0 fail**, kiểm thử đầy đủ nghiệp vụ đăng ký mật khẩu mạnh, validation `display_name` và luồng Google OAuth (`127.0.0.1:5173`):

| Thành phần | Kết quả | Coverage đo được | Phần chưa phủ / Ghi chú |
| --- | :---: | :---: | --- |
| Identity (`pytest`) | **73 / 73 PASS** (`15.12s`) | **99%** (`1,407` stmts, `16` miss) | 16 dòng fallback edge ở `postgres_repository.py`, `http_adapter.py`, `main.py` |
| Social (`compose.test`) | **46 / 46 PASS** (`5.79s`) | Test HTTP đen qua Gateway | `social/tests` gọi qua `gateway -> social` (container riêng; `security.py` 57% in-proc) |
| Chat (`tests/unit` / Full 4 tầng) | **39 / 39** (`2.27s`) / **106 / 106 PASS** (`26.71s`) | **61%** (unit) / **77%** (4 tầng, `1,003` stmts) | 226 dòng trong container `chat` xử lý qua HTTP/WS E2E; `tts.py` 94%, `summary.py` 100% |
| Web (`Vitest v8`, 13 files) | **156 / 156 PASS** (`2.81s`) | **39.5% Lines / 36.62% Stmts** (toàn `src/`), **~92.5%** nhóm `auth` + `lib` | UI panels (`ConversationPanel`, `FriendsPanel`, `ChatPage`) kiểm qua Playwright live E2E |

![Unit & Service Test Coverage](./charts/01_unit_coverage.png)

---

## 2. E2E & Integration Test (Pass 100%, 0 fail)

**Cách dựng:** Sinh collection tự động từ `openapi.yaml` qua `gen_newman_from_openapi.sh`, chạy trên stack Docker sạch bằng `suite_report.py e2e` (`75.40s`) và `suite_report.py integration` (`7.59s`), kèm `integration_social_chat_probe.mjs` và `chaos_cross_service.sh` (bao gồm kiểm thử live Google OAuth + Azure TTS).

| Bộ kiểm thử | Kết quả | Quy mô & Thời gian | Ghi chú kiểm chứng |
| --- | :---: | :---: | --- |
| Portman Chained E2E (`Integration Tests`) | **PASS** | 34 requests, 75 assertions, **0 failed** (`4.38s`) | Bao gồm bước `12f` gọi Azure TTS live trả `200 OK (19.96 kB MP3)` |
| Portman Variation (`Variation Tests`) | **PASS** | 51 requests, 115 assertions, **0 failed** (`2.96s`) | Kiểm chứng các nhánh lỗi `400/401/404/422` theo hợp đồng OpenAPI |
| Schemathesis -> Newman Fuzz (`10x10`) | **PASS** | 100 requests, 100 assertions, **0 failed** (`4.82s`) | Kiểm tra payload ngẫu nhiên không gây `5xx` trên Gateway |
| Full Black-Box (`01_auth`, `02_social`, `03_chat`, `e2e_identity`, `ws/e2e_chat`, Playwright `full-live`) | **PASS** | Toàn bộ API + WebSocket + UI trình duyệt (`63.23s`) | Chạy trên stack sạch; `01_auth` kiểm chứng `302` Google start & `400` exchange |
| Integration Suite (`schema_check`, `security_identity`, `chaos_redis_outbox`, `live_google_azure_probe`) | **PASS** | **4 / 4 PASS** (`7.59s`) | Google OAuth live boundary (`302`/`400`/`401` single-use) & Azure TTS live `200 MP3` (2 giọng) |
| Cross-Service Integration & Chaos (`integration_social_chat_probe`, `chaos_cross_service`) | **PASS** | 5/5 chặng + 2/2 Chaos `503` | Ghi nhận 1 finding nhẹ: `POST /api/v1/tts` với `voice="-"` trả `503` thay vì `422` |

*(Ghi chú phạm vi tự động hóa: bước đăng nhập tài khoản Google thật bằng giao diện consent của Google vẫn cần thao tác người dùng do chính sách chống bot/MFA của Google; phần boundary PKCE, cookie, `redirect_uri`, exchange `code` giả với Google thật và single-use `state` đều đã được test live tự động).*

![Live Integration & API Coverage via Nginx Gateway](./charts/02_integration_api_coverage.png)

![API, Integration & E2E Verification Summary](./charts/03_schemathesis_issues.png)

---

## 3. Đo đạc Hiệu năng (Locust — 5 loại test & 4 Golden Signals)

**Cách dựng Workload (`LOCUST_SCOPE=all`):** Mỗi VU đăng ký (mật khẩu chuẩn mạnh mới), login, gọi Identity (`v1/v2` profile, `lookup`, `refresh`), Social (kết bạn, mở direct, list conversations/friends/members) và Chat (history, search, read-state, WebSocket `ws_send_ack`). Thời lượng thu gọn theo tỷ lệ cho môi trường Docker local; đồng thời chạy thêm `suite_report.py locust` (`85.53s`) để đo chi tiết từng endpoint và kiểm tra SLO (`Availability >= 99%`, `p99 < 300ms` ở tải chuẩn: đạt **100% Availability**, `p99 = 66.0ms`).

| Loại Test (Kịch bản thực nghiệm) | ① Latency Thành công `p50 / p95 / p99` | ① Latency Lỗi | ② Traffic (`RPS`, `Peak VUs`) | ③ Errors (`Data 4xx / Timeout / 5xx`) | ④ Saturation (`Peak CPU`, `RAM`, `Outbox pending`, `DB active`) |
| --- | :---: | :---: | :---: | :---: | --- |
| **Load** (`25 VUs`, `17.47s`) | **9.2 / 33.9 / 106.4 ms** | `0` fails (`-`) | **93.5 RPS** (`1,634` reqs, `25` VU) | **0.000%** (`0 / 0 / 0`) | `identity` CPU **22.7%** (`70M`), `chat` `21.7%` (`325M`), Outbox=`0`, DB=`0` |
| **Stress** (`40→100→150 VUs`, `22.42s`) | **10.5 / 134.3 / 476.8 ms** | `0` fails (`-`) | **380.6 RPS** (`8,534` reqs, `150` VU) | **0.000%** (`0 / 0 / 0`) | `identity` CPU **69.4%** (`78M`), `chat` `67.9%` (`330M`), Outbox=`0`, DB=`0` |
| **Spike** (`10→160→10 VUs`, `18.20s`) | **20.1 / 487.7 / 1199.7 ms** | `1` fail: **1515.3 ms** | **311.9 RPS** (`5,676` reqs, `160` VU) | **0.018%** (`0 / 0 / 1`) | `chat` CPU **94.9%** (`331M`), `identity` `73.3%` (`82M`), Outbox=`0`, DB=`0` |
| **Soak** (`20 VUs`, `27.46s`) | **11.2 / 23.6 / 80.7 ms** | `0` fails (`-`) | **76.7 RPS** (`2,106` reqs, `20` VU) | **0.000%** (`0 / 0 / 0`) | `identity` CPU **35.4%** (`80M`), `chat` `17.1%` (`332M`), Outbox=`0`, DB=`0` |
| **Breakpoint** (`20→260 VUs`, `22.48s`) | **17.2 / 469.4 / 770.0 ms** | `0` fails (`-`) | **428.2 RPS** (`9,627` reqs, `260` VU) | **0.000%** (`0 / 0 / 0`) | `chat` CPU **96.1%** (`336M`), `identity` **93.6%** (`85M`), Outbox=`0`, DB=`0` |

![WebChat SOA — 5 Locust Test Types & 4 Golden Signals](./charts/06_locust_5types_4signals.png)

![WebChat SOA Full-System Performance](./charts/04_locust_system_perf.png)

**Vấn đề hiệu năng & Giải pháp:**
1. **Nghẽn `PBKDF2` & `single worker` Identity (`CPU 93.6%` ở Breakpoint):** `PBKDF2-HMAC-SHA256` tốn CPU trên worker đơn làm tăng độ trễ dây chuyền khi số lượng `/register` + `/login` tăng vọt. -> **Giải pháp:** Chạy `uvicorn --workers 4`, chuyển hash sang `asyncio.to_thread(...)`, và cache lookup user trên Redis.
2. **Nghẽn `single worker` WebSocket & Spike 5xx (`chat` CPU `94.9%–96.1%`, `1` lỗi `1515.3 ms` khi dồn 160 VU trong Spike):** -> **Giải pháp:** Scale Chat theo chiều ngang kết hợp Redis Pub/Sub cho WebSocket và nới connection pool asyncpg/Keep-Alive ở Nginx Gateway.

---

## 4. Security Review

- **Authentication & Authorization:** `PBKDF2-HMAC-SHA256` (210.000 vòng, salt riêng), JWT `HS256` tách audience `webchat` (`3600s`) và `*-internal` (`60s`), Refresh Token Rotation + reuse revocation, `RedisSessionRevocationStore` hủy access token khi `revoke_all`, Google OAuth 2.0 + PKCE (`S256`) + cookie `HttpOnly`/`SameSite=Lax` + single-use `state`. Frontend tự động xoay vòng qua `/auth/refresh`, hủy phiên qua `/auth/logout` và `/auth/revoke`. Gateway chặn `/internal/*` (`404`); Social/Chat kiểm tra quyền bạn bè/nhóm & pre-bind attachment (`403/404`, fail-closed `503`), xác thực JWT cục bộ ở từng service.
- **Input Validation & Dữ liệu nhạy cảm:** Validate regex `username`, mật khẩu mạnh khi đăng ký (`8–128` ký tự, cấm khoảng trắng/ký tự điều khiển, đủ hoa/thường/số/đặc biệt trên cả OpenAPI, Identity và React UI), `display_name` (cấm `\x00` và toàn space), Pydantic `extra="forbid"`, upload `10MB` audio / `25MB` file + magic bytes. `Settings.__post_init__()` bắt buộc 3 khóa độc lập `JWT_SECRET`, `SERVICE_JWT_SECRET`, `REFRESH_TOKEN_PEPPER` dài >=32 ký tự và không chứa chuỗi yếu ở mọi môi trường, mặc định `IDENTITY_ENV=production`, kèm `scripts/init_env.py` (`chmod 0o600`), ẩn stacktrace dưới `503/500`, bật headers `nosniff`, `DENY`, `no-referrer`, `no-store`.
- **Minh họa kiểm thử trái phép & IDOR (đều PASS qua Gateway):** Thiếu token 22 APIs (`401`), JWT `alg=none`/sai secret/sai `aud`/sau `revoke_all` (`401`), traversal `/internal/` (`404`), Google exchange thiếu/sai cookie/replay state (`400`), User C accept lời mời A->B (`403/404`), User D xem nhóm người ngoài (`404`), tải attachment trước khi gửi (`404`), cross-user `revoke` (`revoked: 0`), cùng `test_config.py` chặn khóa yếu/trùng khi khởi động Identity.
- **Rate Limiting & Logging:** Nginx biên `100r/s` (`burst=500`, `429`) + Identity khóa brute-force login `8 lần / 60s` (`429 RATE_LIMITED`); Identity chuẩn hóa `X-Request-ID` (lọc XSS/SQLi về UUIDv4) và trả header `Allow` trên lỗi `405`, không log password/token/body.

![WebChat SOA Security Verification & Risk Assessment](./charts/05_security_controls_matrix.png)

| Mã | Mức độ | Rủi ro | Khuyến nghị |
| :---: | :---: | --- | --- |
| **R1** | Cao | PBKDF2 đồng bộ trên 1 worker gây nghẽn CPU khi spike (`/register` + `/login` chạm `93.6% CPU`) | Bật `--workers 4`, chuyển hash sang `asyncio.to_thread(...)` và cache read-through trên Redis |
| **R2** | Cao | Social/Chat xác thực JWT cục bộ nên phiên sau `logout`/`revoke_all` hoặc WebSocket mở vẫn sống tới hết TTL | Đồng bộ revocation store dùng chung cho Gateway/Social/Chat và đóng WebSocket theo sự kiện thu hồi |
| **R3** | Trung bình | Dùng chung key `HS256` (`TTL 3600s`) và lưu `accessToken`/`refreshToken` trong `sessionStorage` dễ lộ nếu dính XSS | Giảm TTL còn `900s` hoặc chuyển `RS256/EdDSA`, siết CSP và cân nhắc cookie `HttpOnly` cho refresh token |
| **R4** | Trung bình | Social & Chat (`/tts`, `/summary`, upload, WS) chưa có rate limit riêng theo người dùng | Thêm Redis token-bucket cho upload/AI/TTS/WS |
| **R5** | Thấp | `POST /api/v1/tts` chưa chặn `voice="-"` ở `422` (rơi xuống `503`) | Siết regex `voice` ở `tts.py` và `openapi.yaml` |
| **R6** | Thấp | Chat và Social còn thiếu middleware `X-Request-ID` và header `Allow` trên lỗi `405` | Bổ sung middleware correlation và handler `405` đồng bộ với Identity |
