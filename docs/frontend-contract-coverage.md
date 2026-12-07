# Đối chiếu frontend với hợp đồng API

Frontend hiện có xác thực, bạn bè, mở hội thoại riêng, chat text, mốc đọc và tóm tắt tin chưa đọc. Ứng dụng hoạt động thuần ở chế độ **live** (không còn chế độ Prism/mock transport), kết nối trực tiếp Gateway/backend qua REST và WebSocket theo OpenAPI/AsyncAPI.

Nguồn đối chiếu: [OpenAPI](../webchat/contracts/openapi.yaml), [AsyncAPI](../webchat/contracts/asyncapi.yaml), [API client](../webchat/web/src/lib/api.ts), [AuthProvider](../webchat/web/src/auth/AuthProvider.tsx) và các màn hình trong [components](../webchat/web/src/components/).

## REST công khai

Tất cả đường dẫn dưới đây có tiền tố `/api/v1`. Có 23 operation công khai; hai operation `/internal/v1/...` dành cho giao tiếp giữa dịch vụ và không được frontend gọi. Frontend có luồng sử dụng 15/23 operation công khai.

| Method và đường dẫn | Operation | Frontend |
| --- | --- | --- |
| `POST /auth/register` | `register` | Đăng ký, sau đó đăng nhập và lấy hồ sơ hiện tại. |
| `POST /auth/login` | `login` | Nhận `access_token`; mật khẩu đăng nhập không bị áp quy tắc độ dài tối thiểu của đăng ký. |
| `GET /users/me` | `getMe` | Nguồn định danh sau đăng nhập và khi khôi phục phiên; đối chiếu `user.id` với `message.sender.id`. |
| `GET /users/by-username/{username}` | `getUserByUsername` | Tìm đúng tên đăng nhập, không phân biệt hoa/thường; không phải tìm kiếm gần đúng. |
| `GET /auth/google/start` | `googleStart` | Chưa có giao diện đăng nhập Google. |
| `POST /auth/google/exchange` | `googleExchange` | Chưa tích hợp đổi mã Google. |
| `POST /friend-requests` | `createFriendRequest` | Gửi lời mời; dùng ID người nhận từ kết quả tìm kiếm. |
| `GET /friend-requests` | `listFriendRequests` | Danh sách lời mời đang chờ (`status=pending`) đã nhận/đã gửi, có phân trang cursor. Chưa có bộ chọn lịch sử các trạng thái khác trên giao diện. |
| `PATCH /friend-requests/{request_id}` | `decideFriendRequest` | Người nhận chấp nhận/từ chối; người gửi hủy lời mời. |
| `GET /friends` | `listFriends` | Danh sách bạn bè và phân trang cursor. |
| `DELETE /friends/{friend_id}` | `deleteFriend` | Hủy kết bạn; xử lý response `204` không có JSON. |
| `PUT /conversations/direct/{friend_id}` | `putDirectConversation` | Mở hội thoại riêng từ một người bạn; nhận hội thoại do server trả về. |
| `POST /conversations/groups` | `createGroupConversation` | Chưa có luồng tạo nhóm. |
| `GET /conversations` | `listConversations` | Danh sách hội thoại, lọc tên trên dữ liệu đã tải, tải thêm bằng cursor. |
| `GET /conversations/{conversation_id}` | `getConversation` | Chưa gọi riêng; màn hình dùng metadata từ danh sách hoặc kết quả mở chat. |
| `GET /conversations/{conversation_id}/members` | `listConversationMembers` | Chưa có màn hình thành viên nhóm. |
| `POST /conversations/{conversation_id}/attachments` | `uploadAttachment` | Chưa có gửi tệp/ghi âm. |
| `GET /conversations/{conversation_id}/attachments/{attachment_id}/content` | `downloadAttachment` | Chưa có tải/phát nội dung tệp; lịch sử chỉ hiện tên attachment nếu có. |
| `GET /conversations/{conversation_id}/messages` | `listMessages` | Đọc lịch sử, hiển thị tăng dần theo `seq`, tải tin cũ bằng `before_seq` và đồng bộ phần thiếu bằng `after_seq`/`through_seq`. |
| `GET /conversations/{conversation_id}/messages/search` | `searchMessages` | Chưa có tìm kiếm nội dung tin nhắn. Ô tìm hội thoại không gọi operation này. |
| `GET /conversations/{conversation_id}/read-state` | `getReadState` | Mốc đọc của bản thân và số tin văn bản chưa đọc. |
| `PUT /conversations/{conversation_id}/read-state` | `putReadState` | Nút đánh dấu chủ động, chặn vượt phần đã tải và snapshot server; không tự đánh dấu khi mở hội thoại. |
| `POST /conversations/{conversation_id}/unread-summary` | `createUnreadSummary` | POST không body, hiển thị ready/empty, nguồn/phạm vi/snapshot, lỗi và thử lại; không thay đổi mốc đọc. |

Client gửi `Authorization: Bearer <access_token>` cho request có xác thực (không gửi header `Prefer` hay tham số mock). Token và thời điểm hết hạn nằm trong `sessionStorage`; hồ sơ hiện tại được lấy lại từ `/users/me`. Lỗi hiển thị theo `error.code`; phản hồi `401` của request có xác thực xóa phiên, kể cả khi body trống. Client giữ `error.related_id` cho trường hợp lời mời ngược chiều đã tồn tại.

## Chế độ vận hành Live và hạ tầng Docker

- Frontend cấu hình qua `VITE_API_BASE_URL=http://127.0.0.1:8080` (origin Gateway, không kèm `/api/v1`) và tùy chọn `VITE_WS_URL` (`ws://` hoặc `wss://` trỏ tới `/ws/v1/chat`). Biến `VITE_API_MODE` và cơ chế Prism/mock đã được loại bỏ hoàn toàn.
- Khởi chạy toàn bộ dịch vụ backend (Identity, Social, Chat, PostgreSQL, Redis, MinIO, Nginx Gateway) từ thư mục gốc repo bằng `make up-all` (hoặc `docker compose -f webchat/docker-compose.yml up -d --build`), và nạp dữ liệu mẫu bằng `make seed` nếu cần tài khoản demo (`long` / `example123`).

## Chat, WebSocket và đồng bộ khi kết nối lại (Issue #24)

Client trong [realtime.ts](../webchat/web/src/chat/realtime.ts) và [messageState.ts](../webchat/web/src/chat/messageState.ts) hỗ trợ frame xác thực, subscribe/unsubscribe, gửi text, ACK, push và error. Xác thực gửi ngay khi socket mở qua frame `session.authenticate`, không đặt token trên URL; `session.ready.user_id` phải khớp `/users/me`. Lỗi phiên hoặc hết hạn đóng kết nối và xóa phiên.

Luồng phục hồi kết nối (Issue #24):

1. Khi mất kết nối, client retry theo backoff giới hạn (`1s, 2s, 4s, 8s, 15s`) hoặc kết nối lại thủ công qua nút **Kết nối lại**.
2. Sau khi kết nối lại, client xác thực lại (`session.authenticate` → `session.ready`) và subscribe lại (`conversation.subscribe` → `conversation.subscribed` với `latest_seq`).
3. Trong lúc phòng đang `syncing`, các sự kiện `message.created` đến trong lúc đồng bộ được giữ trong `room.buffer` theo `message.id`.
4. Client tải phần tin bị lỡ bằng `GET /api/v1/conversations/{id}/messages?after_seq=...&through_seq=...` tới snapshot `latest_seq`, phân trang `limit=100` (giới hạn `MAX_BACKFILL_PAGES = 100` và chặn vòng lặp không tiến triển).
5. Kết quả REST backfill và `room.buffer` được gộp theo lô (`batch deduplicated merge`), khử trùng theo `message.id`, sắp tăng dần theo `seq` và đẩy vào state qua `mergeConversationMessages`.
6. Sau khi phòng chuyển `ready`, các tin đang chờ (`pending`) giữ nguyên `client_message_id` và nội dung để thực hiện **pending replay**. ACK timeout/lỗi retryable cho phép gửi lại chủ động; lỗi không cho retry giữ nguyên nguyên nhân. Có dọn socket, timer và request khi đăng xuất.

`GET /read-state` lấy mốc đọc ban đầu; giao diện chỉ chuyển mốc đọc sau response `PUT /read-state` thành công và xem tóm tắt không tự đánh dấu đã đọc. Khi đọc lịch sử mới hoặc nhận tin realtime chéo thời điểm, frontend đối chiếu các tin văn bản mới để giữ đúng số `unread_text_count`.

## Kiểm chứng E2E và phần còn lại

- **Kiểm chứng giao thức (harness Playwright)**: `npm --prefix webchat/web run test:e2e` chạy [chat.live.spec.ts](../webchat/web/e2e/chat.live.spec.ts) trên Vite live mode để kiểm tra frame `session.authenticate`, `conversation.subscribe`, chống trùng ACK/push, `client_message_id` replay, và kịch bản Issue #24 (cưỡng bức đóng socket khi peer gửi 5 tin liên tiếp, phát trùng `message.created` trong lúc subscribe, xác minh backfill + buffer merge đủ 5 tin theo `seq` không trùng).
- **Kiểm chứng backend thật (2 người dùng, không mock)**: đặt `WEBCHAT_LIVE_GATEWAY_URL=http://127.0.0.1:8080` và chạy `npm --prefix webchat/web run test:e2e:live` ([full-live.spec.ts](../webchat/web/e2e/full-live.spec.ts)) để kiểm chứng đăng ký, đăng nhập, kết bạn, mở hội thoại, chat realtime, phân trang `before_seq`, đánh dấu đã đọc và kịch bản Issue #24 cưỡng bức ngắt WebSocket của User A trong khi User B gửi 5 tin liên tiếp trên Chat Service + PostgreSQL thật.
- **Mở rộng còn lại**: nhóm và thành viên, tìm nội dung tin, upload/download/phát tệp và audio, TTS, đăng nhập Google nếu được bật. TTS chưa được triển khai; OpenAPI hiện không định nghĩa operation REST riêng cho TTS.
