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
- Giao diện responsive, thông tin tài khoản, hiện/ẩn mật khẩu và điều hướng bằng bàn phím.

Các phần kết bạn, gửi/nhận qua WebSocket, cập nhật mốc đọc và tóm tắt tin chưa đọc chưa được triển khai trong đợt này. Khung chat hiện dùng để đọc lịch sử và kiểm chứng danh tính người gửi.

## Chuyển sang backend thật — tuần 14

Sửa `webchat/web/.env`, rồi khởi động lại Vite:

```dotenv
VITE_API_BASE_URL=http://localhost:8080
VITE_API_MODE=live
```

`VITE_API_BASE_URL` là địa chỉ gốc **không kèm `/api/v1`**. Để trống giá trị nếu phục vụ frontend/API cùng origin. Backend hoặc gateway cần cho phép CORS từ origin frontend và các header `Authorization`, `Content-Type` khi chạy khác origin.

Trong chế độ `mock`, request lấy lịch sử gửi `Prefer: example=identityDemo` để chọn dữ liệu hai chiều. Chế độ `live` không gửi header này. Các ví dụ `/users/me` và `/conversations` trong hợp đồng được bổ sung để có ID nhất quán; không thay đổi schema hay example lịch sử mặc định của demo tuần 12.

`VITE_*` là cấu hình công khai được đóng gói khi build; không đặt secret hoặc token tại đây. Backend phải tiếp tục trả đúng hợp đồng `webchat/contracts/openapi.yaml`. Các response mẫu của Prism không kiểm chứng logic nghiệp vụ hoặc quyền truy cập.

## Kiểm tra

```powershell
npm.cmd --prefix webchat/web run build       # TypeScript + production bundle trong webchat/web/dist/
npm.cmd --prefix webchat/web test            # API, session và vòng đời AuthProvider
npm.cmd --prefix webchat/web run test:e2e    # Chrome desktop/mobile, Prism + Vite thật
```

E2E sử dụng Google Chrome đã cài trên máy, tự bật Prism ở cổng 4010 và Vite ở cổng 5173. Để kết quả tái lập, tắt server đang chạy thủ công trước khi chạy E2E; khi `CI` được đặt, test yêu cầu các cổng còn trống. Những nhánh lỗi dùng Playwright route override; luồng thành công gọi Prism thật. Report HTML nằm trong `playwright-report/`; trace và ảnh lỗi trong `test-results/` (đã ignore).

## Cấu trúc

```text
src/
  auth/          # AuthProvider, lưu/khôi phục phiên và unit tests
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
