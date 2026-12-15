# Tài liệu API WebChat

Tài liệu này dành cho người muốn gọi API của WebChat từ một ứng dụng khác. Đọc mục 1 để gọi được API đầu tiên, mục 3 để nắm quy ước chung, rồi tra từng endpoint ở mục 5.

Hệ thống có 35 endpoint REST và một kết nối WebSocket. Ứng dụng gọi 33 endpoint công khai và WebSocket qua một địa chỉ duy nhất là Gateway. Hai endpoint còn lại chỉ để các service gọi nhau (mục 5.4).

API chia thành bốn nhóm:

| Nhóm | Dùng để | Định nghĩa đầy đủ |
|---|---|---|
| Identity | Đăng ký, đăng nhập, hồ sơ, tìm người dùng | [`openapi.yaml`](../webchat/contracts/openapi.yaml) |
| Social | Lời mời kết bạn, bạn bè, hội thoại riêng và nhóm | [`openapi.yaml`](../webchat/contracts/openapi.yaml) |
| Chat | Lịch sử, tìm kiếm, tệp đính kèm, mốc đã đọc, tóm tắt | [`openapi.yaml`](../webchat/contracts/openapi.yaml) |
| WebSocket | Gửi và nhận tin nhắn tức thời | [`asyncapi.yaml`](../webchat/contracts/asyncapi.yaml) |

Khi tài liệu này và hai file trên khác nhau, hai file `.yaml` là bản đúng.

## 1. Bắt đầu nhanh

**Bước 1. Chạy hệ thống.** Cần Docker và Python 3. Mở terminal tại thư mục gốc của repo:

```bash
python webchat/scripts/init_env.py
docker compose -p webchat -f webchat/docker-compose.yml up -d --build --wait
curl http://localhost:8080/healthz
```

Lệnh đầu tạo khóa bí mật trong `webchat/.env`; thiếu file này thì Docker Compose báo lỗi `set JWT_SECRET`. Trên Windows, nếu không có lệnh `python` thì thay bằng `py`.

Lần chạy đầu tiên có thể mất nhiều phút, vì hệ thống tải model AI khoảng 2,5 GB cho phần tóm tắt và lệnh `docker compose` chờ tải xong mới kết thúc. Các lần sau không phải tải lại.

Khi nhận được `{"status":"ok","service":"gateway"}`, hệ thống đã sẵn sàng. Các lệnh trong tài liệu viết cho Git Bash, Linux hoặc macOS.

**Bước 2. Đăng ký tài khoản.**

```bash
curl -X POST http://localhost:8080/api/v1/auth/register \
  -H "Content-Type: application/json" \
  -d '{"username":"mai","password":"Example123!","display_name":"Mai"}'
```

```json
{ "id": "a1000000-0000-4000-8000-000000000001", "username": "mai" }
```

**Bước 3. Đăng nhập để lấy token.**

```bash
curl -X POST http://localhost:8080/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"mai","password":"Example123!"}'
```

```json
{
  "access_token": "<access_token>",
  "token_type": "Bearer",
  "expires_in": 3600,
  "refresh_token": "<refresh_token>",
  "refresh_expires_in": 604800,
  "user": { "id": "a1000000-0000-4000-8000-000000000001", "username": "mai" }
}
```

**Bước 4. Gọi API bằng token.**

```bash
curl http://localhost:8080/api/v2/users/me -H "Authorization: Bearer <access_token>"
```

```json
{
  "id": "a1000000-0000-4000-8000-000000000001",
  "username": "mai",
  "display_name": "Mai",
  "auth_provider": "local",
  "created_at": "2026-12-15T10:00:00Z"
}
```

## 2. Thử API bằng Swagger UI

Trang [`swagger.html`](swagger.html) liệt kê mọi endpoint REST và cho gọi thử ngay trên trình duyệt. Cần mạng Internet để tải giao diện.

1. Chạy hệ thống như mục 1.
2. Mở một cửa sổ dòng lệnh khác ở thư mục gốc của repo, chạy `npx --yes http-server -p 8090 -c-1`.
3. Mở `http://localhost:8090/docs/swagger.html`. Không mở file trực tiếp, vì trình duyệt sẽ chặn việc tải `openapi.yaml`.
4. Ở ô **Servers**, giữ `http://localhost:8080`.
5. Gọi `POST /api/v1/auth/login`, chép `access_token`, bấm **Authorize** và dán vào ô `bearerAuth`.

Nếu không chạy được Docker, dùng bản [`demo/swagger.html`](demo/swagger.html) với server giả Prism, theo hướng dẫn trong [`demo-script.md`](demo/demo-script.md).

## 3. Quy ước chung

### 3.1 Định dạng

- Địa chỉ gốc: `http://localhost:8080`. WebSocket: `ws://localhost:8080/ws/v1/chat`.
- Dữ liệu là JSON UTF-8, tên trường viết kiểu `snake_case`. Riêng tải tệp lên dùng `multipart/form-data`.
- `id` là UUID. Thời gian theo RFC 3339, giờ UTC, kết thúc bằng `Z`.
- Request có trường không được định nghĩa trong body sẽ bị từ chối với `422 VALIDATION_ERROR`.

### 3.2 Xác thực

Mọi endpoint công khai đều cần header `Authorization: Bearer <access_token>`, trừ đăng ký, đăng nhập, làm mới token, đăng xuất và đăng nhập Google.

| Token | Hạn | Cách dùng |
|---|---|---|
| `access_token` | 1 giờ (`expires_in`) | Gửi kèm mỗi request |
| `refresh_token` | 7 ngày (`refresh_expires_in`) | Gửi tới `POST /api/v1/auth/refresh` để lấy cặp token mới |

Mỗi `refresh_token` chỉ dùng được một lần. Dùng lại token cũ thì cả chuỗi token của phiên đó bị hủy và người dùng phải đăng nhập lại, vì đó là dấu hiệu token bị lộ.

### 3.3 Lỗi

Mọi lỗi có chung một dạng:

```json
{
  "request_id": "55000000-0000-4000-8000-000000000011",
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Dữ liệu không hợp lệ.",
    "fields": [{ "field": "password", "reason": "missing" }]
  }
}
```

- Xử lý theo `error.code`. Không dựa vào `error.message`, vì câu chữ có thể đổi.
- `fields` chỉ có ở một số lỗi dữ liệu. `related_id` chỉ có ở `INCOMING_REQUEST_EXISTS`.
- Gửi kèm `request_id` khi báo lỗi cho nhóm phát triển.

Các lỗi dưới đây có thể gặp ở nhiều endpoint nên không nhắc lại trong mục 5:

| Status | `code` | Khi nào | Client nên làm gì |
|---|---|---|---|
| 401 | `UNAUTHENTICATED` | Thiếu token, token sai hoặc hết hạn | Làm mới token, không được thì đăng nhập lại |
| 422 | `VALIDATION_ERROR` | Dữ liệu sai định dạng | Sửa dữ liệu, không gửi lại y nguyên |
| 500 | `INTERNAL_ERROR` | Lỗi không lường trước ở server | Báo cho nhóm phát triển kèm `request_id` |
| 503 | `SOCIAL_UNAVAILABLE`, `CHAT_UNAVAILABLE`, `IDENTITY_UNAVAILABLE` | Một service tạm thời không phản hồi | Chờ rồi gửi lại. Với thao tác ghi, chỉ tự gửi lại nếu thao tác đó có trong mục 3.5 |

### 3.4 Phân trang

Có hai kiểu, tùy loại dữ liệu:

| | Social: `cursor` | Chat: `seq` |
|---|---|---|
| Dùng cho | Lời mời, bạn bè, hội thoại, thành viên | Tin nhắn |
| Trang đầu | `?limit=30` | `?limit=30` |
| Trang sau | Thêm `&cursor=<next_cursor>` | Thêm `&before_seq=<seq nhỏ nhất đang có>` |
| Hết dữ liệu khi | `next_cursor` là `null` | `has_more` là `false` |

`limit` từ 1 đến 100, mặc định 30. `cursor` là chuỗi do server tạo: gửi lại nguyên văn, không tự ghép. Cursor sai trả `422 INVALID_CURSOR`.

Với tin nhắn, trang đầu và các trang lấy bằng `before_seq` xếp tin mới trước, tin cũ sau.

Sau khi mất kết nối, client tải các tin bị lỡ bằng `after_seq` và `through_seq`: `?after_seq=40&through_seq=45` trả các tin từ 41 đến 45, cũ trước mới sau. Mỗi lần gọi vẫn chỉ trả tối đa `limit` tin, nên phải gọi tiếp khi `has_more` là `true` (ví dụ ở mục 6).

### 3.5 Gửi lại an toàn

Khi mất mạng giữa chừng, client có thể gửi lại các request sau mà không tạo dữ liệu trùng:

| Thao tác | Cách chống trùng |
|---|---|
| Tạo nhóm | Header `Idempotency-Key` bắt buộc, là một UUID do client tạo. Gửi lại cùng key và cùng nội dung trong 24 giờ thì nhận `200` và đúng nhóm cũ; khác nội dung thì `409 IDEMPOTENCY_CONFLICT` |
| Gửi tin nhắn | `client_message_id` do client tạo. Gửi lại cùng id và cùng nội dung thì nhận đúng tin cũ với `replayed: true` |
| Gửi lời mời kết bạn | Lời mời đang chờ thì trả `200` và lời mời cũ |
| Trả lời lời mời kết bạn | Gửi lại cùng một quyết định thì trả `200`; đổi sang quyết định khác thì `409 REQUEST_CLOSED` |
| Mở chat riêng | Mỗi cặp bạn chỉ có một hội thoại: lần đầu `201`, các lần sau `200` |
| Hủy kết bạn | Luôn trả `204` |
| Thêm người vào nhóm | Người đã có trong nhóm không bị thêm lần nữa, vẫn trả `200` |
| Đăng xuất | Gửi lại vẫn trả `204` |
| Vào phòng (`read-state/open`) | Cùng `visit_id` thì số tin chưa đọc giữ nguyên như lần đầu |
| Cập nhật mốc đã đọc | Mốc chỉ tăng, nên gửi lại không làm thay đổi gì |

### 3.6 Giới hạn

| Mục | Giới hạn |
|---|---|
| `username` | 3–32 ký tự, gồm chữ không dấu, số và `_`; không phân biệt hoa thường |
| `password` | Khi đăng ký: 8–128 ký tự, có đủ chữ hoa, chữ thường, số và ký tự đặc biệt, không có khoảng trắng |
| `display_name` | 1–64 ký tự, không được chỉ có khoảng trắng; khi đăng ký có thể không gửi |
| Tên nhóm | 1–80 ký tự |
| Số người trong nhóm | 3–50, tính cả người tạo |
| Tin nhắn văn bản | 1–4000 ký tự, không được chỉ có khoảng trắng |
| Tệp đính kèm | Tệp tối đa 25 MiB; ghi âm tối đa 10 MiB và 300 giây |
| Đăng nhập sai | Tính theo địa chỉ IP và username: sau 8 lần sai trong 60 giây trả `429 RATE_LIMITED`. Chờ số giây ghi trong header `Retry-After` |
| Các API `/api/v1/auth/...` | 100 request mỗi giây cho một địa chỉ IP; gửi dồn quá nhiều cũng nhận `429 RATE_LIMITED` |

### 3.7 Phiên bản

Số phiên bản nằm trên đường dẫn. Hiện mọi endpoint ở `v1`, riêng `users/me` đã có `v2`. `GET /api/v1/users/me` dự kiến ngừng ngày 31/12/2026, hãy dùng `GET /api/v2/users/me`. Quy định chi tiết nằm trong [Kế hoạch vòng đời API](Lifecycle_Plan.md).

## 4. Luồng mẫu: kết bạn rồi nhắn tin

Ví dụ có hai người đã đăng ký là Mai và An. `MAI` và `AN` là access token của mỗi người.

**1. Mai tìm An theo username.**

```bash
curl http://localhost:8080/api/v1/users/by-username/an_99 -H "Authorization: Bearer $MAI"
```

**2. Mai gửi lời mời, dùng `id` vừa nhận được.**

```bash
curl -X POST http://localhost:8080/api/v1/friend-requests \
  -H "Authorization: Bearer $MAI" -H "Content-Type: application/json" \
  -d '{"recipient_id":"<id của An>"}'
```

**3. An xem lời mời đến, rồi chấp nhận.**

```bash
curl "http://localhost:8080/api/v1/friend-requests?direction=incoming&status=pending" \
  -H "Authorization: Bearer $AN"

curl -X PATCH http://localhost:8080/api/v1/friend-requests/<id lời mời> \
  -H "Authorization: Bearer $AN" -H "Content-Type: application/json" \
  -d '{"status":"accepted"}'
```

**4. Mai mở chat riêng với An.** `id` trong response là `conversation_id` dùng cho mọi bước sau.

```bash
curl -X PUT http://localhost:8080/api/v1/conversations/direct/<id của An> \
  -H "Authorization: Bearer $MAI"
```

**5. Mai gửi tin qua WebSocket.** Mở `ws://localhost:8080/ws/v1/chat` rồi gửi lần lượt ba frame. Frame đầu tiên phải gửi trong 5 giây, nên hãy chuẩn bị sẵn token trước khi mở kết nối. Sau mỗi frame, đợi server trả lời thành công rồi mới gửi frame tiếp theo.

```json
{ "type": "session.authenticate", "request_id": "<uuid>", "access_token": "<token của Mai>" }
```

```json
{ "type": "conversation.subscribe", "request_id": "<uuid>", "conversation_id": "<conversation_id>" }
```

```json
{
  "type": "message.send",
  "request_id": "<uuid>",
  "conversation_id": "<conversation_id>",
  "client_message_id": "<uuid>",
  "content": { "type": "text", "text": "Chào An!" }
}
```

Nhận được `message.ack` nghĩa là tin đã lưu. Mọi người đang mở phòng nhận được `message.created`.

**6. An đọc lịch sử.**

```bash
curl "http://localhost:8080/api/v1/conversations/<conversation_id>/messages?limit=30" \
  -H "Authorization: Bearer $AN"
```

## 5. Danh mục endpoint

Cột "Lỗi riêng" không nhắc lại các lỗi chung ở mục 3.3.

### 5.1 Identity

| Endpoint | Dùng để | Thành công | Lỗi riêng |
|---|---|---|---|
| `POST /api/v1/auth/register` | Đăng ký | `201` | `409 USERNAME_TAKEN` |
| `POST /api/v1/auth/login` | Đăng nhập | `200` | `401 INVALID_CREDENTIALS`, `429 RATE_LIMITED` |
| `POST /api/v1/auth/refresh` | Lấy cặp token mới | `200` | |
| `POST /api/v1/auth/logout` | Đăng xuất phiên hiện tại | `204` | |
| `POST /api/v1/auth/revoke` | Hủy một phiên bằng `refresh_token`, hoặc mọi phiên với `revoke_all: true` | `200` | |
| `GET /api/v2/users/me` | Xem hồ sơ của mình | `200` | |
| `PATCH /api/v2/users/me` | Đổi `display_name` | `200` | |
| `GET /api/v1/users/me` | Bản cũ, dự kiến ngừng ngày 31/12/2026 | `200` | |
| `GET /api/v1/users/by-username/{username}` | Tìm người theo đúng username | `200` | `404 USER_NOT_FOUND` |
| `GET /api/v1/auth/google/start` | Bắt đầu đăng nhập Google | `302` | `501 GOOGLE_DISABLED` |
| `POST /api/v1/auth/google/exchange` | Đổi mã Google lấy token | `200` | `400 OAUTH_STATE_INVALID`, `401 GOOGLE_CODE_INVALID`, `501 GOOGLE_DISABLED`, `503 GOOGLE_UNAVAILABLE` |

Đăng nhập Google tắt theo mặc định. Muốn bật, đặt `GOOGLE_OAUTH_ENABLED=true`, `GOOGLE_CLIENT_ID` và `GOOGLE_CLIENT_SECRET` trong `webchat/.env`. Khi thử trên máy cá nhân qua HTTP, đặt thêm `IDENTITY_ENV=development`.

Khi gọi `/auth/revoke`, luôn gửi rõ một trong hai: `refresh_token` để hủy một phiên, hoặc `revoke_all: true` để hủy mọi phiên. Hiện tại, nếu thiếu `refresh_token` thì server hủy mọi phiên, kể cả khi `revoke_all` là `false`.

Khi đăng xuất, gửi kèm header `Authorization` để Identity từ chối access token hiện tại ngay. Social và Chat chưa kiểm tra danh sách token đã hủy, nên vẫn nhận token đó tới khi nó hết hạn, tối đa 1 giờ. Hủy mọi phiên bằng `revoke_all: true` cũng như vậy.

### 5.2 Social

| Endpoint | Dùng để | Thành công | Lỗi riêng |
|---|---|---|---|
| `POST /api/v1/friend-requests` | Gửi lời mời | `201`, gửi lại `200` | `404 USER_NOT_FOUND`, `409 ALREADY_FRIENDS`, `409 INCOMING_REQUEST_EXISTS`, `422 SELF_INVITE` |
| `GET /api/v1/friend-requests` | Xem lời mời, lọc theo `direction` và `status` | `200` | `422 INVALID_CURSOR` |
| `PATCH /api/v1/friend-requests/{request_id}` | Chấp nhận, từ chối hoặc hủy | `200` | `403 ACTION_FORBIDDEN`, `404 REQUEST_NOT_FOUND`, `409 REQUEST_CLOSED` |
| `GET /api/v1/friends` | Danh sách bạn, xếp theo username | `200` | `422 INVALID_CURSOR` |
| `DELETE /api/v1/friends/{friend_id}` | Hủy kết bạn | `204` | |
| `PUT /api/v1/conversations/direct/{friend_id}` | Mở chat riêng | `201`, đã có `200` | `403 FRIENDSHIP_REQUIRED`, `422 SELF_CONVERSATION` |
| `POST /api/v1/conversations/groups` | Tạo nhóm, cần `Idempotency-Key` | `201`, gửi lại `200` | `403 FRIENDSHIP_REQUIRED`, `409 IDEMPOTENCY_CONFLICT`, `422 INVALID_MEMBERS` |
| `GET /api/v1/conversations` | Hội thoại của mình, mới tạo xếp trước | `200` | `422 INVALID_CURSOR` |
| `GET /api/v1/conversations/{conversation_id}` | Chi tiết một hội thoại | `200` | `404 CONVERSATION_NOT_FOUND` |
| `GET /api/v1/conversations/{conversation_id}/members` | Thành viên, xếp theo username | `200` | `404 CONVERSATION_NOT_FOUND`, `422 INVALID_CURSOR` |
| `POST /api/v1/conversations/{conversation_id}/members` | Thêm bạn vào nhóm | `200` | `403 FRIENDSHIP_REQUIRED`, `404 CONVERSATION_NOT_FOUND`, `422 INVALID_MEMBERS` |

- `INCOMING_REQUEST_EXISTS` nghĩa là người kia đã mời mình trước. `related_id` là id của lời mời đó, client có thể dùng nó để hiện nút chấp nhận.
- Người gửi chỉ được hủy (`cancelled`), người nhận chỉ được `accepted` hoặc `declined`.
- Hủy kết bạn không xóa hội thoại riêng: hai người vẫn đọc được lịch sử nhưng không gửi tiếp được. Nhóm chung không bị ảnh hưởng.
- Người ngoài hội thoại nhận `404`, giống như hội thoại không tồn tại.

Ví dụ tạo nhóm, khi Mai đã là bạn của cả An và Bình:

```bash
curl -X POST http://localhost:8080/api/v1/conversations/groups \
  -H "Authorization: Bearer $MAI" -H "Content-Type: application/json" \
  -H "Idempotency-Key: 99000000-0000-4000-8000-000000000001" \
  -d '{"name":"Nhóm 9 SOA","member_ids":["<id của An>","<id của Bình>"]}'
```

```json
{
  "id": "c2000000-0000-4000-8000-000000000001",
  "type": "group",
  "name": "Nhóm 9 SOA",
  "created_by": { "id": "a1000000-0000-4000-8000-000000000001", "username": "mai" },
  "member_count": 3,
  "created_at": "2026-12-15T10:05:00.123456Z"
}
```

### 5.3 Chat

Mọi endpoint có `{conversation_id}` đều trả `404 CONVERSATION_NOT_FOUND` nếu người gọi không ở trong hội thoại.

| Endpoint | Dùng để | Thành công | Lỗi riêng |
|---|---|---|---|
| `GET /api/v1/conversations/{conversation_id}/messages` | Lịch sử tin nhắn | `200` | `422 INVALID_RANGE` |
| `GET /api/v1/conversations/{conversation_id}/messages/search` | Tìm tin theo `q`, phân biệt dấu, không phân biệt hoa thường | `200` | |
| `POST /api/v1/conversations/{conversation_id}/attachments` | Tải tệp hoặc ghi âm lên | `201` | `403 FRIENDSHIP_REQUIRED`, `413 UPLOAD_TOO_LARGE`, `415 UNSUPPORTED_MEDIA_TYPE`, `422 INVALID_ATTACHMENT` |
| `GET /api/v1/conversations/{conversation_id}/attachments/{attachment_id}/content` | Tải tệp về | `200` | `404 ATTACHMENT_NOT_FOUND` |
| `POST /api/v1/conversations/{conversation_id}/read-state/open` | Vào phòng: chốt số tin chưa đọc rồi đánh dấu đã đọc. Bắt buộc có `visit_id` | `200` | |
| `GET /api/v1/conversations/{conversation_id}/read-state` | Xem mốc đã đọc của mình | `200` | |
| `PUT /api/v1/conversations/{conversation_id}/read-state` | Đẩy mốc đã đọc lên `through_seq` | `200` | `422 READ_AHEAD` |
| `GET /api/v1/conversations/{conversation_id}/read-state/receipt` | Mốc đã đọc xa nhất trong số những người khác. Với nhóm, mốc này không có nghĩa là mọi người đều đã đọc | `200` | |
| `POST /api/v1/conversations/{conversation_id}/unread-summary` | Tóm tắt tin chưa đọc lúc vào phòng | `200` | `404 NOT_FOUND`, `503 SUMMARY_UNAVAILABLE` |
| `POST /api/v1/conversations/{conversation_id}/summary` | Tóm tắt tin từ `start_at` tới trước `end_before` | `200` | `503 SUMMARY_UNAVAILABLE` |
| `POST /api/v1/tts` | Đọc văn bản thành tiếng, trả MP3 | `200` | `503 TTS_UNAVAILABLE` |

- **Gửi tệp gồm hai bước.** Tải tệp lên để lấy `id`, sau đó gửi `message.send` với `content` là `{"type":"file","attachment_id":"<id>"}`. Với ghi âm, tải lên bằng `kind=audio` rồi gửi `"type":"audio"`. Tệp không được gửi trong 24 giờ sẽ hết hạn.
- **Loại tệp được nhận:** văn bản thuần, PDF, ảnh, video và âm thanh thông dụng. Danh sách đầy đủ nằm ở `uploadAttachment` trong `openapi.yaml`. Server xác định loại theo nội dung, không theo tên tệp.
- **`visit_id`** là UUID do client tạo mỗi lần người dùng vào phòng, gửi trong body: `{"visit_id":"<uuid>"}`. Gửi lại cùng `visit_id` thì `opened_unread_count` giữ nguyên như lần đầu. Gửi `visit_id` đó tới `unread-summary` để tóm tắt đúng những tin chưa đọc của lần vào phòng ấy; không gửi thì server lấy lần vào phòng gần nhất, hoặc các tin đang chưa đọc nếu chưa vào phòng lần nào. `visit_id` không tồn tại thì `unread-summary` trả `404 NOT_FOUND`.
- **Mốc đã đọc chỉ tăng.** Gửi `through_seq` nhỏ hơn mốc hiện tại thì mốc giữ nguyên; lớn hơn tin mới nhất thì nhận `READ_AHEAD`.
- **Tóm tắt** cần model AI chạy trong container `ollama`. **`/tts`** cần khóa Azure Speech; chưa cấu hình thì trả `TTS_UNAVAILABLE`.

Ví dụ tải tệp lên:

```bash
curl -X POST http://localhost:8080/api/v1/conversations/<conversation_id>/attachments \
  -H "Authorization: Bearer $MAI" -F "kind=file" -F "file=@baocao.pdf"
```

### 5.4 API nội bộ

Hai endpoint này chỉ để các service gọi nhau, bằng token riêng của service. Gọi từ ngoài qua Gateway luôn nhận `404`. Token đúng nhưng của service không được phép thì nhận `403 SERVICE_FORBIDDEN`.

| Endpoint | Ai gọi | Dùng để |
|---|---|---|
| `GET /internal/v1/users/{user_id}` | Social gọi Identity | Kiểm tra người nhận lời mời có tồn tại không |
| `GET /internal/v1/conversations/{conversation_id}/members/{user_id}/permissions` | Chat gọi Social | Hỏi người dùng có được đọc và gửi tin trong hội thoại không |

## 6. WebSocket

Địa chỉ `ws://localhost:8080/ws/v1/chat`. Một kết nối dùng được cho nhiều hội thoại.

| Client gửi | Server trả lời | Ý nghĩa |
|---|---|---|
| `session.authenticate` | `session.ready` | Xác thực. Phải gửi đầu tiên, trong 5 giây |
| `conversation.subscribe` | `conversation.subscribed` | Vào phòng, kèm `latest_seq` là số thứ tự tin mới nhất |
| `conversation.unsubscribe` | `conversation.unsubscribed` | Rời phòng |
| `message.send` | `message.ack` | Gửi tin. Chỉ trả lời sau khi tin đã lưu |

Server còn tự gửi `message.created` khi có tin mới, `read_state.updated` khi có người cập nhật mốc đã đọc, và `error` khi có lỗi:

```json
{
  "type": "error",
  "request_id": "<request_id của frame bị lỗi, hoặc null>",
  "code": "NOT_SUBSCRIBED",
  "message": "Subscribe to this conversation first.",
  "retryable": false
}
```

| Mã đóng kết nối | Nguyên nhân |
|---|---|
| `4401` | Token sai hoặc hết hạn, hoặc gửi lệnh khác trước khi xác thực |
| `4408` | Quá 5 giây chưa xác thực |
| `1003` | Gửi frame nhị phân thay vì văn bản |
| `1008` | Frame đầu tiên sai cấu trúc |
| `1009` | Frame lớn hơn 32 KiB |
| `1013` | Client nhận quá chậm, server không gửi được tin trong 2 giây. Hãy kết nối lại |

**Kết nối lại sau khi mất mạng:**

1. Mở kết nối mới, xác thực và vào lại phòng. Tạm giữ các `message.created` nhận được.
2. Lấy tin bị lỡ: `GET .../messages?after_seq=<seq cuối đã có>&through_seq=<latest_seq>`. Khi `has_more` là `true`, gọi tiếp với `after_seq` là `seq` lớn nhất vừa nhận và giữ nguyên `through_seq`.
3. Khi `has_more` là `false`, gộp hai nguồn, bỏ tin trùng theo `id` và xếp theo `seq`.
4. Gửi lại các tin chưa có `message.ack`, giữ nguyên `client_message_id` và nội dung.

Ví dụ client đã có tới tin 40 và `latest_seq` là 105. Với `limit` mặc định là 30, client gọi ba lần, `after_seq` lần lượt là 40, 70 và 100, để lấy các tin 41–70, 71–100 và 101–105. Nếu chỉ gọi một lần thì thiếu 35 tin.

Lỗi chỉ có ở WebSocket:

| `code` | Nguyên nhân |
|---|---|
| `INVALID_FRAME` | Frame không phải JSON hoặc sai cấu trúc |
| `NOT_SUBSCRIBED` | Gửi tin khi chưa vào phòng |
| `ALREADY_AUTHENTICATED` | Xác thực hai lần trên một kết nối |
| `CLIENT_MESSAGE_ID_CONFLICT` | Dùng lại `client_message_id` cho nội dung khác |
| `ATTACHMENT_IN_USE` | Tệp đã được gửi trong một tin khác |
| `ATTACHMENT_KIND_MISMATCH` | Loại tin không khớp loại tệp, ví dụ gửi `audio` với tệp thường |

## 7. Tài liệu liên quan

- [Kế hoạch vòng đời API](Lifecycle_Plan.md): khi nào API thay đổi và báo trước thế nào
- [Các API design pattern đã dùng](api-design-patterns-demo.md)
- [README](../README.md): kiến trúc, cấu hình, cách chạy test
- [Bộ test API](../webchat/apitest): các bộ Postman trong `collections/`, kịch bản tải bằng Locust và k6
