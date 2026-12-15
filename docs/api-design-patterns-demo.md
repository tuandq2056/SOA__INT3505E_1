# Minh họa các API Design Pattern đã triển khai trên WebChat

Tài liệu này tổng hợp các **API Design Pattern** đã được triển khai thực tế trong hệ thống WebChat (gồm Nginx Gateway, Identity Service, Social Service và Chat Service), kèm kết quả **gọi API thật** cho cả trường hợp **thành công** và **lỗi** trên stack đang chạy tại `http://localhost:8080`.

---

## 1. Tổng hợp các API Design Pattern đã triển khai

| STT | API Design Pattern | Cơ chế triển khai thực tế | Vị trí mã nguồn |
| --- | --- | --- | --- |
| 1 | **API Gateway & Internal Route Isolation** | Nginx làm điểm vào duy nhất tại `:8080`, định tuyến theo prefix; chặn mọi truy cập từ bên ngoài vào `/internal/` (trả `404 NOT_FOUND`); bảo vệ API nội bộ giữa các service bằng Service JWT (`aud=social-internal`). | `webchat/gateway/nginx.conf`, `webchat/services/chat/app/security.py`, `webchat/services/social/app/routes.py` |
| 2 | **Security Headers & Rate Limiting ở Gateway** | Nginx gắn `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`; cấu hình `limit_req zone=auth_burst` cho `/api/v1/auth` (trả `429 RATE_LIMITED` + `Retry-After: 5`); Identity gắn thêm `Cache-Control: no-store`, `Pragma: no-cache` cho các route `/api/v1/auth/`. | `webchat/gateway/nginx.conf`, `webchat/services/identity/app/main.py` |
| 3 | **URI Versioning & Deprecation/Sunset (RFC 8594 / RFC 8288)** | Duy trì song song `/api/v1/users/me` và `/api/v2/users/me`. Endpoint `v1` được đánh dấu `deprecated=True` và trả về header `Deprecation: true`, `Sunset: Wed, 01 Jul 2026 00:00:00 GMT`, `Link: </api/v2/users/me>; rel="successor-version"`. | `webchat/services/identity/app/adapters/inbound/http_adapter.py`, `webchat/contracts/openapi.yaml` |
| 4 | **Standardized Error Envelope & Strict Validation** | Toàn bộ Gateway, Identity, Social và Chat chuẩn hóa phản hồi lỗi theo schema `ErrorResponse`: `{"request_id": "<uuid>", "error": {"code": "<SCREAMING_SNAKE_CASE>", "message": "...", "fields"?: [...]}}`. Các schema Pydantic dùng `ConfigDict(extra="forbid")` để từ chối trường không hợp lệ. | `webchat/contracts/openapi.yaml`, `webchat/services/identity/app/main.py`, `webchat/services/social/app/main.py`, `webchat/services/chat/app/error_handlers.py`, `webchat/services/chat/app/domain.py` |
| 5 | **Distributed Request Correlation (`X-Request-ID`)** | Gateway kiểm tra `X-Request-ID` dạng UUID từ client (hoặc tự sinh UUID từ `$request_id`) và forward qua header `X-Request-ID`. Identity `RequestIdMiddleware` đọc header này, gắn vào `request.state.request_id`, log theo request và echo lại qua `x-request-id` + `error.request_id`. | `webchat/gateway/nginx.conf`, `webchat/services/identity/app/main.py` |
| 6 | **Dual Pagination: Keyset Cursor & Monotonic Sequence** | **Social**: phân trang keyset bằng opaque base64url cursor (`limit + 1` dòng để xác định `next_cursor`) tại `/api/v1/conversations`, `/api/v1/friends`, `/api/v1/friend-requests`.<br>**Chat**: phân trang theo `seq` đơn điệu tăng (`before_seq`, `after_seq`, `through_seq` -> trả `items` và `has_more`) tại `/api/v1/conversations/{conversation_id}/messages`. | `webchat/services/social/app/routes.py`, `webchat/services/social/app/domain.py`, `webchat/services/chat/app/history.py`, `webchat/services/chat/app/postgres.py` |
| 7 | **Idempotency & Transactional Outbox** | **REST**: `POST /api/v1/conversations/groups` dùng header `Idempotency-Key` + `request_hash` (SHA-256) và lock trong DB để replay `200` nếu trùng nội dung hoặc trả `409 IDEMPOTENCY_CONFLICT` nếu khác payload; `PUT /conversations/direct/{friend_id}` và `PUT /read-state` thiết kế idempotent.<br>**WebSocket**: `message.send` khóa dòng `chat.conversation_counter ... FOR UPDATE`, kiểm tra `(conversation_id, sender_id, client_message_id)` và commit `chat.messages` + `chat.outbox` trong cùng 1 transaction PostgreSQL. | `webchat/services/social/app/routes.py`, `webchat/services/chat/app/read_state.py`, `webchat/services/chat/app/postgres.py` |

---

## 2. Chi tiết cách từng Pattern hoạt động trong mã nguồn

### 2.1. Gateway, Bảo mật & Cô lập `/internal/`
- Trong `webchat/gateway/nginx.conf`:
  - `location ^~ /internal/` trả thẳng `404` JSON theo đúng format `ErrorResponse` để ngăn client bên ngoài gọi nhầm endpoint nội bộ.
  - Các route công khai được định tuyến rõ ràng: `/api/v1/auth` & `/api/v1/users` & `/api/v2/users` -> `identity:8001`; `/api/v1/friend-requests`, `/api/v1/friends`, `/api/v1/conversations` -> `social:8002`; các route `/api/v1/conversations/{id}/(messages|attachments|read-state|unread-summary|summary)`, `/api/v1/tts` và `/ws/v1/chat` -> `chat:8003`.
- Khi Chat cần kiểm tra quyền (`can_read` / `can_send`), `SocialPermissions.require` (`webchat/services/chat/app/security.py`) ký service JWT (`iss=webchat-identity` theo `CHAT_JWT_ISSUER`, `aud=social-internal`, `sub=chat`, TTL 60 giây) và gọi `GET /internal/v1/conversations/{room}/members/{user}/permissions` với timeout `1.5s`.

### 2.2. API Versioning & Deprecation Lifecycle
- Trong `webchat/services/identity/app/adapters/inbound/http_adapter.py`:
  - `GET /api/v1/users/me` giữ nguyên schema tối giản `PublicUserSchema` (`id`, `username`) để tương thích ngược, đồng thời gắn các header chuẩn thông báo ngừng hỗ trợ:
    - `Deprecation: true`
    - `Sunset: Wed, 01 Jul 2026 00:00:00 GMT`
    - `Link: </api/v2/users/me>; rel="successor-version"`
  - `GET /api/v2/users/me` và `PATCH /api/v2/users/me` phục vụ schema mở rộng `PublicUserV2Schema`.

### 2.3. Error Envelope thống nhất & Strict Schema
- Cả 3 service và Nginx đều trả lỗi cùng dạng:
  ```json
  {
    "request_id": "<uuid>",
    "error": {
      "code": "<MACHINE_READABLE_CODE>",
      "message": "<Human readable message>"
    }
  }
  ```
- Riêng lỗi validation đầu vào của Identity và Social bổ sung mảng `fields` (`[{"field": "...", "reason": "..."}]`) để client hiển thị lỗi chính xác theo từng trường.
- Toàn bộ request/response model kế thừa hoặc cấu hình `ConfigDict(extra="forbid")` (`Model` trong `services/chat/app/domain.py`, các `*Schema` trong `services/identity/app/schemas.py`, các model trong `services/social/app/domain.py`).

### 2.4. Pagination không bị lệch trang (Keyset & Sequence)
- **Keyset Cursor (Social):** `encode_cursor` / `decode_cursor` (`services/social/app/domain.py`) mã hóa tuple khóa sắp xếp (ví dụ `[created_at, id]` hoặc `[username, id]`) bằng JSON + Base64 URL-safe. Truy vấn lấy `limit + 1` bản ghi để quyết định `next_cursor` mà không cần `COUNT(*)`.
- **Sequence-based (Chat):** `list_messages` (`services/chat/app/history.py`) và `Postgres.message_page` (`services/chat/app/postgres.py`) hỗ trợ:
  - Lùi về tin cũ hơn: `before_seq` (`ORDER BY seq DESC LIMIT limit + 1`).
  - Tải bù tiến lên sau khi reconnect WebSocket: `after_seq` và tùy chọn chặn trên `through_seq` (`ORDER BY seq ASC LIMIT limit + 1`).
  - Ràng buộc miền giá trị: không được truyền đồng thời `before_seq` và `after_seq`, và `through_seq` phải đi kèm `after_seq` với `through_seq >= after_seq` (vi phạm trả `422 INVALID_RANGE`).

---

## 3. Thực hiện Request Thành công (Minh họa thực tế)

Các kết quả dưới đây được ghi nhận trực tiếp từ các request HTTP gửi tới `http://localhost:8080`.

### 3.1. Đăng nhập (`POST /api/v1/auth/login`) — `200 OK`
Minh họa **Correlation ID (`X-Request-ID`)**, **Security Headers** và **Auth Cache Prevention (`Cache-Control: no-store`)**.

- **Request:**
  ```http
  POST /api/v1/auth/login HTTP/1.1
  Host: localhost:8080
  Content-Type: application/json
  X-Request-ID: 943b8899-d519-4c7a-953c-b297c25d646e

  {"username": "anh", "password": "password123"}
  ```
- **Response (`200 OK`):**
  ```http
  HTTP/1.1 200 OK
  x-request-id: 943b8899-d519-4c7a-953c-b297c25d646e
  cache-control: no-store
  x-content-type-options: nosniff
  x-frame-options: DENY
  ```
  ```json
  {
    "access_token": "<access_token>",
    "token_type": "Bearer",
    "expires_in": 3600,
    "refresh_token": "<refresh_token>",
    "refresh_expires_in": 604800,
    "user": {
      "id": "1ee5f595-71d1-4e80-b5c2-5c8f480aed66",
      "username": "anh"
    }
  }
  ```

### 3.2. Versioning & Deprecation (`GET /api/v1/users/me` vs `GET /api/v2/users/me`) — `200 OK`

- **Request v1 (Deprecated):**
  ```http
  GET /api/v1/users/me HTTP/1.1
  Host: localhost:8080
  Authorization: Bearer <access_token>
  X-Request-ID: c48253d2-f5bb-4799-9854-b145897484f0
  ```
- **Response v1 (`200 OK`):**
  ```http
  HTTP/1.1 200 OK
  x-request-id: c48253d2-f5bb-4799-9854-b145897484f0
  deprecation: true
  sunset: Wed, 01 Jul 2026 00:00:00 GMT
  link: </api/v2/users/me>; rel="successor-version"
  x-content-type-options: nosniff
  x-frame-options: DENY
  ```
  ```json
  {
    "id": "1ee5f595-71d1-4e80-b5c2-5c8f480aed66",
    "username": "anh"
  }
  ```

- **Request v2 (Successor Version):**
  ```http
  GET /api/v2/users/me HTTP/1.1
  Host: localhost:8080
  Authorization: Bearer <access_token>
  X-Request-ID: 8ca341b9-22a5-4525-972a-d42a83a1400c
  ```
- **Response v2 (`200 OK`):**
  ```json
  {
    "id": "1ee5f595-71d1-4e80-b5c2-5c8f480aed66",
    "username": "anh",
    "auth_provider": "local",
    "created_at": "2026-12-08T18:44:42Z"
  }
  ```

### 3.3. Cursor Pagination (Social) & Sequence Pagination (Chat) — `200 OK`

- **Social — Lấy danh sách hội thoại (`GET /api/v1/conversations?limit=2`):**
  ```json
  {
    "items": [
      {
        "id": "74371c19-3d3e-43e8-9ff5-69135e2d9800",
        "type": "direct",
        "peer": {
          "id": "8ad44357-564a-4bb1-9ff8-d497cd6d902a",
          "username": "binh"
        },
        "created_at": "2026-12-08T18:44:48.677949Z"
      }
    ],
    "next_cursor": null
  }
  ```

- **Chat — Lấy lịch sử tin nhắn (`GET /api/v1/conversations/74371c19-3d3e-43e8-9ff5-69135e2d9800/messages?limit=2`):**
  ```json
  {
    "items": [],
    "has_more": false
  }
  ```

- **Chat — Đọc mốc đã đọc (`GET /api/v1/conversations/74371c19-3d3e-43e8-9ff5-69135e2d9800/read-state`):**
  ```json
  {
    "last_read_seq": 0,
    "latest_seq": 0,
    "unread_text_count": 0
  }
  ```

---

## 4. Thực hiện Request Lỗi (Minh họa thực tế)

### 4.1. Lỗi nghiệp vụ phân trang xung đột tham số — `422 INVALID_RANGE`
- **Request:**
  ```http
  GET /api/v1/conversations/74371c19-3d3e-43e8-9ff5-69135e2d9800/messages?before_seq=10&after_seq=5 HTTP/1.1
  Host: localhost:8080
  Authorization: Bearer <access_token>
  ```
- **Response (`422 Unprocessable Entity`):**
  ```json
  {
    "request_id": "3915d5a1-5fac-4187-a36d-d9ca92cf0a10",
    "error": {
      "code": "INVALID_RANGE",
      "message": "Use only one of before_seq and after_seq."
    }
  }
  ```

### 4.2. Lỗi thiếu trường bắt buộc kèm chi tiết `fields` — `422 VALIDATION_ERROR`
- **Request:**
  ```http
  POST /api/v1/auth/login HTTP/1.1
  Host: localhost:8080
  Content-Type: application/json
  X-Request-ID: 3bb9f2ae-2515-4d18-9197-81a7f11c71d3

  {"username": "anh"}
  ```
- **Response (`422 Unprocessable Entity`):**
  ```http
  HTTP/1.1 422 Unprocessable Entity
  x-request-id: 3bb9f2ae-2515-4d18-9197-81a7f11c71d3
  cache-control: no-store
  ```
  ```json
  {
    "request_id": "3bb9f2ae-2515-4d18-9197-81a7f11c71d3",
    "error": {
      "code": "VALIDATION_ERROR",
      "message": "Dữ liệu không hợp lệ.",
      "fields": [
        {
          "field": "password",
          "reason": "missing"
        }
      ]
    }
  }
  ```

### 4.3. Lỗi Cursor phân trang không hợp lệ — `422 INVALID_CURSOR`
- **Request:**
  ```http
  GET /api/v1/conversations?cursor=not-a-valid-cursor HTTP/1.1
  Host: localhost:8080
  Authorization: Bearer <access_token>
  ```
- **Response (`422 Unprocessable Entity`):**
  ```json
  {
    "request_id": "b1b7e79d-5ec8-4817-878b-eef6352464d4",
    "error": {
      "code": "INVALID_CURSOR",
      "message": "Con trỏ phân trang không hợp lệ."
    }
  }
  ```

### 4.4. Lỗi xác thực (`401 UNAUTHENTICATED` & `401 INVALID_CREDENTIALS`)
- **Thiếu Bearer Token khi gọi Chat (`GET /api/v1/conversations/74371c19-3d3e-43e8-9ff5-69135e2d9800/messages?limit=2`):**
  ```json
  {
    "request_id": "33c06085-d13d-4dc5-b8e7-7ec25f806dfe",
    "error": {
      "code": "UNAUTHENTICATED",
      "message": "Invalid or expired access token."
    }
  }
  ```
- **Sai tên đăng nhập hoặc mật khẩu (`POST /api/v1/auth/login` với `{"username":"long","password":"example123"}`):**
  ```json
  {
    "request_id": "310fac38-6fdd-4f44-93c4-ed35fdb570a7",
    "error": {
      "code": "INVALID_CREDENTIALS",
      "message": "Sai tên đăng nhập hoặc mật khẩu."
    }
  }
  ```

### 4.5. Gateway chặn endpoint nội bộ từ bên ngoài — `404 NOT_FOUND`
- **Request:**
  ```http
  GET /internal/v1/users/1ee5f595-71d1-4e80-b5c2-5c8f480aed66 HTTP/1.1
  Host: localhost:8080
  Authorization: Bearer <access_token>
  X-Request-ID: b1f91231-800e-4478-b08e-6a031d01349a
  ```
- **Response (`404 Not Found`):**
  ```http
  HTTP/1.1 404 Not Found
  x-request-id: b1f91231-800e-4478-b08e-6a031d01349a
  x-content-type-options: nosniff
  ```
  ```json
  {
    "request_id": "b1f91231-800e-4478-b08e-6a031d01349a",
    "error": {
      "code": "NOT_FOUND",
      "message": "Không tìm thấy đường dẫn."
    }
  }
  ```

---

## 5. Lệnh tái hiện nhanh (PowerShell + Python)

Chạy đoạn lệnh sau từ PowerShell khi stack Docker (`http://localhost:8080`) đang hoạt động để tái hiện toàn bộ các request thành công và lỗi ở trên (chỉ đọc, không ghi dữ liệu mới vào DB):

```powershell
@'
import urllib.request, urllib.error, json, uuid

BASE = 'http://localhost:8080'

def call(method, path, body=None, headers=None):
    hdrs = {'X-Request-ID': str(uuid.uuid4())}
    if headers:
        hdrs.update(headers)
    data = None
    if body is not None:
        hdrs['Content-Type'] = 'application/json'
        data = json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)
    print(f'=== {method} {path} ===')
    try:
        with urllib.request.urlopen(req) as resp:
            print('Status:', resp.status, 'X-Request-ID:', resp.headers.get('x-request-id'))
            print('Body:', resp.read().decode())
            return resp.status
    except urllib.error.HTTPError as e:
        print('Status:', e.code, 'X-Request-ID:', e.headers.get('x-request-id'))
        print('Body:', e.read().decode())
        return e.code

# Đăng nhập thành công
req = urllib.request.Request(
    BASE + '/api/v1/auth/login',
    data=json.dumps({'username': 'anh', 'password': 'password123'}).encode(),
    headers={'Content-Type': 'application/json', 'X-Request-ID': str(uuid.uuid4())},
    method='POST'
)
with urllib.request.urlopen(req) as resp:
    login = json.loads(resp.read().decode())
token = login['access_token']
user_id = login['user']['id']
auth = {'Authorization': f'Bearer {token}'}

# Request thành công
call('GET', '/api/v1/users/me', headers=auth)
call('GET', '/api/v2/users/me', headers=auth)
call('GET', '/api/v1/conversations?limit=2', headers=auth)

# Request lỗi
call('GET', '/api/v1/conversations?cursor=not-a-valid-cursor', headers=auth)
call('POST', '/api/v1/auth/login', {'username': 'anh'})
call('GET', f'/internal/v1/users/{user_id}', headers=auth)
'@ | python -
```
