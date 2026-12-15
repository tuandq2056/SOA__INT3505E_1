# Báo cáo Kiểm thử, Hiệu năng & Bảo mật — WebChat SOA

**Cách dựng & Môi trường:** Chạy hệ thống 10 container Docker Compose (`identity`, `social`, `chat`, `web`, 3x Postgres 16, Redis 7, MinIO, Ollama) qua Nginx Gateway (`http://127.0.0.1:8080`) trên Linux `7.3.3-200.fc44.x86_64`, CPU `Intel Core i5-12450HX` (12 threads), RAM `19 GiB`.

---

## 1. Unit Test (Đã fix xanh 100%)

Đã sửa lệch `pattern` cho `display_name` trong `openapi.yaml` (cấm chuỗi toàn whitespace và `\x00`), đưa toàn bộ Unit Test về **0 fail**:

| Thành phần | Kết quả | Coverage | Phần chưa phủ ở Unit |
| --- | :---: | :---: | --- |
| Identity (`pytest`) | **57 / 57 PASS** | **99%** (`1,374` stmts, `16` miss) | 16 dòng fallback edge |
| Social (`compose.test`) | **46 / 46 PASS** | **93%** (`636` stmts, `45` miss) | 45 dòng nhánh lỗi hiếm |
| Chat (`tests/unit` / Full 4 tầng) | **31 / 31** / **98 / 98 PASS** | **53%** (unit) / **93%** (đủ 4 tầng) | `models.py`/DB/MinIO/WS nằm ở tầng sau |
| Web (`Vitest v8`, 11 files) | **148 / 148 PASS** | **88.37% Lines / 83.06% Stmts** | UI pages kiểm qua Playwright; `AttachmentMessage` 58.5% |

![Unit & Service Test Coverage](./charts/01_unit_coverage.png)

---

## 2. E2E Test (Portman, Schemathesis, Newman, WebSocket, Playwright)

Cách dựng: Sinh tự động Postman collection từ `openapi.yaml` qua `gen_newman_from_openapi.sh`, sau đó chạy `suite_report.py e2e` qua Nginx Gateway `:8080`.

| Bước E2E | Kết quả | Quy mô |
| --- | :---: | --- |
| 1. Portman Chained E2E (`Integration Tests`) | **PASS** | 33 requests, 74 assertions (0 failed) |
| 2. Portman Variation (`Variation Tests`) | **FAIL (1/109 asserts)** | 50 requests, 109 assertions, **1 assertion failed** |
| 3. Schemathesis -> Newman Fuzz (`10x10`) | **PASS** | 100 requests, 100 assertions (0 failed) |
| 4. Full Black-Box (`01_auth`, `02_social`, `03_chat`, `e2e_identity`, `ws/e2e_chat`, Playwright `full-live`) | **PASS** | 57.29s (toàn bộ API + WS + UI trình duyệt đạt) |

**Chi tiết Case E2E bị FAIL:**
- **Tên case:** `Variation Tests / Chat Variations / Synthesize a spoken version of text using Azure Speech[Unauthorized without Bearer token (401)]`
- **Mô tả case:** Gọi endpoint Text-to-Speech khi không gửi `Authorization: Bearer ...` để kiểm tra phản hồi `401 Unauthorized`.
- **Fail ở request nào:** `POST /api/v1/tts`
- **Nguyên nhân:** Server trả đúng `401` kèm JSON `application/json`, nhưng test script sinh bởi Portman vẫn giữ assertion mặc định `Content-Type is audio/mpeg` của HTTP `200`.

*(Ngoài ra ở tầng Integration/API: 5 script `schema_check`, `security_identity_probe`, `integration_social_chat_probe`, `chaos_redis_outbox`, `chaos_cross_service` đều **PASS**, đạt độ phủ live qua Gateway **Identity 70% · Social 83% · Chat 78%**; phần chưa test live gồm Google OAuth thật và Azure TTS thật do tắt/thiếu API key trong môi trường test.)*

![Live Integration & API Coverage via Nginx Gateway](./charts/02_integration_api_coverage.png)

![API Test Suites & Schemathesis Issue Breakdown](./charts/03_schemathesis_issues.png)

---

## 3. Đo đạc Hiệu năng (Locust — 5 loại test & 4 Golden Signals)

**Cách dựng Workload (`LOCUST_SCOPE=all`):** Mỗi VU đăng ký, login, gọi Identity (`v1/v2` profile, `lookup`, `refresh`), Social (kết bạn, mở direct, list conversations/friends/members) và Chat (history, search, read-state, WebSocket `ws_send_ack`). Do chạy local Docker, thời lượng được thu gọn theo tỷ lệ từ bộ mẫu chuẩn (Load 100u/30p, Stress 100→500u/10p, Spike 0→1000u/10s, Soak 50u/6–24h, Breakpoint 10→2000u).

| Loại Test (Kịch bản thực nghiệm) | ① Latency Thành công `p50 / p95 / p99` | ① Latency Lỗi | ② Traffic (`RPS`, `Peak VUs`) | ③ Errors (`Data 4xx / Timeout / 5xx`) | ④ Saturation (`Peak CPU`, `RAM`, `Outbox pending`, `DB active`) |
| --- | :---: | :---: | :---: | :---: | --- |
| **Load** (`25 VUs`, 17.5s) | **8.5 / 29.4 / 81.0 ms** | `0` fails | **91.9 RPS** (`1,605` reqs, `25` VU) | **0.00%** (`0 / 0 / 0`) | `identity` CPU **50.2%** (`88M`), `chat` `15.6%` (`232M`), Outbox=`0`, DB=`0` |
| **Stress** (`40→100→150 VUs`, 22.4s) | **12.6 / 182.0 / 426.1 ms** | `0` fails | **369.1 RPS** (`8,283` reqs, `150` VU) | **0.00%** (`0 / 0 / 0`) | `chat` CPU **116.0%** (`255M`), `identity` `72.9%` (`89M`), Outbox=`0`, DB=`0` |
| **Spike** (`10→160→10 VUs`, 18.2s) | **17.4 / 558.5 / 1028.0 ms** | `0` fails | **324.3 RPS** (`5,911` reqs, `160` VU) | **0.00%** (`0 / 0 / 0`) | `identity` CPU **80.5%** (`89M`), `chat` `78.3%` (`256M`), Outbox=`0`, DB=`0` |
| **Soak** (`20 VUs`, 27.4s) | **9.0 / 24.9 / 71.7 ms** | `0` fails | **77.8 RPS** (`2,133` reqs, `20` VU) | **0.00%** (`0 / 0 / 0`) | `identity` CPU **39.2%** (`88M`), `chat` `11.9%` (`256M`), Outbox=`0`, DB=`0` |
| **Breakpoint** (`20→260 VUs`, 22.5s) | **33.1 / 537.8 / 1019.6 ms** | `0` fails | **386.9 RPS** (`8,712` reqs, `260` VU) | **0.00%** (`0 / 0 / 0`) | `chat` CPU **96.1%** (`259M`), `identity` **95.9%** (`91M`), Outbox=`0`, DB=`0` |

![WebChat SOA — 5 Locust Test Types & 4 Golden Signals](./charts/06_locust_5types_4signals.png)

![WebChat SOA Full-System Performance](./charts/04_locust_system_perf.png)

**Vấn đề hiệu năng & Giải pháp:**
1. **Nghẽn event loop do PBKDF2 (`identity` CPU 95.9%):** Thuật toán `PBKDF2` (`210,000` vòng) chạy đồng bộ trên `1` worker Identity làm kẹt luôn `GET /v2/users/me` (`p95` nhảy `20ms -> 1,700ms` khi stress). -> **Giải pháp:** Chuyển PBKDF2 sang `asyncio.to_thread(...)`, chạy `--workers 4`, cache lookup user trên Redis.
2. **Nghẽn single worker WebSocket (`chat` CPU 96.1%–116.0%):** `chat` chạy `--workers 1` và các VU trong `locustfile.py` dồn vào 1 phòng `_ANCHOR_USER`. -> **Giải pháp:** Tách cặp phòng trong script đo tải và scale Chat bằng Redis Pub/Sub cho WebSocket.

---

## 4. Security Review

- **Authentication & Authorization:** `PBKDF2-HMAC-SHA256`, JWT `HS256` tách audience `webchat` (`3600s`) và `*-internal` (`60s`), Refresh Token Rotation + reuse revocation, `RedisSessionRevocationStore` hủy access token khi `revoke_all`, cookie Google OAuth gắn `HttpOnly`/`SameSite=Lax`. Gateway chặn `/internal/*` (`404`); Social/Chat kiểm tra quyền bạn bè/nhóm & pre-bind attachment (`403/404`, fail-closed `503`).
- **Input Validation & Dữ liệu nhạy cảm:** Validate regex `username`, code-point `password`, `display_name` (cấm `\x00`), Pydantic `extra="forbid"`, stream limit `10MB` audio / `25MB` file + `ffprobe` codec, `validate_production_secrets()` chặn secret yếu ở production, ẩn stacktrace dưới `503/500`, bật headers `nosniff`, `DENY`, `no-referrer`, `no-store`.
- **Minh họa kiểm thử trái phép & IDOR (đều PASS qua Gateway):** Thiếu token 22 APIs (`401`), JWT `alg=none`/sai secret/sai `aud`/sau `revoke_all` (`401`), traversal `/internal/` (`404`), User C accept lời mời A→B (`403/404`), User D xem nhóm người ngoài (`404`), tải attachment trước khi gửi (`404`), cross-user `revoke` (`revoked: 0`).
- **Rate Limiting & Logging:** Nginx biên `100r/s` (`burst=500`, `429`) + Identity khóa brute-force login `8 lần / 60s` (`429 RATE_LIMITED`); `X-Request-ID` lọc XSS/SQLi về UUIDv4, không log password/token/body.

![WebChat SOA Security Verification & Risk Assessment](./charts/05_security_controls_matrix.png)

| Mã | Mức độ | Rủi ro | Khuyến nghị |
| :-: | :-: | --- | --- |
| **R1** | Cao | PBKDF2 đồng bộ trên 1 worker gây nghẽn DoS CPU qua `/login` | Chạy `asyncio.to_thread(...)`, bật `--workers 4` |
| **R2** | Cao (deploy) | Có dev secret mặc định nếu quên `ENVIRONMENT=production` | Bỏ fallback default secret ở production & check trong CI |
| **R3** | Trung bình | Dùng chung key `HS256` với access TTL `3600s` | Giảm TTL còn `900s` hoặc dùng `RS256/EdDSA` |
| **R4** | Trung bình | Social & Chat (`/tts`, `/summary`, upload, WS) chưa có rate limit riêng | Thêm Redis token-bucket cho upload/AI/TTS/WS |
| **R5** | Thấp–TB | `POST /api/v1/tts` chưa chặn `voice="-"` ở `422`; Portman `401` giữ check `audio/mpeg` | Siết regex `voice` ở `tts.py` và sửa `portman-config.json` cho variation `401` của TTS |
| **R6** | Thấp | `405` thiếu header `Allow` (`ST204`); Social/Chat chưa kế thừa `X-Request-ID` đồng bộ | Giữ header `Allow` ở handler `405` và gắn middleware correlation |
