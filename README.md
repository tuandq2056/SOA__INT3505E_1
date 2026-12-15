# WebChat – Hệ thống nhắn tin trên trình duyệt (MVP)

WebChat là hệ thống nhắn tin thời gian thực trên trình duyệt theo kiến trúc **Service-Oriented Architecture (SOA)** kết hợp **Hexagonal Architecture (Ports & Adapters)**, gồm 3 dịch vụ độc lập (**Identity**, **Social**, **Chat** trên FastAPI), **Nginx API Gateway**, **Web Frontend** (React/TypeScript/Vite), cùng hạ tầng lưu trữ tách biệt (3 database PostgreSQL riêng, Redis 7, MinIO S3, Ollama LLM + Whisper).

---

## 1. Trạng thái MVP & Kiến trúc tổng quan

| Thành phần | Vị trí | Trạng thái & Phạm vi đã triển khai |
|---|---|---|
| **API Gateway** | [`webchat/gateway/nginx.conf`](webchat/gateway/nginx.conf) | Cổng vào duy nhất `:8080`, chặn `/internal/*` (JSON `404`), chuẩn hóa `X-Request-ID` UUIDv4, rate limit `/api/v1/auth` (`100r/s`), CORS, security headers, timeout `620s` cho route AI summary, keepalive `32`. |
| **Contract REST** | [`webchat/contracts/openapi.yaml`](webchat/contracts/openapi.yaml) | **OpenAPI 3.1.1** (`1.0.0`), **35 operations** (Identity 11, Social 11, Chat 11, Internal 2), toàn bộ object schema bật `additionalProperties: false`, hỗ trợ vòng đời `v1 -> v2` (RFC 8594). |
| **Contract WebSocket** | [`webchat/contracts/asyncapi.yaml`](webchat/contracts/asyncapi.yaml) | **AsyncAPI 3.0.0**, **7 operations / 11 messages** trên `/ws/v1/chat`, dùng chung `Message` và `ErrorCode` từ `openapi.yaml`. Bản bundle: [`asyncapi.bundled.yaml`](webchat/contracts/asyncapi.bundled.yaml). |
| **Identity Service** | [`webchat/services/identity`](webchat/services/identity) | Hexagonal (Domain thuần Python đạt `check_domain_rules.py`), Alembic migrations, JWT HS256 (`aud=webchat` & `aud=identity-internal`), Refresh Token Rotation + Family Reuse Detection, Redis Revocation + Login Rate Limiter, Transactional Outbox (`identity_outbox` -> Redis Pub/Sub), `GET/PATCH /api/v2/users/me` (`display_name`), Google OAuth PKCE (tùy chọn), `/healthz`, `/healthz/ready`, `/metrics`. |
| **Social Service** | [`webchat/services/social`](webchat/services/social) | Kết bạn hai chiều (idempotent invite, `409 INCOMING_REQUEST_EXISTS` kèm `related_id`, `PATCH` quyết định trạng thái, `DELETE` idempotent), chat riêng duy nhất theo cặp (`PUT`, chuẩn hóa `user_low < user_high`), chat nhóm nguyên tử + thêm thành viên (`Idempotency-Key` 24h), cursor pagination, Internal Permissions API. |
| **Chat Service** | [`webchat/services/chat`](webchat/services/chat) | WebSocket `/ws/v1/chat` (xác thực frame đầu ≤ 5s, commit DB + `conversation_counter` + `outbox` trong 1 transaction trước ACK, idempotency theo `client_message_id`), lịch sử/tìm kiếm NFC tiếng Việt phân trang theo `seq`, upload/download MinIO (file ≤ 25 MiB, audio ≤ 10 MiB / 300s qua `libmagic` & `ffprobe`), read-state & peer read receipt (`read_state.updated`), tóm tắt tin chưa đọc & theo khoảng thời gian (Ollama `qwen3:4b-instruct` + Whisper `base` chép lời tin thoại), TTS (`POST /api/v1/tts` Azure Speech). |
| **Web Frontend** | [`webchat/web`](webchat/web) | React + TypeScript + Vite (Nginx `:5173`), kết nối live REST & WebSocket, reconnect + backfill + pending replay (Issue #24), thu âm thoại (`MediaRecorder`), tự đọc tin mới (`Web Speech API` `vi-VN`), tóm tắt AI & đánh dấu chưa đọc. **145/145** Vitest unit tests pass. |
| **Tài liệu & Kiểm thử** | [`docs/`](docs/), [`webchat/apitest/`](webchat/apitest/) | Báo cáo tiến độ/chất lượng, Newman/Postman, Portman, Schemathesis, OWASP probe, Chaos Redis, k6, Locust & Playwright E2E. |

---

## 2. Cấu trúc thư mục

```text
.
├── Makefile                            # Lệnh chuẩn khởi chạy, seed, kiểm thử & đo tải
├── README.md                           # Tài liệu tổng hợp: API contract, ví dụ & hướng dẫn chạy lại
├── docs/
│   ├── frontend-contract-coverage.md   # Đối chiếu chi tiết frontend với OpenAPI/AsyncAPI
│   ├── report/                         # Báo cáo thiết kế tuần 12, chất lượng Identity & Báo cáo MVP
│   ├── demo/                           # Kịch bản demo fallback (Prism + Swagger UI + ảnh chụp)
│   └── slides/                         # Slide thuyết trình
└── webchat/
    ├── .env.example                    # Biến môi trường mẫu cho Docker Compose stack
    ├── docker-compose.yml              # 11 services: 3 Postgres, Redis, MinIO, Ollama, 3 backend, Gateway, Web
    ├── contracts/                      # openapi.yaml (35 ops), asyncapi.yaml (11 msgs), check_shared.py
    ├── gateway/                        # Nginx API Gateway (rate limit, security headers, X-Request-ID)
    ├── scripts/                        # check_domain_rules.py (kiểm tra thuần khiết Hexagonal ADR 0001)
    ├── services/
    │   ├── identity/                   # FastAPI + SQLAlchemy + Alembic + Redis + pytest/Schemathesis
    │   ├── social/                     # FastAPI + asyncpg + compose.test.yaml
    │   └── chat/                       # FastAPI + asyncpg + MinIO + Alembic + Whisper/Ollama + Azure TTS
    ├── apitest/                        # Newman, Portman, Schemathesis, k6, Locust, OWASP probe, Redis Chaos
    └── web/                            # React + TypeScript + Vite + Vitest + Playwright E2E
```

---

## 3. API Contract chi tiết

### 3.1 Quy ước chung, Versioning, Phân trang & Bảo mật

- **Base URL qua Gateway:** `http://127.0.0.1:8080`
  - Public REST: `/api/v1/...` và `/api/v2/...`
  - WebSocket: `ws://127.0.0.1:8080/ws/v1/chat`
  - Internal REST (chặn bởi Gateway trả `404` nếu gọi từ ngoài): `/internal/v1/...`
- **Định dạng dữ liệu:** JSON UTF-8, khóa `snake_case`, ID dạng UUID, thời gian theo chuẩn RFC 3339 UTC (hậu tố `Z`).
- **Xác thực (`bearerAuth` / `serviceAuth`):**
  - User JWT (HS256): `iss=webchat-identity`, `aud=webchat`, `sub=<user_uuid>`, `username`, `jti`, `iat`, `exp` (TTL `3600s`). Gửi qua header `Authorization: Bearer <access_token>`.
  - Service JWT (HS256): `aud=identity-internal` (Social -> Identity) hoặc `aud=social-internal` (Chat -> Social).
  - WebSocket: gửi token qua frame đầu `session.authenticate` trong vòng **5 giây** (không đặt token trên URL).
- **Quản lý vòng đời API (`v1 -> v2`):**
  - `GET /api/v1/users/me` giữ nguyên schema `PublicUser { id, username }` (`deprecated: true` trong OpenAPI) và trả header chuẩn **RFC 8594**:
    - `Deprecation: true`
    - `Sunset: Wed, 01 Jul 2026 00:00:00 GMT`
    - `Link: </api/v2/users/me>; rel="successor-version"`
  - `GET /api/v2/users/me` và `PATCH /api/v2/users/me` trả `PublicUserV2 { id, username, display_name, auth_provider, created_at }`.
- **Phân trang & Lọc:**
  - **Social (Cursor Pagination):** `limit` (mặc định `30`, `1..100`), `cursor` (mã hóa Base64 URL-safe), trả `next_cursor` (`null` khi hết trang). `GET /api/v1/friend-requests` hỗ trợ lọc `direction=incoming|outgoing` và `status=pending|accepted|declined|cancelled`.
  - **Chat (Seq Keyset Pagination):** `limit` (`1..100`), `before_seq` (lướt lịch sử cũ, trả `seq` giảm dần) hoặc `after_seq` + `through_seq` (bù tin khi reconnect, trả `seq` tăng dần), kèm `has_more`.
- **Cấu trúc lỗi chuẩn (`ErrorResponse`):** mọi lỗi HTTP (kể cả từ Nginx Gateway như `404`, `413`, `429`, `502`, `504`) đều trả:
  ```json
  {
    "request_id": "55000000-0000-4000-8000-000000000011",
    "error": {
      "code": "USERNAME_TAKEN",
      "message": "Username đã được sử dụng.",
      "fields": [{ "field": "username", "reason": "string_too_short" }],
      "related_id": "f1000000-0000-4000-8000-000000000001"
    }
  }
  ```
  (`fields` và `related_id` là tùy chọn; client rẽ nhánh theo `error.code`).

---

### 3.2 Danh mục toàn bộ 35 REST Operations (`openapi.yaml`)

#### A. Identity Service (11 operations)

| Method & Path | `operationId` | Auth | Tham số / Body | Mã phản hồi |
|---|---|---|---|---|
| `POST /api/v1/auth/register` | `register` | Public | Body: `Credentials` (`username`, `password`, optional `display_name`) | `201 PublicUser`, `409`, `422` |
| `POST /api/v1/auth/login` | `login` | Public | Body: `LoginRequest` (`username`, `password`) | `200 TokenResponse`, `401`, `422`, `429` |
| `POST /api/v1/auth/refresh` | `refreshToken` | Public | Body: `RefreshRequest` (`refresh_token`) | `200 TokenResponse`, `401`, `422` |
| `POST /api/v1/auth/logout` | `logout` | Public (optional Bearer) | Body: `RefreshRequest` | `204`, `422` |
| `POST /api/v1/auth/revoke` | `revokeTokens` | `bearerAuth` | Body: `RevokeRequest` (`refresh_token?`, `revoke_all?`) | `200 RevokeResponse`, `401`, `422` |
| `GET /api/v1/users/me` *(Deprecated)* | `getMe` | `bearerAuth` | — | `200 PublicUser`, `401` |
| `GET /api/v2/users/me` | `getMeV2` | `bearerAuth` | — | `200 PublicUserV2`, `401` |
| `PATCH /api/v2/users/me` | `updateMeV2` | `bearerAuth` | Body: `UpdateProfileV2Request` (`display_name`) | `200 PublicUserV2`, `401`, `422` |
| `GET /api/v1/users/by-username/{username}` | `getUserByUsername` | `bearerAuth` | Path: `username` (`3..32`) | `200 PublicUser`, `401`, `404`, `422` |
| `GET /api/v1/auth/google/start` | `googleStart` | Public | — | `302` (`Location`, `Set-Cookie`), `501` |
| `POST /api/v1/auth/google/exchange` | `googleExchange` | Public | Body: `GoogleExchange` + cookie `wc_google_flow` | `200 TokenResponse`, `400`, `401`, `422`, `501`, `503` |

#### B. Social Service (11 operations)

| Method & Path | `operationId` | Auth | Tham số / Body | Mã phản hồi |
|---|---|---|---|---|
| `GET /api/v1/friend-requests` | `listFriendRequests` | `bearerAuth` | Query: `direction`, `status`, `limit`, `cursor` | `200 FriendRequestPage`, `401`, `422` |
| `POST /api/v1/friend-requests` | `createFriendRequest` | `bearerAuth` | Body: `FriendRequestCreate` (`recipient_id`) | `201`/`200 FriendRequest`, `401`, `404`, `409`, `422`, `503` |
| `PATCH /api/v1/friend-requests/{request_id}` | `decideFriendRequest` | `bearerAuth` | Path: `request_id`; Body: `FriendRequestDecision` (`accepted\|declined\|cancelled`) | `200 FriendRequest`, `401`, `403`, `404`, `409`, `422` |
| `GET /api/v1/friends` | `listFriends` | `bearerAuth` | Query: `limit`, `cursor` | `200 UserPage`, `401`, `422` |
| `DELETE /api/v1/friends/{friend_id}` | `deleteFriend` | `bearerAuth` | Path: `friend_id` | `204`, `401`, `422` |
| `PUT /api/v1/conversations/direct/{friend_id}` | `putDirectConversation` | `bearerAuth` | Path: `friend_id` | `201`/`200 DirectConversation`, `401`, `403`, `422` |
| `POST /api/v1/conversations/groups` | `createGroupConversation` | `bearerAuth` | Header: `Idempotency-Key` (UUID); Body: `GroupCreate` | `201`/`200 GroupConversation`, `401`, `403`, `409`, `422` |
| `GET /api/v1/conversations` | `listConversations` | `bearerAuth` | Query: `limit`, `cursor` | `200 ConversationPage`, `401`, `422` |
| `GET /api/v1/conversations/{conversation_id}` | `getConversation` | `bearerAuth` | Path: `conversation_id` | `200 Conversation`, `401`, `404`, `422` |
| `GET /api/v1/conversations/{conversation_id}/members` | `listConversationMembers` | `bearerAuth` | Path: `conversation_id`; Query: `limit`, `cursor` | `200 UserPage`, `401`, `404`, `422` |
| `POST /api/v1/conversations/{conversation_id}/members` | `addGroupMembers` | `bearerAuth` | Path: `conversation_id`; Body: `GroupMembersAdd` | `200 GroupConversation`, `401`, `403`, `404`, `422` |

#### C. Chat Service (11 operations)

| Method & Path | `operationId` | Auth | Tham số / Body | Mã phản hồi |
|---|---|---|---|---|
| `POST /api/v1/conversations/{conversation_id}/attachments` | `uploadAttachment` | `bearerAuth` | Path: `conversation_id`; Multipart: `kind` (`audio\|file`), `file` | `201 Attachment`, `401`, `403`, `404`, `413`, `415`, `422`, `500`, `503` |
| `GET /api/v1/conversations/{conversation_id}/attachments/{attachment_id}/content` | `downloadAttachment` | `bearerAuth` | Path: `conversation_id`, `attachment_id` | `200` binary, `401`, `404`, `422`, `500`, `503` |
| `GET /api/v1/conversations/{conversation_id}/messages` | `listMessages` | `bearerAuth` | Path: `conversation_id`; Query: `limit`, `before_seq`, `after_seq`, `through_seq` | `200 MessagePage`, `401`, `404`, `422`, `503` |
| `GET /api/v1/conversations/{conversation_id}/messages/search` | `searchMessages` | `bearerAuth` | Path: `conversation_id`; Query: `q` (`1..200`), `limit`, `before_seq` | `200 MessagePage`, `401`, `404`, `422`, `503` |
| `POST /api/v1/conversations/{conversation_id}/read-state/open` | `openConversationReadState` | `bearerAuth` | Path: `conversation_id`; Body: `ConversationVisit` (`visit_id`) | `200 OpenReadState`, `401`, `404`, `422`, `503` |
| `GET /api/v1/conversations/{conversation_id}/read-state` | `getReadState` | `bearerAuth` | Path: `conversation_id` | `200 ReadState`, `401`, `404`, `422`, `503` |
| `PUT /api/v1/conversations/{conversation_id}/read-state` | `putReadState` | `bearerAuth` | Path: `conversation_id`; Body: `ReadStateUpdate` (`through_seq`) | `200 ReadState`, `401`, `404`, `422`, `503` |
| `GET /api/v1/conversations/{conversation_id}/read-state/receipt` | `getPeerReadReceipt` | `bearerAuth` | Path: `conversation_id` | `200 { peer_last_read_seq }`, `401`, `404`, `422`, `503` |
| `POST /api/v1/conversations/{conversation_id}/unread-summary` | `createUnreadSummary` | `bearerAuth` | Path: `conversation_id`; Body: `ConversationVisit` (`visit_id`) | `200 UnreadSummary`, `401`, `404`, `422`, `503` |
| `POST /api/v1/conversations/{conversation_id}/summary` | `createConversationSummary` | `bearerAuth` | Path: `conversation_id`; Body: `SummaryRange` (`start_at`, `end_before`, `limit`) | `200 MessageSummary`, `401`, `404`, `422`, `503` |
| `POST /api/v1/tts` | `synthesizeSpeech` | `bearerAuth` | Body: `{ text, voice? }` | `200 audio/mpeg`, `401`, `422`, `503` |

#### D. Internal Service-to-Service API (2 operations — bị Gateway chặn từ bên ngoài)

| Method & Path | `operationId` | Auth | Mô tả | Mã phản hồi |
|---|---|---|---|---|
| `GET /internal/v1/users/{user_id}` | `internalGetUser` | `serviceAuth` (`aud=identity-internal`) | Social xác minh user khi tạo lời mời kết bạn | `200 PublicUser`, `401`, `403`, `404`, `422` |
| `GET /internal/v1/conversations/{conversation_id}/members/{user_id}/permissions` | `internalGetPermissions` | `serviceAuth` (`aud=social-internal`) | Chat kiểm tra `{ can_read, can_send }` | `200 Permissions`, `401`, `403`, `404`, `422` |

---

### 3.3 WebSocket Contract (`asyncapi.yaml` — `/ws/v1/chat`)

Mọi frame là JSON UTF-8 ≤ 32 KiB (khung nhị phân đóng bằng mã `1003`, quá cỡ đóng bằng `1009`, quá 5s chưa auth đóng `4408`, token sai/hết hạn đóng `4401`).

| Message `type` | Chiều | Trường chính ngoài `type` | Ý nghĩa |
|---|---|---|---|
| `session.authenticate` | Web -> Chat | `request_id`, `access_token` | Xác thực socket bằng JWT (frame đầu tiên) |
| `session.ready` | Chat -> Web | `request_id`, `session_id`, `user_id`, `expires_at` | Phiên sẵn sàng |
| `conversation.subscribe` | Web -> Chat | `request_id`, `conversation_id` | Tham gia phòng (Chat hỏi Social `can_read`) |
| `conversation.subscribed` | Chat -> Web | `request_id`, `conversation_id`, `latest_seq` | Đã vào phòng, kèm `latest_seq` làm mốc backfill |
| `conversation.unsubscribe` | Web -> Chat | `request_id`, `conversation_id` | Rời phòng |
| `conversation.unsubscribed` | Chat -> Web | `request_id`, `conversation_id` | Xác nhận rời phòng |
| `message.send` | Web -> Chat | `request_id`, `conversation_id`, `client_message_id`, `content` | Gửi text hoặc `{ type: "audio"\|"file", attachment_id }` |
| `message.ack` | Chat -> Web | `request_id`, `message`, `replayed` | Trả **sau khi PostgreSQL commit**; retry trả `replayed: true` |
| `message.created` | Chat -> Web | `message` | Worker outbox phát tin mới tới mọi socket đang subscribe phòng |
| `read_state.updated` | Chat -> Web | `conversation_id`, `reader_id`, `last_read_seq` | Thông báo realtime mốc đọc peer phục vụ `Đã đọc` |
| `error` | Chat -> Web | `request_id` (hoặc `null`), `code`, `message`, `retryable` | Lỗi giao thức/nghiệp vụ (`ErrorCode` dùng chung OpenAPI) |

---

### 3.4 Ví dụ Request / Response cho luồng nghiệp vụ trọng tâm

#### Bước 1: Đăng ký, Đăng nhập & Cập nhật hồ sơ (`v1` & `v2`)

```bash
# Đăng ký tài khoản
curl -s -X POST http://127.0.0.1:8080/api/v1/auth/register \
  -H "Content-Type: application/json" \
  -d '{"username":"long","password":"example123","display_name":"Lê Thành Long"}'
```
Response `201 Created`:
```json
{
  "id": "a1000000-0000-4000-8000-000000000001",
  "username": "long",
  "display_name": "Lê Thành Long"
}
```

```bash
# Đăng nhập
curl -s -X POST http://127.0.0.1:8080/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"long","password":"example123"}'
```
Response `200 OK`:
```json
{
  "access_token": "<jwt_access_token>",
  "refresh_token": "<opaque_refresh_token>",
  "token_type": "Bearer",
  "expires_in": 3600,
  "user": {
    "id": "a1000000-0000-4000-8000-000000000001",
    "username": "long",
    "display_name": "Lê Thành Long"
  }
}
```

```bash
# Kiểm tra v2 profile (hỗ trợ cả PATCH /api/v2/users/me)
curl -s http://127.0.0.1:8080/api/v2/users/me \
  -H "Authorization: Bearer <TOKEN>"
```
Response `200 OK`:
```json
{
  "id": "a1000000-0000-4000-8000-000000000001",
  "username": "long",
  "display_name": "Lê Thành Long",
  "auth_provider": "local",
  "created_at": "2026-11-20T10:00:00Z"
}
```

#### Bước 2: Tìm bạn, Gửi lời mời, Chấp nhận & Mở chat riêng / Tạo nhóm

```bash
# Tìm theo username (không phân biệt hoa/thường)
curl -s http://127.0.0.1:8080/api/v1/users/by-username/Lam -H "Authorization: Bearer <LONG_TOKEN>"

# Gửi lời mời kết bạn
curl -s -X POST http://127.0.0.1:8080/api/v1/friend-requests \
  -H "Authorization: Bearer <LONG_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"recipient_id":"a1000000-0000-4000-8000-000000000002"}'
```
Nếu Lâm đã mời Long trước đó, server trả `409 Conflict` kèm `related_id`:
```json
{
  "request_id": "55000000-0000-4000-8000-000000000012",
  "error": {
    "code": "INCOMING_REQUEST_EXISTS",
    "message": "Người này đã gửi lời mời cho bạn.",
    "related_id": "f1000000-0000-4000-8000-000000000001"
  }
}
```

```bash
# Lâm chấp nhận lời mời
curl -s -X PATCH http://127.0.0.1:8080/api/v1/friend-requests/f1000000-0000-4000-8000-000000000001 \
  -H "Authorization: Bearer <LAM_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"status":"accepted"}'

# Mở hội thoại riêng (idempotent: 201 lần đầu, 200 lần sau)
curl -s -X PUT http://127.0.0.1:8080/api/v1/conversations/direct/a1000000-0000-4000-8000-000000000002 \
  -H "Authorization: Bearer <LONG_TOKEN>"

# Tạo nhóm (bắt buộc Idempotency-Key UUID)
curl -s -X POST http://127.0.0.1:8080/api/v1/conversations/groups \
  -H "Authorization: Bearer <LONG_TOKEN>" \
  -H "Idempotency-Key: 99000000-0000-4000-8000-000000000001" \
  -H "Content-Type: application/json" \
  -d '{"name":"Nhóm 9 SOA","member_ids":["a1000000-0000-4000-8000-000000000002","a1000000-0000-4000-8000-000000000003"]}'
```

#### Bước 3: Gửi tin thời gian thực qua WebSocket (`ws://127.0.0.1:8080/ws/v1/chat`)

1. **Client -> Server (`session.authenticate`)**:
```json
{
  "type": "session.authenticate",
  "request_id": "10000000-0000-4000-8000-000000000001",
  "access_token": "<LONG_TOKEN>"
}
```
2. **Client -> Server (`conversation.subscribe`)**:
```json
{
  "type": "conversation.subscribe",
  "request_id": "10000000-0000-4000-8000-000000000002",
  "conversation_id": "c1000000-0000-4000-8000-000000000001"
}
```
3. **Client -> Server (`message.send`)**:
```json
{
  "type": "message.send",
  "request_id": "10000000-0000-4000-8000-000000000003",
  "conversation_id": "c1000000-0000-4000-8000-000000000001",
  "client_message_id": "20000000-0000-4000-8000-000000000001",
  "content": { "type": "text", "text": "Chào Lâm!" }
}
```
4. **Server -> Client (`message.ack` sau khi commit DB)**:
```json
{
  "type": "message.ack",
  "request_id": "10000000-0000-4000-8000-000000000003",
  "replayed": false,
  "message": {
    "id": "30000000-0000-4000-8000-000000000001",
    "conversation_id": "c1000000-0000-4000-8000-000000000001",
    "seq": 1,
    "sender": { "id": "a1000000-0000-4000-8000-000000000001", "username": "long" },
    "client_message_id": "20000000-0000-4000-8000-000000000001",
    "created_at": "2026-12-08T10:00:00Z",
    "content": { "type": "text", "text": "Chào Lâm!" }
  }
}
```

#### Bước 4: Tệp đính kèm, Lịch sử, Tìm kiếm, Mốc đọc & Tóm tắt AI

```bash
# Upload tệp đính kèm (tối đa 25 MiB file / 10 MiB audio)
curl -s -X POST http://127.0.0.1:8080/api/v1/conversations/<CID>/attachments \
  -H "Authorization: Bearer <LONG_TOKEN>" \
  -F "kind=file" -F "file=@report.pdf"

# Lấy lịch sử tin nhắn (lướt ngược before_seq hoặc bù tin after_seq&through_seq)
curl -s "http://127.0.0.1:8080/api/v1/conversations/<CID>/messages?limit=30" \
  -H "Authorization: Bearer <LAM_TOKEN>"

# Tìm kiếm tin nhắn tiếng Việt có dấu (NFC, case-insensitive)
curl -s --get "http://127.0.0.1:8080/api/v1/conversations/<CID>/messages/search" \
  --data-urlencode "q=báo cáo" \
  -H "Authorization: Bearer <LAM_TOKEN>"

# Mở phòng theo visit_id & Tóm tắt tin chưa đọc (không dời mốc đọc)
curl -s -X POST http://127.0.0.1:8080/api/v1/conversations/<CID>/read-state/open \
  -H "Authorization: Bearer <LAM_TOKEN>" -H "Content-Type: application/json" \
  -d '{"visit_id":"40000000-0000-4000-8000-000000000001"}'

curl -s -X POST http://127.0.0.1:8080/api/v1/conversations/<CID>/unread-summary \
  -H "Authorization: Bearer <LAM_TOKEN>" -H "Content-Type: application/json" \
  -d '{"visit_id":"4000000-0000-4000-8000-000000000001"}'

# Cập nhật mốc đọc tăng dần (gửi through_seq > latest_seq sẽ trả 422 READ_AHEAD)
curl -s -X PUT http://127.0.0.1:8080/api/v1/conversations/<CID>/read-state \
  -H "Authorization: Bearer <LAM_TOKEN>" -H "Content-Type: application/json" \
  -d '{"through_seq":12}'
```
Response `PUT /read-state` `200 OK`:
```json
{
  "last_read_seq": 12,
  "latest_seq": 12,
  "unread_text_count": 0
}
```

---

## 4. Hướng dẫn Cài đặt, Cấu hình & Chạy lại (Reproducible Runbook)

### 4.1 Yêu cầu môi trường

- **Docker Engine + Docker Compose v2** (bắt buộc để chạy toàn bộ stack).
- **Node.js 22.12+ & npm** (để chạy test frontend, Playwright E2E, Newman, Spectral/AsyncAPI CLI).
- **Python 3.12+** (để chạy kiểm tra kiến trúc/contract, Locust, hoặc unit tests cục bộ).
- Trên Windows: dùng **PowerShell** hoặc **Git Bash** (lệnh `make` dùng `SHELL := /bin/bash`, nên trên Windows nên chạy qua Git Bash / WSL hoặc dùng trực tiếp lệnh `docker compose` bên dưới).

### 4.2 Cấu hình biến môi trường

1. Từ thư mục gốc, khởi tạo khóa cho Docker Compose trên máy phát triển hoặc sau khi cập nhật từ bản cũ.
   ```powershell
   python webchat/scripts/init_env.py
   ```
   Script tạo `webchat/.env` từ file mẫu nếu chưa có, sinh 32 byte ngẫu nhiên cho mỗi khóa còn thiếu hoặc để trống và giữ nguyên khóa đã đặt. Trên Linux/macOS có thể dùng `python3`. Không commit file `.env`.

   - Compose dùng chung `JWT_SECRET`, `SERVICE_JWT_SECRET` và `JWT_ISSUER` giữa Identity, Social và Chat. Chỉ Identity nhận `REFRESH_TOKEN_PEPPER` để băm refresh token.
   - Identity yêu cầu ba khóa khác nhau, mỗi khóa ít nhất 32 ký tự trong mọi môi trường. Nếu từng dùng khóa mẫu, hãy thay các khóa mẫu bằng khóa ngẫu nhiên riêng. Khi triển khai production, cung cấp khóa từ hệ thống quản lý bí mật.
   - Khi nâng cấp từ bản dùng khóa JWT để băm refresh token, người dùng cần đăng nhập lại khi phiên hết hạn. Việc thay pepper không làm mất tài khoản hoặc tin nhắn.
   - `IDENTITY_ENV` nhận `production` (mặc định), `development` hoặc `test`. Khi thiếu biến này, hệ thống lần lượt đọc `ENVIRONMENT` và `ENV`. Dùng `IDENTITY_ENV=development` khi thử Google OAuth qua HTTP trên máy cá nhân. Nếu để trống `GOOGLE_COOKIE_SECURE`, cookie sẽ có cờ Secure trong production.
   - `POSTGRES_PASSWORD`: mật khẩu chung cho 3 database (`identity`, `social`, `chat`).
   - `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`: tài khoản MinIO nội bộ cho Chat.
   - `GATEWAY_PORT=8080` (đổi thành `18080` nếu cổng `8080` đang bận).
   - `OLLAMA_MODEL=qwen3:4b-instruct`, `OLLAMA_NUM_THREADS=4`.
   - `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION=eastasia`, `AZURE_SPEECH_VOICE=vi-VN-HoaiMyNeural` (tùy chọn cho `POST /api/v1/tts`; nếu để trống, web frontend dùng Web Speech API trên trình duyệt).

2. Sao chép cấu hình cho frontend dev mode (nếu chạy Vite dev HMR):
   ```powershell
   Copy-Item webchat\web\.env.example webchat\web\.env
   ```

### 4.3 Khởi chạy Database, Migration, Seed dữ liệu & Toàn bộ Service

Từ thư mục gốc repo `D:\SOA__INT3505E_1`:

```bash
# Cách 1 (Linux / macOS / Git Bash với Makefile):
make up-all      # Build & khởi chạy 11 containers (3 Postgres, Redis, MinIO, Ollama, 3 backend, Gateway, Web)
make ps          # Kiểm tra trạng thái healthy của tất cả containers
make seed        # Nạp tài khoản mẫu: long, lam, nghia, tuan (mk: example123) + test1..test10 (mk: 123)
```

```powershell
# Cách 2 (PowerShell trên Windows — không cần make):
docker compose -p webchat -f webchat/docker-compose.yml up -d --build --wait
docker compose -p webchat -f webchat/docker-compose.yml ps
docker compose -p webchat -f webchat/docker-compose.yml exec -e IDENTITY_SEED_TEST_USERS=true identity python scripts/seed.py
```

**Lưu ý về Database & Migration:**
- **Identity:** `Dockerfile` tự động chạy `alembic upgrade head` trước khi khởi động Uvicorn (`:8001`).
- **Social:** Compose chạy `python -m app.postgres` (áp dụng idempotent `app/schema.sql`) trước Uvicorn (`:8002`).
- **Chat:** Compose chạy `python -m app.postgres` (áp dụng Alembic migrations `0001..0007`) trước Uvicorn (`:8003`).
- **Ollama & Whisper:** Lần khởi động đầu tiên, container `ollama` tự tải model `qwen3:4b-instruct` (~2.5 GB) vào volume `ollama_models`; khi tóm tắt tin thoại lần đầu, Chat tải Whisper `base` vào volume `whisper_models`. Kiểm tra sẵn sàng:
  ```powershell
  docker compose -p webchat -f webchat/docker-compose.yml exec ollama ollama show qwen3:4b-instruct
  ```

Truy cập ứng dụng:
- **Web Frontend:** `http://127.0.0.1:5173` (đăng nhập nhanh `long` / `example123`, `lam` / `example123`, hoặc đăng ký mới).
- **API Gateway:** `http://127.0.0.1:8080/healthz`.

### 4.4 Chạy lại toàn bộ các tầng kiểm thử

#### A. Kiểm tra Kiến trúc, Contract & Frontend Unit Tests (không cần Docker)
```powershell
python webchat/scripts/check_domain_rules.py
python webchat/contracts/check_shared.py
npx --yes @stoplight/spectral-cli lint webchat/contracts/openapi.yaml
npx --yes @asyncapi/cli@4.1.1 validate webchat/contracts/asyncapi.yaml

npm.cmd --prefix webchat/web ci
npm.cmd --prefix webchat/web test -- --run
npm.cmd --prefix webchat/web run build
```

#### B. Kiểm thử Unit & Coverage từng dịch vụ Backend
```powershell
# 1. Identity (chạy trực tiếp bằng Python venv hoặc `make unit-test`)
cd webchat/services/identity
ruff check .
pytest --cov=app --cov-report=term-missing -v

# 2. Social (chạy trên QA Docker Compose cô lập với PostgreSQL thật)
cd webchat/services/social
docker compose -p social-test -f compose.yaml -f compose.test.yaml --env-file tests/test.env run --build --rm tests
docker compose -p social-test -f compose.yaml -f compose.test.yaml --env-file tests/test.env down --volumes

# 3. Chat (chạy đủ 4 tầng Unit / Integration / Contract / E2E trên QA Docker Compose với PostgreSQL + MinIO thật)
cd webchat/services/chat
docker compose --env-file tests/test.env -p webchat-send-qa -f compose.yaml -f compose.test.yaml run --build --rm tests
docker compose --env-file tests/test.env -p webchat-send-qa -f compose.yaml -f compose.test.yaml down --volumes
```

#### C. Kiểm thử Tích hợp Black-Box, Bảo mật, Chaos & E2E trên Live Stack (`http://127.0.0.1:8080`)
```powershell
# Schema OpenAPI live & X-Request-ID
$env:BASE_URL="http://127.0.0.1:8080"
python webchat/apitest/schema_check.py

# OWASP Security Probe (JWT alg=none, tampered sig, service-token confusion, header injection)
node webchat/apitest/security_identity_probe.mjs

# Black-box REST + WebSocket E2E (Identity -> Social -> WS -> History -> Read-State)
node webchat/apitest/ws/e2e_chat_flow.mjs

# Newman Postman collections (01_auth, 02_social, 03_chat)
npx --yes newman run webchat/apitest/collections/01_auth.postman_collection.json -e webchat/apitest/environments/webchat.local.postman_environment.json --bail
npx --yes newman run webchat/apitest/collections/02_social.postman_collection.json -e webchat/apitest/environments/webchat.local.postman_environment.json --bail
npx --yes newman run webchat/apitest/collections/03_chat.postman_collection.json -e webchat/apitest/environments/webchat.local.postman_environment.json --bail

# Load smoke & Redis Outbox Chaos (Linux/Git Bash)
node webchat/apitest/load_smoke.mjs
bash webchat/apitest/chaos_redis_outbox.sh

# Full Live Playwright E2E (2-3 trình duyệt thật)
$env:WEBCHAT_LIVE_GATEWAY_URL="http://127.0.0.1:8080"
npm.cmd --prefix webchat/web run test:e2e:live
```

#### D. Dọn dẹp môi trường
```powershell
docker compose -p webchat -f webchat/docker-compose.yml down --remove-orphans
# Thêm -v nếu muốn xóa sạch toàn bộ volume DB, MinIO, Ollama để reset từ đầu
```

---

## 5. Phương án Demo Dự phòng (Khi môi trường / mạng / LLM gặp sự cố)

Khi trình diễn bị mất mạng, thiếu tài nguyên chạy Ollama/Whisper trên CPU, hoặc Docker gặp sự cố:

1. **Dự phòng 1 — Tắt/bỏ qua thành phần AI nặng khi mạng chậm:**
   - Nếu `ollama` chưa kịp tải `qwen3:4b-instruct`, toàn bộ luồng MVP cốt lõi (Đăng ký/Đăng nhập, Kết bạn, Chat đôi/nhóm realtime WebSocket, Lịch sử, Tìm kiếm tiếng Việt, File/Audio, Mốc đọc, TTS trình duyệt) **vẫn hoạt động 100% độc lập**; endpoint tóm tắt sẽ trả về mã lỗi chuẩn `503 SUMMARY_UNAVAILABLE` mà không làm sập hệ thống.
2. **Dự phòng 2 — Chạy API Mock Server (Prism) + Swagger UI + AsyncAPI Studio (không cần Docker backend):**
   ```powershell
   # Terminal 1: Bật Prism mock server sinh trực tiếp từ OpenAPI contract
   npx --yes @stoplight/prism-cli mock webchat/contracts/openapi.yaml -p 4010
   # Terminal 2: Phục vụ trang Swagger UI tích hợp sẵn ô chọn Prefer header
   npx --yes http-server -p 8081 -c-1
   ```
   - Mở `http://localhost:8081/docs/demo/swagger.html`, chọn server `http://localhost:4010`, nhập token mẫu (vd `demo`) và chạy đúng 8 bước trong [`docs/demo/demo-script.md`](docs/demo/demo-script.md) (có thể nhập `Prefer: code=401`, `code=409, example=incomingRequestExists`, `code=503` để minh họa mã lỗi).
   - Phần WebSocket mở tại [AsyncAPI Studio](https://studio.asyncapi.com/) bằng file [`webchat/contracts/asyncapi.bundled.yaml`](webchat/contracts/asyncapi.bundled.yaml).
3. **Dự phòng 3 — Bộ ảnh chụp kiểm chứng ngoại tuyến (`docs/demo/screenshots/`):**
   - Toàn bộ ảnh chụp 8 bước happy path + negative cases (`00-swagger-overview.png` đến `08d-readstate-422.png`) và các báo cáo HTML coverage ([`webchat/apitest/reports/chat-unit-coverage/index.html`](webchat/apitest/reports/chat-unit-coverage/index.html)) đã được lưu sẵn trong repository để trình chiếu ngay khi không thể chạy live.

---

## 6. Phân công nhóm & Quy trình phát triển

| Thành viên | MSSV | Phụ trách chính |
|---|---|---|
| **Đinh Quang Tuân** | 24021654 | Repo, Contract OpenAPI/AsyncAPI, CI/CD, Docker Compose, Nginx Gateway, Identity Service, kiểm thử & benchmark |
| **Phạm Minh Nghĩa** | 24021584 | Social Service: kết bạn, hội thoại riêng/nhóm, Idempotency-Key, Internal Permissions API |
| **Lê Thành Long** | 24021552 | Chat Service: REST (lịch sử, tìm kiếm NFC, attachments MinIO, read-state, tóm tắt Ollama/Whisper, TTS) & WebSocket |
| **Lại Tùng Lâm** | 24021544 | Web Frontend (React/TypeScript), WebSocket reconnect/backfill, MediaRecorder, Web Speech TTS, Playwright E2E |

- **Quy trình:** Quản lý backlog qua GitHub Issues & Milestones (`W13`, `W14`, `W15`), nhánh tính năng `feat/*` / `fix/*` gộp qua PR review, Conventional Commits, Contract-first (`webchat/contracts/*.yaml` sửa trước code).
