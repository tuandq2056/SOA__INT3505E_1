# WebChat Web — tuần 13

Frontend React + TypeScript + Vite, giao diện tiếng Việt theo phong cách Telegram.

## Chạy trên Prism

Cần Node.js 22.12+ và npm. Các lệnh dưới đây chạy từ **thư mục gốc repo**
`SOA__INT2505E_1` (nơi có thư mục `webchat/`):

```powershell
npm.cmd --prefix webchat/web ci
Copy-Item webchat/web/.env.example webchat/web/.env
```

Mở hai terminal tại thư mục gốc repo:

```powershell
# Terminal 1: Prism đọc trực tiếp hợp đồng trong repo.
npm.cmd --prefix webchat/web run mock
```

```powershell
# Terminal 2: frontend.
npm.cmd --prefix webchat/web run dev
```

Mở <http://127.0.0.1:5173>. API mặc định là `http://localhost:4010`.
Trên Linux/macOS có thể dùng `npm` thay cho `npm.cmd` và `cp webchat/web/.env.example webchat/web/.env`.

Nếu terminal đã ở `webchat/web/`, dùng `npm.cmd ci`, `Copy-Item .env.example .env`,
`npm.cmd run mock` và `npm.cmd run dev` như bình thường. Lỗi `npm ci` báo thiếu lockfile
kèm `Copy-Item` không tìm thấy `.env.example` thường do chạy nhầm tại gốc repo mà chưa dùng `--prefix`.

Tài khoản demo: **`long` / `example123`**. Đăng nhập xong, chọn hội thoại `lam` nếu đang dùng màn hình nhỏ. Lịch sử mẫu có hai tin của Long ở bên phải và một tin của Lâm ở bên trái.

Prism là mock không lưu trạng thái: đăng ký không tạo tài khoản thật, mật khẩu sai vẫn có thể nhận response thành công mặc định và mọi thông tin đăng nhập hợp lệ theo schema đều trả example Long. Để kiểm chứng xác thực thật cần Identity Service tuần 14. Giao diện luôn lấy danh tính từ `GET /api/v1/users/me`, không tự suy ra từ username đã nhập hay giải mã token.

## Phạm vi đã làm

- Đăng ký `POST /api/v1/auth/register`, tự đăng nhập sau khi tạo thành công.
- Đăng nhập `POST /api/v1/auth/login`, dùng `access_token` làm Bearer token.
- Gọi `GET /api/v1/users/me` trước khi mở ứng dụng và khi khôi phục phiên.
- Lưu token cùng hạn dùng trong `sessionStorage`; không lưu mật khẩu. Đăng xuất, hết hạn và protected 401 xóa phiên.
- Validation đăng ký theo hợp đồng: username 3–32 ký tự ASCII chữ/số/`_`, mật khẩu 8–128 Unicode code points, giữ nguyên khoảng trắng. Đăng nhập chấp nhận chuỗi ngắn theo `LoginRequest`.
- Danh sách hội thoại và lịch sử có trạng thái tải/lỗi/rỗng, nút thử lại, phân trang và tìm theo tên hội thoại đã tải.
- Tin của bản thân được xác định bằng **`message.sender.id === user.id`** với user từ `/users/me`. Tin được sắp tăng dần theo `seq` khi hiển thị.
- Mục **Bạn bè** trên thanh điều hướng: danh sách bạn bè có phân trang, lọc theo tên trong các trang đã tải, tìm người dùng theo username chính xác qua `GET /api/v1/users/by-username/{username}`.
- Gửi lời mời kết bạn; xem lời mời đã nhận/đã gửi; chấp nhận, từ chối và hủy lời mời theo quyền của người gửi/người nhận. Xử lý lời mời ngược chiều qua `error.related_id`.
- Bỏ kết bạn qua `DELETE /api/v1/friends/{friend_id}` và mở hội thoại riêng qua `PUT /api/v1/conversations/direct/{friend_id}`.
- Chat text: Enter để gửi, Shift+Enter xuống dòng, tối đa 4.000 Unicode code points; trạng thái đang gửi/lỗi, gửi lại cùng `client_message_id`, chống ACK/push trùng và đồng bộ lịch sử khi kết nối lại.
- Lấy mốc đọc/số tin văn bản chưa đọc; nút **Đánh dấu đã đọc** chỉ cập nhật tới phần đã tải trong snapshot server. Đây là mốc đọc của chính bạn, không phải biên nhận đã đọc của người bên kia.
- **Tóm tắt tin chưa đọc** có nguồn và phạm vi snapshot; thao tác tóm tắt giữ nguyên mốc đọc, lỗi có thể thử lại.
- Giao diện responsive, thông tin tài khoản, hiện/ẩn mật khẩu và điều hướng bằng bàn phím.

Frontend đã có luồng chat text, mốc đọc và tóm tắt. Cần chạy với Chat Service thật để kiểm chứng lưu trữ và trao đổi giữa hai tài khoản. Xem [bảng đối chiếu hợp đồng frontend](../../docs/frontend-contract-coverage.md) để biết các thao tác đã có và còn thiếu.

## Demo chat và chế độ WebSocket

Ở `VITE_API_MODE=mock`, Prism tiếp tục phục vụ REST. Vì Prism không hỗ trợ WebSocket, phần gửi tin dùng bộ mô phỏng giao thức trong bộ nhớ tab, có thông báo rõ trên giao diện. Bộ mô phỏng chỉ xác nhận tin của chính người dùng, không tạo câu trả lời giả từ bạn bè. Tin gửi được giữ khi chuyển qua lại giữa Bạn bè và Tin nhắn trong cùng phiên; tải lại trang hoặc đăng xuất sẽ xóa các tin demo. Các tab không đồng bộ tin với nhau và bộ mô phỏng không kiểm chứng quyền kết bạn trên backend.

Trong hội thoại `lam`, REST mẫu cho Long có mốc đọc 10, snapshot 12 và một tin văn bản chưa đọc của Lâm ở seq 11. Tóm tắt dùng đúng nguồn này và không đánh dấu đã đọc. Nút đánh dấu gửi `{ "through_seq": 12 }`. Snapshot REST của Prism vẫn cố định dù bộ mô phỏng trong tab có thêm tin riêng; giao diện không đẩy mốc đọc vượt snapshot đó. Cần khởi động lại Prism sau khi cập nhật các example trong hợp đồng.

Ở `VITE_API_MODE=live`, frontend dùng WebSocket trình duyệt với đường dẫn mặc định `/ws/v1/chat` trên origin API (HTTP → WS, HTTPS → WSS). `access_token` được gửi qua frame `session.authenticate`; URL không chứa token. Sau `session.ready`, client subscribe, lấy phần lịch sử thiếu tới `latest_seq`, gộp theo `message.id` và hiển thị theo `seq`. Mất kết nối có retry giới hạn; tin chưa được xác nhận giữ nguyên `client_message_id` khi gửi lại. ACK timeout hoặc lỗi cho phép retry hiển thị nút gửi lại; lỗi không cho retry hiển thị nguyên nhân.

## Demo các luồng bạn bè

Đăng nhập và chọn **Bạn bè** trên thanh điều hướng. Dữ liệu mẫu dành cho người dùng `long`:

- Bạn hiện có: `nghia`.
- Tìm người dùng `lam` để gửi lời mời mới.
- Lời mời đã nhận: `tuan`; có thể chấp nhận hoặc từ chối.
- Lời mời đã gửi: `minh`; có thể hủy lời mời.
- Trong danh sách bạn bè, chọn trò chuyện để mở đúng hội thoại của người đó, hoặc bỏ kết bạn sau bước xác nhận.

Prism trả example cố định, không lưu thay đổi giữa các lần tải lại. Giao diện cập nhật theo response của thao tác, nhưng tải lại sẽ nhận dữ liệu mẫu ban đầu. Lịch sử Long–Lâm có thể vẫn đọc được khi chưa là bạn theo hợp đồng; hội thoại mẫu của các người dùng khác trả lịch sử rỗng. Các tên demo được chọn bằng example khi chạy `VITE_API_MODE=mock`; backend thật nhận request bình thường khi dùng `live`.

Hợp đồng hiện không có tham số tìm kiếm toàn bộ người dùng hoặc tìm kiếm bạn bè phía server. Ô **Tìm bạn** tìm username chính xác; ô lọc danh sách bạn bè chỉ tìm trong những trang đã tải. Dùng nút tải thêm để đưa các trang tiếp theo vào kết quả lọc.

## Chuyển sang backend thật — tuần 14

Sửa `webchat/web/.env`, rồi khởi động lại Vite:

```dotenv
VITE_API_BASE_URL=http://localhost:8080
VITE_API_MODE=live
# Tùy chọn nếu WebSocket dùng origin riêng:
# VITE_WS_URL=ws://localhost:8080/ws/v1/chat
```

`VITE_API_BASE_URL` là địa chỉ gốc **không kèm `/api/v1`**. Để trống giá trị nếu phục vụ frontend/API cùng origin. Backend hoặc gateway cần cho phép CORS từ origin frontend và các header `Authorization`, `Content-Type` khi chạy khác origin.

`VITE_WS_URL`, nếu đặt, phải là URL `ws://` hoặc `wss://` không có thông tin đăng nhập, query hay fragment. Gateway cần hỗ trợ WebSocket Upgrade. Việc đổi sang `live` cần backend Identity/Social/Chat hoạt động đúng hợp đồng.

Trong chế độ `mock`, các request chọn example tương ứng bằng header `Prefer` (hồ sơ, lời mời vào/ra, quyết định và hội thoại riêng). Lịch sử Long–Lâm dùng `identityDemo`; các hội thoại demo khác dùng `emptyHistory`. Chế độ `live` không gửi header này. Các example được bổ sung trong hợp đồng để có ID nhất quán; không thay đổi schema hay example lịch sử mặc định của demo tuần 12.

`VITE_*` là cấu hình công khai được đóng gói khi build; không đặt secret hoặc token tại đây. Backend phải tiếp tục trả đúng hợp đồng `webchat/contracts/openapi.yaml`. Các response mẫu của Prism không kiểm chứng logic nghiệp vụ hoặc quyền truy cập.

## Kiểm tra

```powershell
npm.cmd --prefix webchat/web run build       # TypeScript + production bundle trong webchat/web/dist/
npm.cmd --prefix webchat/web test            # API, session và vòng đời AuthProvider
npm.cmd --prefix webchat/web run test:e2e    # Chrome desktop/mobile, Prism + Vite thật
```

E2E sử dụng Google Chrome đã cài trên máy, tự bật Prism ở cổng **4011**, Vite mock ở **5174** và Vite live ở **5175**, tách khỏi phiên phát triển 4010/5173. Các cổng thử nghiệm cần còn trống; có thể đổi bằng `WEBCHAT_E2E_API_PORT`, `WEBCHAT_E2E_WEB_PORT`, `WEBCHAT_E2E_LIVE_WEB_PORT`. Những nhánh lỗi/phân trang dùng Playwright route override. Các luồng REST thành công gọi Prism thật; dự án `live-chat-chrome` dùng WebSocket trình duyệt và harness Playwright để kiểm tra frame, push/ACK trùng và reconnect. Harness không thay thế kiểm thử tích hợp Chat Service thật. Report HTML nằm trong `playwright-report/`; trace và ảnh trong `test-results/` (đã ignore).

## Cấu trúc

```text
src/
  auth/          # AuthProvider, lưu/khôi phục phiên và unit tests
  chat/          # Giao thức WebSocket, demo transport, state/hook và unit tests
  lib/           # API client, kiểu dữ liệu, xử lý lỗi và unit tests
  components/    # Đăng nhập/đăng ký, khung chat, icon và thương hiệu
  App.tsx        # Chọn màn hình theo trạng thái xác thực
  main.tsx
  styles.css
e2e/             # Luồng tích hợp Prism trên Chrome desktop/mobile
```

## Thiết kế

Tham chiếu do nhóm cung cấp: [Telegram UI Screens — Figma Community](https://www.figma.com/design/5XAVMVtJMQMFsg1z6pA6P1/Telegram-UI-Screens--Community-?node-id=0-7995).
File Figma chưa truy cập được trong phiên triển khai; hiện giao diện được dựng theo phong cách Telegram (tông xanh, danh sách hội thoại, avatar và bong bóng tin nhắn), chưa đối chiếu chính xác từng frame hoặc dùng asset xuất từ template. Có thể đối chiếu tiếp khi kết nối Figma hoặc có bản export thiết kế. Font Be Vietnam Pro tải từ Google Fonts, có font hệ thống dự phòng.
