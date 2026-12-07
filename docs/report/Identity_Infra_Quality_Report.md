# Báo cáo Chất lượng, Bảo mật, Hiệu năng & Vòng đời API (Infra + Identity)

**Phạm vi:** Nginx API Gateway (`:8080`), Identity Service (`:8001`), Redis Transactional Outbox, OpenAPI/AsyncAPI Contracts & CI Pipeline  
**Phụ trách:** Đinh Quang Tuân (`24021654`)  
**Nhánh / Mốc:** `feat/infra-identity` — Chuẩn bị đánh giá Giai đoạn 1 (Tuần 14) & Final Defense (Tuần 15)

---

## 1. Kiến trúc, API Design Patterns & Trade-offs

### 1.1 Kiến trúc Hexagonal (ADR 0001) & Phân tách tầng
- **Domain (`app/domain/`)**: thuần Python, không phụ thuộc FastAPI/SQLAlchemy/Redis (được kiểm tra tự động bằng `webchat/scripts/check_domain_rules.py`). Chứa `UserRecord`, `RefreshTokenRecord`, `DomainError`, `Ports`, `PBKDF2/JWT/PKCE`, validation Unicode code points.
- **Application (`app/application/use_cases.py`)**: điều phối nghiệp vụ (`RegisterUserUseCase`, `LoginUserUseCase`, `RefreshSessionUseCase`, `LogoutUseCase`, `RevokeTokensUseCase`, `GoogleOAuthUseCase`, `GetCurrentUserUseCase`, `DispatchOutboxUseCase`).
- **Adapters (`app/adapters/`)**: Inbound REST (`http_adapter.py`) + Outbound PostgreSQL/SQLite (`postgres_repository.py`), Google OAuth (`google_oauth_adapter.py`), Redis Pub/Sub + Revocation + Rate Limiter (`redis_adapter.py`), JWT/PBKDF2 (`security_adapter.py`).

### 1.2 Các API Design Patterns đã triển khai
1. **API Gateway + Request Correlation (`X-Request-ID`)**: Nginx (`webchat/gateway/nginx.conf`) làm cổng vào duy nhất, chặn `/internal/*` trả JSON `404`, chuẩn hoá `X-Request-ID` sang UUIDv4 chống header injection, giữ `keepalive 32` tới upstream, và trả `ErrorResponse` thống nhất ngay cả ở `413`/`429`/`502`/`504`.
2. **Refresh Token Rotation + Family Reuse Detection**: Refresh token lưu dưới dạng HMAC-SHA256 hash theo `family_id`. Mỗi lần `/refresh` đánh dấu token cũ đã thu hồi và cấp token mới trong cùng `family_id`; nếu phát hiện reuse (token cũ bị dùng lại), toàn bộ family bị thu hồi ngay (`401 UNAUTHENTICATED`).
3. **Transactional Outbox (Zero-Event-Loss)**: Khi tạo user / thu hồi phiên, sự kiện (`identity.user.created`, `identity.session.revoked`) được ghi trong cùng transaction DB vào bảng `identity_outbox`, rồi background worker relay sang Redis Pub/Sub (`identity.events`).
4. **Standardized Error Envelope**: Mọi lỗi HTTP đều dùng chung schema `ErrorResponse { request_id, error: { code, message, fields?, related_id? } }`.

### 1.3 Trade-offs kỹ thuật chính
- **HS256 Dual-Secret (`jwt_secret` vs `service_jwt_secret`) + Redis Revocation Store**: chọn verify JWT stateless để Social/Chat không phải gọi HTTP về Identity ở mọi request, nhưng bổ sung `RedisSessionRevocationStore` (`jti` + `revoked_before_ms`) để khi user gọi `/logout` (kèm Bearer) hoặc `/revoke` (`revoke_all: true`) thì access token cũ chết ngay lập tức trước TTL `3600s`.
- **PBKDF2-HMAC-SHA256 (210,000 iterations)**: bảo vệ tốt trước brute-force offline nhưng tạo tải CPU cao khi login đồng thời (đã đo và phân tích ở mục 3).

---

## 2. Kết quả Kiểm thử & Coverage (Automated Testing Evidence)

### 2.1 Tổng hợp Test Suite Identity (`pytest --cov=app`)
Lệnh đo thực tế:
```bash
pytest --cov=app --cov-report=term-missing -v webchat/services/identity/tests
```
- **Tổng số test Identity:** **42 / 42 PASSED** (0 failed, 0 skipped, `12.34s`).
- **Code Coverage:** **88%** (`1,310` statements, `151` missed):
  - `domain/` (`models`, `ports`, `validation`, `security`): **94%–100%**
  - `schemas.py`, `models.py`, `config.py`, `security_adapter.py`: **100%**
  - `postgres_repository.py`: **99%**, `deps.py`: **98%**, `application/use_cases.py`: **96%**
  - *Phần chưa phủ trong pytest offline:* Các nhánh kết nối `redis.asyncio` trực tiếp trong `redis_adapter.py` (`54%`) và `_relay_loop()` trong `main.py` (`77%`) được kiểm chứng khi chạy Docker Compose qua `webchat/apitest/chaos_redis_outbox.sh` và `k6_identity_stress.js`.

### 2.2 Các lớp kiểm thử chuyên sâu đã chạy
| Lớp kiểm thử | Công cụ | Kết quả đo được |
|---|---|---|
| Contract & Architecture rules | `check_domain_rules.py`, `check_shared.py` | **PASSED** (`29` unique operations, `additionalProperties: false`) |
| Lint | `ruff check webchat/services/identity` | **All checks passed** |
| Contract Fuzzing | **Schemathesis 4.33.4** (`--checks all`, cả khi Google tắt `501` và bật) + **Hypothesis** | **PASSED** (0 server errors `500`, zero secret/traceback leaks) |
| Concurrency & Race | `pytest-asyncio` (`50x` case-insensitive `register`, `20x` `refresh` race, `20x` OAuth `state` race) | **PASSED** (chỉ 1 winner, 0 duplicate/hijack) |
| Live OWASP & Security Probe | `node webchat/apitest/security_identity_probe.mjs` | **EXIT 0 (`SECURITY_IDENTITY_PROBE_OK`)** |
| Load & Soak (Docker) | **Grafana k6** (`webchat/apitest/k6_identity_stress.js`) | Cấu hình ngưỡng `p(95)<250ms` (`/users/me`), `identity_confusion_errors == 0`, chạy qua `make test-identity-k6` / CI |
| Broker Outage Chaos (Docker) | `webchat/apitest/chaos_redis_outbox.sh` | Tắt Redis giữa chừng -> đăng ký vẫn `201` -> bật Redis lại -> relay hết 3/3 event |

### 2.3 Danh sách các lỗi thật đã phát hiện & sửa nhờ Fuzzing / Audit
1. **Body JSON không hợp lệ UTF-8 trả `400` thay vì `422`**: phát hiện bởi Schemathesis (`ST103`), sửa ở `main.py` (`http_error_handler` map sang `422 VALIDATION_ERROR`).
2. **`RevokeRequestSchema.revoke_all` nhận số `0`/`1` do ép kiểu lỏng của Pydantic**: phát hiện bởi Schemathesis (`ST201`), sửa bằng `StrictBool`.
3. **`{"refresh_token": null}` được chấp nhận và vô tình thu hồi hết phiên**: phát hiện bởi Schemathesis (`ST201`), sửa bằng `@field_validator` chặn explicit `null`.
4. **`405 Method Not Allowed` làm mất header `Allow` theo RFC 9110**: phát hiện bởi Schemathesis (`ST204`), sửa giữ nguyên `exc.headers`.
5. **Gateway `/internal/` trả HTML 404 mặc định**: sửa `nginx.conf` trả JSON `ErrorResponse` `404 NOT_FOUND` kèm `X-Request-ID`.
6. **Chưa có brute-force lockout trên `/login`**: bổ sung `LoginRateLimiterPort` trả `429 RATE_LIMITED` + `Retry-After`.
7. **JWT Access Token còn hiệu lực tới hết 3600s sau `revoke_all`**: bổ sung `iat_ms` + `SessionRevocationPort` (`jti` / `revoked_before_ms`).
8. **`bool("false") == True` trong `email_verified` của Google OAuth**: sửa chặt thành `info.get("email_verified") is True` và kiểm tra `nonce` trong `id_token`.

---

## 3. Đánh giá Hiệu năng (Performance Evidence)

### 3.1 Điều kiện thực nghiệm & Kết quả đo thật (`ApacheBench /usr/bin/ab`)
- **Môi trường đo:** Local Linux, Uvicorn ASGI (`1` worker), SQLite WAL (`busy_timeout=5000`).
- **Benchmark 1 — Stateless JWT Verification (`GET /api/v2/users/me`, `n=300`, `concurrency=20`):**
  - Throughput: **446.45 req/s**
  - Failed requests: **0 / 300 (0.00%)**
  - Latency: **p50 = 43 ms**, **p95 = 55 ms**, **p99 = 60 ms**, max = **62 ms**
- **Benchmark 2 — CPU-bound Credential Hashing (`POST /api/v1/auth/login`, `n=100`, `concurrency=10`):**
  - Throughput: **30.98 req/s**
  - Failed requests: **0 / 100 (0.00%)**
  - Latency: **p50 = 206 ms**, **p95 = 876 ms**, **p99 = 2,837 ms**

### 3.2 Nhận diện vấn đề hiệu năng & Giải pháp cải tiến
- **Nút thắt phát hiện được:** `verify_password` chạy **PBKDF2 210,000 vòng** đồng bộ CPU trên event loop ở single-worker khiến `p95` nhảy từ `55 ms` (stateless JWT) lên `876 ms` khi `10` login đồng thời, và trở thành điểm dễ bị DoS nếu không có rate limit.
- **Giải pháp đã áp dụng:**
  - Nginx `keepalive 32` + `asyncpg` pool tuning (`pool_size=10`, `max_overflow=20`, `pool_pre_ping=True`).
  - Nginx `limit_req_zone` (`rate=100r/s`, `burst=250`) + `LoginRateLimiter` (`429`) chặn spam brute-force ngay từ biên.
- **Hướng cải tiến tiếp theo:** Đẩy `pbkdf2_hmac` sang `asyncio.to_thread(...)` + chạy `--workers 4` trong production container để tránh block event loop cho các endpoint nhẹ (`/users/me`, `/healthz`).

---

## 4. Security Review

| Hạng mục | Cơ chế bảo vệ đã triển khai | Bằng chứng kiểm thử |
|---|---|---|
| **Authentication** | PBKDF2 210k + random 16B salt + `hmac.compare_digest`; Login trả cùng lỗi `401 INVALID_CREDENTIALS` chống enumeration | `test_domain.py`, `test_security_jwt_tampering_enumeration_and_header_injection` |
| **Authorization & Token Isolation** | HS256 dual-secret tách `aud=webchat` và `aud=identity-internal`; `alg=none` & `iss` giả bị từ chối `401`; `/auth/revoke` chặn user B thu hồi token user A | `test_identity_integrity_and_anti_hijack_invariants`, `security_identity_probe.mjs` |
| **Google OAuth** | Authorization Code + PKCE S256 + `wc_google_flow` HttpOnly cookie + single-use DB `state`; resolve theo `(provider, sub)` không gộp theo email; `email_verified is True` | `test_concurrent_google_oauth_state_race_20x`, `test_security_hardening_...` |
| **Rate Limiting & Headers** | Nginx `limit_req` + app brute-force `429` + `Retry-After`; `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Cache-Control: no-store` trên `/api/v1/auth/*` | `nginx.conf`, `security_identity_probe.mjs` |
| **Secret Guard & Scans** | `validate_production_secrets()` chặn boot production với secret yếu; CI chạy `Gitleaks` & `Trivy` | `.github/workflows/webchat-checks.yml`, `test_security_hardening_...` |

---

## 5. Quản lý Vòng đời API (`v1 -> v2`) & Developer Experience

### 5.1 Chiến lược Versioning & Kịch bản `v1 -> v2`
- **URI Major Versioning (`/api/v1/...`, `/api/v2/...`)**: Không sửa cấu trúc phá vỡ (breaking changes) trên `v1` vì toàn bộ schema đặt `additionalProperties: false` (`check_shared.py` và `Schemathesis` kiểm soát tự động).
- **Ví dụ thực tế đã triển khai (`GET /api/v1/users/me` -> `GET /api/v2/users/me`)**:
  - `GET /api/v1/users/me`: giữ nguyên 100% `{ id, username }` (tương thích hoàn toàn với `Social`, `Chat`, `Web`), đồng thời trả chuẩn **RFC 8594** deprecation headers:
    - `Deprecation: true`
    - `Sunset: Wed, 01 Jul 2026 00:00:00 GMT`
    - `Link: </api/v2/users/me>; rel="successor-version"`
  - `GET /api/v2/users/me`: mở rộng trả `PublicUserV2` `{ id, username, auth_provider, created_at }` (`openapi.yaml` + `nginx.conf` đã định tuyến `/api/v2/users`).
- **Quy trình thông báo & Migration cho Consumer:**
  1. Phát hành `v2` song song `v1`, cập nhật `openapi.yaml` + Swagger UI + Changelog.
  2. Bật `deprecated: true` trên `v1` và phát header `Deprecation`/`Sunset`/`Link` để SDK/client log cảnh báo.
  3. Theo dõi lưu lượng `v1` qua Nginx access log (`$request` + `upstream_addr`) và `/metrics` trước ngày `Sunset`, rồi mới gỡ route `v1`.

### 5.2 Vận hành & Monitoring
- **Liveness / Readiness:** `GET /healthz` (process sống) và `GET /healthz/ready` (kiểm tra thật `SELECT 1` trên Postgres và `PING` trên Redis).
- **Metrics:** `GET /metrics` (định dạng Prometheus: `identity_users_total`, `identity_outbox_pending`, `identity_uptime_seconds`).
- **Sự cố Redis outage:** Identity vẫn nhận `register`/`login`/`refresh` qua PostgreSQL; `identity_outbox_pending` tăng tạm thời và tự xả về `0` khi Redis phục hồi.

### 5.3 Quickstart cho API Consumer
1. Đăng ký: `POST /api/v1/auth/register` (`{ username, password }`) -> `201 PublicUser`.
2. Đăng nhập: `POST /api/v1/auth/login` -> `200 TokenResponse { access_token, expires_in: 3600, refresh_token, user }`.
3. Gọi API bảo vệ: đính kèm `Authorization: Bearer <access_token>` (ví dụ `GET /api/v2/users/me`).
4. Gia hạn phiên: `POST /api/v1/auth/refresh` với `refresh_token` cũ để nhận cặp token mới (lưu ý token cũ bị thu hồi ngay).
5. Đăng xuất / thu hồi toàn bộ thiết bị: `POST /api/v1/auth/logout` hoặc `POST /api/v1/auth/revoke` (`{ "revoke_all": true }`).
