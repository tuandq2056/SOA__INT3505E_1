# Đối chiếu frontend với hợp đồng API

Frontend hiện có xác thực, bạn bè, mở hội thoại riêng, tạo nhóm và xem thành viên, chat text/tệp/ghi âm thoại, tìm kiếm tin nhắn tiếng Việt có dấu, đọc tin nhắn mới (TTS), mốc đọc theo phiên mở (`read-state/open`), tóm tắt tin chưa đọc và tóm tắt đoạn chat với mô hình AI (Ollama). Ứng dụng hoạt động thuần ở chế độ **live** (không còn chế độ Prism/mock transport), kết nối trực tiếp Gateway/backend qua REST và WebSocket theo OpenAPI/AsyncAPI.

Nguồn đối chiếu: [OpenAPI](../webchat/contracts/openapi.yaml), [AsyncAPI](../webchat/contracts/asyncapi.yaml), [API client](../webchat/web/src/lib/api.ts), [AuthProvider](../webchat/web/src/auth/AuthProvider.tsx), [ttsQueue.ts](../webchat/web/src/chat/ttsQueue.ts) và các màn hình trong [components](../webchat/web/src/components/).

## REST công khai

Tất cả đường dẫn dưới đây có tiền tố `/api/v1`. Có 25 operation công khai cốt lõi; hai operation `/internal/v1/...` dành cho giao tiếp giữa dịch vụ và không được frontend gọi. Frontend có luồng sử dụng **23/25** operation công khai trong bảng đối chiếu dưới đây.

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
| `POST /conversations/groups` | `createGroupConversation` | Tạo nhóm từ tên nhóm (1–80 ký tự) và 2–49 bạn bè (`3–50` thành viên); tự sinh `Idempotency-Key` (UUID) theo payload form và giữ nguyên key khi thử lại ([CreateGroupDialog.tsx](../webchat/web/src/components/CreateGroupDialog.tsx)). |
| `GET /conversations` | `listConversations` | Danh sách hội thoại, lọc tên trên dữ liệu đã tải, tải thêm bằng cursor. |
| `GET /conversations/{conversation_id}` | `getConversation` | Tải lại thông tin nhóm mới nhất khi mở hộp thoại thành viên ([GroupMembersDialog](../webchat/web/src/components/ConversationPanel.tsx)). |
| `GET /conversations/{conversation_id}/members` | `listConversationMembers` | Xem danh sách thành viên nhóm với vai trò (`Người tạo`, `Bạn`) và phân trang cursor ([GroupMembersDialog](../webchat/web/src/components/ConversationPanel.tsx)). |
| `POST /conversations/{conversation_id}/attachments` | `uploadAttachment` | Tải tệp đính kèm (`<= 25 MB`) hoặc âm thanh từ trình chọn tệp / bộ thu âm `MediaRecorder` (`<= 10 MB`) qua `multipart/form-data`, sau đó gửi `message.send` qua WebSocket. |
| `GET /conversations/{conversation_id}/attachments/{attachment_id}/content` | `downloadAttachment` | Tải nội dung bằng Bearer token để tải tệp xuống trình duyệt hoặc tạo `blob:` URL phát trong `<audio>` và hàng đợi phát tự động ([AttachmentMessage.tsx](../webchat/web/src/components/AttachmentMessage.tsx)). |
| `GET /conversations/{conversation_id}/messages` | `listMessages` | Đọc lịch sử, hiển thị tăng dần theo `seq`, tải tin cũ bằng `before_seq` và đồng bộ phần thiếu bằng `after_seq`/`through_seq`. |
| `GET /conversations/{conversation_id}/messages/search` | `searchMessages` | Tìm kiếm tin nhắn văn bản tiếng Việt trong cuộc trò chuyện (1–200 ký tự, giữ nguyên dấu tiếng Việt, không phân biệt hoa/thường), hỗ trợ phân trang `before_seq` và nhảy tới tin nhắn đã tải. |
| `POST /conversations/{conversation_id}/read-state/open` | `openConversationReadState` | Ghi nhận `opened_unread_count` theo `visit_id` (UUID) khi mở cuộc trò chuyện và cập nhật mốc đọc mới nhất. |
| `GET /conversations/{conversation_id}/read-state` | `getReadState` | Mốc đọc của bản thân và số tin văn bản chưa đọc cho các hội thoại nền. |
| `PUT /conversations/{conversation_id}/read-state` | `putReadState` | Tự động cập nhật mốc đọc khi có tin nhắn văn bản mới đến lúc đang mở phòng. |
| `POST /conversations/{conversation_id}/unread-summary` | `createUnreadSummary` | Tóm tắt tin chưa đọc theo `visit_id` đã ghi nhận lúc mở phòng hoặc tin mới phát sinh; giữ nguyên mốc đọc. |
| `POST /conversations/{conversation_id}/summary` | `createConversationSummary` | Bảng **Tóm tắt AI** theo khoảng thời gian (`start_at`, `end_before`, `limit`), hỗ trợ mốc chọn nhanh, tùy chỉnh ngày/giờ và hủy yêu cầu đang chạy. |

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

## Nhóm, tìm kiếm, đính kèm, thu âm thoại và TTS (Tuần 15)

- **Tạo nhóm & Thành viên**: [CreateGroupDialog.tsx](../webchat/web/src/components/CreateGroupDialog.tsx) gửi `POST /api/v1/conversations/groups` kèm header `Idempotency-Key` (tái sử dụng khi payload giữ nguyên, tránh tạo trùng). Trong [ConversationPanel.tsx](../webchat/web/src/components/ConversationPanel.tsx), nút xem thành viên gọi song song `GET /conversations/{id}` và `GET /conversations/{id}/members` kèm phân trang cursor.
- **Tìm kiếm tin nhắn tiếng Việt có dấu**: thanh tìm kiếm trong hội thoại gọi `GET /conversations/{id}/messages/search?q=...`, giữ nguyên dấu tiếng Việt theo backend (tìm không dấu không khớp tin có dấu), hỗ trợ xem kết quả cũ hơn qua `before_seq` và cuộn tới tin nhắn khớp trong lịch sử đang hiển thị.
- **Đính kèm tệp & Bộ thu âm thoại (`MediaRecorder`)**: thanh soạn thảo cung cấp nút đính kèm tệp và nút **Thu âm tin nhắn thoại** (`voice-record-button`). Khi thu âm, trình duyệt yêu cầu `navigator.mediaDevices.getUserMedia({ audio: true })` và khởi tạo `MediaRecorder` (ưu tiên `audio/webm;codecs=opus`, `audio/webm`, `audio/ogg;codecs=opus`, `audio/mp4`; giới hạn 295 giây), cho phép hủy hoặc dừng để gửi trực tiếp qua `uploadAttachment` + WebSocket `message.send`. [AttachmentMessage.tsx](../webchat/web/src/components/AttachmentMessage.tsx) tải tệp bằng `downloadAttachment` kèm Bearer token, tạo `blob:` URL cho `<audio>` hoặc kích hoạt tải xuống trình duyệt.
- **Đọc tin nhắn mới (TTS — `Web Speech API`)**: [ttsQueue.ts](../webchat/web/src/chat/ttsQueue.ts) (`LivePlaybackController`) điều phối hàng đợi phát tuần tự không chồng âm cho phòng đang mở khi bật nút TTS trên tiêu đề hội thoại:
  - Dùng `window.speechSynthesis` / `SpeechSynthesisUtterance` với `lang = 'vi-VN'` và ưu tiên giọng `vi-VN` (`pickVietnameseVoice`).
  - Hàng đợi phát tuần tự cả tin văn bản mới và bản ghi âm đến trực tiếp (`onLiveMessage`), đồng thời tự ngắt phát tự động hoặc các `<audio>` khác khi người dùng bấm phát thủ công.
  - Lưu tùy chọn bật/tắt theo từng `(user.id, conversation.id)` trên thiết bị trong `localStorage` (`webchat.tts.v1`, có fallback bộ nhớ trong phiên nếu storage bị giới hạn).
  - Không bao giờ đọc tin của chính mình (`message.sender.id === currentUserId`) hoặc các tin cũ/backfill đã biết (`markKnownMessages` và `processedMessageIds`).
  - **Hủy ngay lập tức khi chuyển phòng**: chuyển hội thoại (`activate`), rời màn hình (`deactivate`), tắt nút TTS hoặc đăng xuất gọi `stopAll()` → `speechSynthesis.cancel()`, abort tải audio đang dở, dừng `<audio>` và xóa hàng đợi.

## Kiểm chứng E2E và phần còn lại

- **Kiểm chứng giao thức (harness Playwright)**: `npm --prefix webchat/web run test:e2e` chạy [chat.live.spec.ts](../webchat/web/e2e/chat.live.spec.ts) trên Vite live mode để kiểm tra frame `session.authenticate`, `conversation.subscribe`, chống trùng ACK/push, `client_message_id` replay, và kịch bản Issue #24 (cưỡng bức đóng socket khi peer gửi 5 tin liên tiếp, phát trùng `message.created` trong lúc subscribe, xác minh backfill + buffer merge đủ 5 tin theo `seq` không trùng).
- **Kiểm chứng backend thật (không mock)**: đặt `WEBCHAT_LIVE_GATEWAY_URL=http://127.0.0.1:8080` và chạy `npm --prefix webchat/web run test:e2e:live` ([full-live.spec.ts](../webchat/web/e2e/full-live.spec.ts)) với 3 kịch bản end-to-end:
  1. Hai người dùng đăng ký, đăng nhập lại, kết bạn, mở hội thoại, chat realtime, kiểm tra layout cuộn, và reload phân trang `before_seq`.
  2. Kịch bản Issue #24: cưỡng bức ngắt WebSocket của User A trong khi User B gửi 5 tin liên tiếp, khôi phục mạng và xác minh đủ 6 tin đúng thứ tự `seq` không trùng lặp.
  3. **Kịch bản Tuần 15 (3 người dùng)**: tạo nhóm 3 người qua UI (kiểm tra danh sách 3 thành viên), tìm kiếm tin nhắn tiếng Việt có dấu / không dấu, tải lên và tải xuống tệp đính kèm, thu âm tin nhắn thoại bằng nút **Thu âm tin nhắn thoại** (`MediaRecorder` + luồng WebAudio sine-wave thật gửi Opus/WebM qua Chat Service & `ffprobe`, phát qua `<audio src="blob:...">`), và kiểm chứng TTS (`vi-VN`) không đọc tin cũ/tin bản thân, dừng ngay khi chuyển sang hội thoại khác và giữ nguyên trạng thái bật trên thiết bị khi mở lại nhóm mà không đọc lặp tin cũ.
- **Mở rộng còn lại**: đăng nhập Google (`googleStart`, `googleExchange`) nếu được bật ở Gateway, cùng các endpoint vòng đời token mới bổ sung trong OpenAPI (`refreshToken`, `logout`, `revokeTokens`, `getMeV2`). TTS sử dụng Web Speech API phía trình duyệt và không dùng operation REST riêng.
