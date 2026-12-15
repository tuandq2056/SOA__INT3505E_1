# WebChat Web

Frontend React + TypeScript + Vite, giao diện tiếng Việt theo phong cách Telegram. Ứng dụng chỉ chạy ở chế độ **live** (kết nối trực tiếp Gateway/backend thật qua REST và WebSocket `/ws/v1/chat`, không còn chế độ Prism/mock transport).

## Khởi chạy với backend Docker (live-only)

Cần Node.js 22.12+, npm và Docker Compose. Các lệnh dưới đây chạy từ **thư mục gốc repo** `SOA__INT2505E_1`:

```powershell
# Khởi tạo khóa Docker khi chạy lần đầu hoặc nâng cấp từ bản cũ
python webchat/scripts/init_env.py

# 1. Khởi chạy hạ tầng backend (PostgreSQL, Redis, MinIO, Identity, Social, Chat, Nginx Gateway :8080)
make up-all
# Hoặc dùng trực tiếp Docker Compose:
docker compose -f webchat/docker-compose.yml up -d --build

# 2. (Tùy chọn) Nạp dữ liệu mẫu (long, lam, nghia, tuan)
make seed
```

Chạy frontend Vite ở chế độ dev HMR:

```powershell
npm.cmd --prefix webchat/web ci
Copy-Item webchat/web/.env.example webchat/web/.env
npm.cmd --prefix webchat/web run dev
```

Mở <http://127.0.0.1:5173>. Trên Linux/macOS dùng `npm` thay cho `npm.cmd` và `cp webchat/web/.env.example webchat/web/.env`.

Nếu terminal đang ở `webchat/web/`, dùng `npm.cmd ci`, `Copy-Item .env.example .env` và `npm.cmd run dev`. Lỗi `npm ci` báo thiếu lockfile kèm `Copy-Item` không tìm thấy `.env.example` thường do chạy nhầm tại gốc repo mà chưa dùng `--prefix`.

Tài khoản mẫu sau `make seed`: **`long` / `example123`** (hoặc đăng ký tài khoản mới trực tiếp trên màn hình `/#/register`). Giao diện luôn lấy danh tính từ `GET /api/v1/users/me`, không tự suy ra từ username đã nhập hay giải mã token.

## Cấu hình môi trường

File `webchat/web/.env`:

```dotenv
VITE_API_BASE_URL=http://127.0.0.1:8080
# Tùy chọn nếu WebSocket dùng origin riêng:
# VITE_WS_URL=ws://127.0.0.1:8080/ws/v1/chat
```

- `VITE_API_BASE_URL` là địa chỉ gốc của Gateway **không kèm `/api/v1`**. Để trống nếu phục vụ frontend và API cùng origin. Gateway/backend cần cho phép CORS từ origin frontend cùng các header `Authorization`, `Content-Type` khi chạy khác origin.
- `VITE_WS_URL`, nếu đặt, phải là URL `ws://` hoặc `wss://` không chứa thông tin đăng nhập, query hay fragment. Mặc định frontend suy ra `/ws/v1/chat` từ `VITE_API_BASE_URL` (HTTP → WS, HTTPS → WSS).
- `VITE_*` là cấu hình công khai được đóng gói khi build; không đặt secret hoặc token tại đây.

## Phạm vi đã làm

- Đăng ký `POST /api/v1/auth/register`, tự đăng nhập sau khi tạo thành công.
- Đăng nhập `POST /api/v1/auth/login`, dùng `access_token` làm Bearer token.
- Gọi `GET /api/v1/users/me` trước khi mở ứng dụng và khi khôi phục phiên.
- Lưu token cùng hạn dùng trong `sessionStorage`; không lưu mật khẩu. Đăng xuất, hết hạn và protected `401` xóa phiên.
- Validation đăng ký theo hợp đồng: username 3–32 ký tự ASCII chữ/số/`_`, mật khẩu 8–128 Unicode code points, giữ nguyên khoảng trắng. Đăng nhập chấp nhận chuỗi ngắn theo `LoginRequest`.
- Danh sách hội thoại và lịch sử có trạng thái tải/lỗi/rỗng, nút thử lại, phân trang và tìm theo tên hội thoại đã tải.
- Tin của bản thân được xác định bằng **`message.sender.id === user.id`** với user từ `/users/me`. Tin được sắp tăng dần theo `seq` khi hiển thị.
- Mục **Bạn bè** trên thanh điều hướng: danh sách bạn bè có phân trang, lọc theo tên trong các trang đã tải, tìm người dùng theo username chính xác qua `GET /api/v1/users/by-username/{username}`.
- Gửi lời mời kết bạn; xem lời mời đã nhận/đã gửi; chấp nhận, từ chối và hủy lời mời theo quyền của người gửi/người nhận. Xử lý lời mời ngược chiều qua `error.related_id`.
- Bỏ kết bạn qua `DELETE /api/v1/friends/{friend_id}` và mở hội thoại riêng qua `PUT /api/v1/conversations/direct/{friend_id}`.
- Tạo nhóm trò chuyện (`POST /api/v1/conversations/groups` với `Idempotency-Key`, 2–49 bạn bè) và xem chi tiết nhóm/danh sách thành viên có phân trang (`GET /api/v1/conversations/{id}`, `GET /api/v1/conversations/{id}/members`).
- Tìm kiếm tin nhắn văn bản tiếng Việt trong cuộc trò chuyện (`GET /api/v1/conversations/{id}/messages/search`), giữ nguyên dấu tiếng Việt, hỗ trợ phân trang `before_seq` và nhảy tới tin nhắn đang hiển thị.
- Đính kèm tệp (`<= 25 MB`) và âm thanh (`<= 10 MB`) qua `POST /api/v1/conversations/{id}/attachments` + WebSocket `message.send`; tải tệp hoặc nạp âm thanh phát qua `blob:` URL từ `GET /api/v1/conversations/{id}/attachments/{attachment_id}/content` với Bearer token.
- **Thu âm tin nhắn thoại (`MediaRecorder`)**: nút micro ngay trên thanh soạn thảo gọi `navigator.mediaDevices.getUserMedia` + `MediaRecorder` (ưu tiên `audio/webm;codecs=opus`), hiển thị thanh đếm thời gian, cho phép hủy hoặc dừng để gửi trực tiếp (tự dừng ở 295 giây).
- **Đọc tin nhắn mới (TTS — Web Speech API)**: nút **`Tự đọc tin` / `Đang tự đọc`** trên tiêu đề hội thoại dùng `window.speechSynthesis` (`lang = 'vi-VN'`, ưu tiên giọng `vi-VN`), hàng đợi phát tuần tự không chồng âm cho tin văn bản mới và bản ghi âm mới, lưu tùy chọn theo `(user_id, conversation_id)` trên thiết bị (`localStorage`), không đọc tin cũ hay tin của chính mình, và dừng ngay lập tức khi chuyển hội thoại, tắt TTS hoặc phát audio thủ công.
- Chat text: Enter để gửi, Shift+Enter xuống dòng, tối đa 4.000 Unicode code points; trạng thái đang gửi/lỗi, gửi lại cùng `client_message_id`, chống ACK/push trùng, đồng bộ lịch sử khi kết nối lại và hiển thị trạng thái **`✓ Đã nhận`** dưới tin mới nhất.
- Mốc đọc theo phiên mở (`POST /api/v1/conversations/{id}/read-state/open` kèm `visit_id`), tự động cập nhật mốc đọc khi đang xem hội thoại, **Tóm tắt tin chưa đọc** (`POST .../unread-summary`) và bảng **Tóm tắt AI** theo khoảng thời gian (`POST .../summary` dùng mô hình Ollama `qwen3:4b-instruct`).
- Giao diện responsive, thông tin tài khoản, hiện/ẩn mật khẩu và điều hướng bằng bàn phím.

Xem [bảng đối chiếu hợp đồng frontend](../../docs/frontend-contract-coverage.md) để biết các thao tác đã có và còn thiếu.

## Giao thức WebSocket, Reconnect và Backfill (Issue #24)

Frontend dùng WebSocket trình duyệt kết nối tới `/ws/v1/chat`:

- `access_token` được gửi qua frame `session.authenticate` ngay khi socket mở; URL không chứa token.
- Sau `session.ready` (kiểm tra khớp `user_id`), client gửi `conversation.subscribe` cho phòng đang mở.
- Khi mất kết nối và **reconnect**, client thực hiện tuần tự:
  1. Xác thực lại (`session.authenticate` → `session.ready`) và subscribe lại (`conversation.subscribe` → `conversation.subscribed` kèm `latest_seq`).
  2. Trong lúc phòng ở trạng thái `syncing`, mọi frame `message.created` đến sớm được giữ tạm trong `room.buffer` (theo `message.id`).
  3. Client tải phần lịch sử còn thiếu qua REST `GET /api/v1/conversations/{id}/messages?after_seq=...&through_seq=...` với phân trang `limit=100` (tối đa `MAX_BACKFILL_PAGES = 100` và chặn vòng lặp không tiến triển).
  4. Gộp theo lô (`batch deduplicated merge`): kết hợp kết quả backfill REST với `room.buffer`, khử trùng theo `message.id`, sắp tăng dần theo `seq` rồi cập nhật một lần qua `mergeConversationMessages`.
  5. Chuyển phòng sang `ready` và thực hiện **pending replay**: gửi lại các tin chưa được ACK với nguyên `client_message_id` và `content`.
- Mất kết nối tự retry với backoff giới hạn (`1s, 2s, 4s, 8s, 15s`); hết số lần thử sẽ hiện nút **Kết nối lại** để người dùng kích hoạt thủ công. ACK timeout hoặc lỗi cho phép retry hiển thị nút **Gửi lại**; lỗi không cho retry giữ nguyên nguyên nhân.

## Kiểm tra

```powershell
npm.cmd --prefix webchat/web run build       # TypeScript + production bundle trong webchat/web/dist/
npm.cmd --prefix webchat/web test            # Unit tests (Vitest): API, session, AuthProvider, realtime reconnect/backfill/merge
npm.cmd --prefix webchat/web run test:e2e    # Playwright live-chat-chrome (chat.live.spec.ts, Vite live :5175 + WS/REST harness)
```

Chạy Full Live E2E với backend Docker thật (Gateway + Identity + Social + Chat + PostgreSQL):

```powershell
$env:WEBCHAT_LIVE_GATEWAY_URL = 'http://127.0.0.1:8080'
npm.cmd --prefix webchat/web run test:e2e:live
```

- `test:e2e` chạy dự án `live-chat-chrome` (`e2e/chat.live.spec.ts`) trên Vite cổng **5175** (không cần Prism; `full-live-e2e` tự skip nếu chưa đặt `WEBCHAT_LIVE_GATEWAY_URL`).
- `test:e2e:live` chạy dự án `full-live-e2e` (`e2e/full-live.spec.ts`) trên Vite cổng **5176** (hoặc `WEBCHAT_LIVE_WEB_URL` nếu trỏ tới container web dựng sẵn), kiểm chứng trên backend Docker thật (không mock):
  1. Hai trình duyệt thật đăng ký, đăng nhập, kết bạn, chat realtime, kiểm tra layout cuộn và reload phân trang lịch sử `before_seq`.
  2. Kịch bản **Issue #24**: cưỡng bức ngắt WebSocket của User A trong khi User B gửi 5 tin liên tiếp, khôi phục mạng và xác minh đủ 6 tin đúng thứ tự `seq` không trùng lặp.
  3. Kịch bản **Tuần 15 (3 người dùng)**: tạo nhóm 3 người và xem thành viên qua UI, tìm kiếm tiếng Việt có dấu / không dấu, tải lên/tải xuống tệp đính kèm, thu âm trực tiếp qua nút **Thu âm tin nhắn thoại** (`MediaRecorder` + WebAudio sine-wave thật → Opus/WebM qua Chat Service & `ffprobe` → `<audio src="blob:...">`), và kiểm chứng TTS (`vi-VN`) dừng ngay khi chuyển phòng cùng lưu trạng thái trên thiết bị.
- Có thể đổi cổng bằng `WEBCHAT_E2E_LIVE_WEB_PORT` và `WEBCHAT_E2E_FULL_LIVE_WEB_PORT`. Report HTML nằm trong `playwright-report/`; trace và ảnh trong `test-results/` (đã ignore).

## Cấu trúc

```text
src/
  auth/          # AuthProvider, lưu/khôi phục phiên và unit tests
  chat/          # Giao thức WebSocket (realtime.ts), merge state (messageState.ts), hàng đợi TTS/audio (ttsQueue.ts), hook và unit tests
  lib/           # API client, kiểu dữ liệu, xử lý lỗi và unit tests
  components/    # Đăng nhập/đăng ký, khung chat, tạo nhóm, đính kèm/thu âm, bạn bè, icon và thương hiệu
  App.tsx        # Chọn màn hình theo trạng thái xác thực
  main.tsx
  styles.css
e2e/
  chat.live.spec.ts   # E2E giao thức WebSocket/backfill/buffer merge/reconnect với harness Playwright
  full-live.spec.ts   # E2E nhiều người dùng trên backend Docker thật (không mock, gồm Issue #24 & Tuần 15)
```

## Thiết kế

Tham chiếu do nhóm cung cấp: [Telegram UI Screens — Figma Community](https://www.figma.com/design/5XAVMVtJMQMFsg1z6pA6P1/Telegram-UI-Screens--Community-?node-id=0-7995).
Giao diện được dựng theo phong cách Telegram (tông xanh, danh sách hội thoại, avatar và bong bóng tin nhắn). Font Be Vietnam Pro tải từ Google Fonts, có font hệ thống dự phòng.
