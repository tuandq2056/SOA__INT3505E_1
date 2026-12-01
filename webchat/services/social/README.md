# Social Service

Lời mời kết bạn, bạn bè, hội thoại (chat riêng và nhóm), và API nội bộ để Chat hỏi quyền gửi tin.
Hợp đồng: phần `Social` và `Internal` trong [`openapi.yaml`](../../contracts/openapi.yaml).

## Trạng thái

| Phần | Trạng thái |
|---|---|
| Khung FastAPI, PostgreSQL, Nginx, Docker Compose, CI | Xong |
| Kiểm tra token, lỗi dạng `ErrorResponse` (401, 403, 422, 503) | Xong |
| Gọi Identity để kiểm tra người dùng; Identity giả để test | Xong |
| #10 SOC1 lời mời kết bạn | Chưa làm |
| #11 SOC2 bạn bè | Chưa làm |
| #12 SOC3 chat riêng | Chưa làm |
| #13 SOC4 nhóm | Chưa làm |
| #14 SOC5 danh sách hội thoại | Chưa làm |
| #15 SOC6 API nội bộ kiểm tra quyền | Chưa làm |

Endpoint chưa làm trả `501 NOT_IMPLEMENTED`.

## Cấu trúc

```text
app/
  main.py        khởi động app, đổi mọi lỗi thành ErrorResponse, /health/ready
  routes.py      các endpoint /api/v1 và /internal/v1
  security.py    kiểm tra token, gọi Identity
  postgres.py    các câu SQL; chạy `python -m app.postgres` để tạo bảng
  schema.sql     các bảng của Social
  domain.py      SocialError, kiểu dữ liệu của body, cursor phân trang
tests/
  identity.py    Identity giả
  helpers.py     hàm dùng chung cho test
  test_skeleton.py
  test_friend_requests.py
  test_permissions.py
```

## Chạy test

Cần Docker. Đứng ở thư mục này rồi chạy:

```powershell
docker compose -p social-test -f compose.yaml -f compose.test.yaml --env-file tests/test.env run --build --rm tests
docker compose -p social-test -f compose.yaml -f compose.test.yaml --env-file tests/test.env down --volumes
```

Kết quả hiện tại: `8 passed, 10 xfailed`.

Test có dòng `@todo_10`, `@todo_12`, `@todo_15` là test của issue chưa làm, được phép fail.
Làm xong issue nào thì test của issue đó pass và pytest báo `XPASS(strict)`: lúc đó xóa dòng `@todo_...` phía trên.

CI chạy đúng lệnh trên mỗi khi có pull request sửa thư mục này.

## Chạy thử

```powershell
copy .env.example .env
docker compose up --build
```

Gateway mở ở `http://localhost:8081`. Không commit file `.env`.

## Cách đọc tham số endpoint

| Viết trong `routes.py` | Nghĩa |
|---|---|
| `caller: User = Depends(current_user)` | FastAPI đọc token, đưa người đang gọi vào `caller` |
| `body: FriendRequestCreate` | Đọc JSON body, kiểm tra theo class trong `domain.py` |
| `friend_id: UUID` | Lấy từ đường dẫn, ví dụ `/friends/{friend_id}` |
| `limit: int = Query(30, ge=1, le=100)` | Lấy từ `?limit=`, mặc định 30 |

## Biến môi trường

| Biến | Dùng để | Phải trùng với |
|---|---|---|
| `SOCIAL_JWT_ISSUER` | `iss` của mọi token | Identity và Chat |
| `SOCIAL_USER_JWT_KEY` | Kiểm tra token người dùng (`aud=webchat`) | Khóa ký của Identity, `CHAT_USER_JWT_KEY` của Chat |
| `SOCIAL_INTERNAL_JWT_KEY` | Kiểm tra token Chat gọi Social (`aud=social-internal`) | `CHAT_SERVICE_JWT_KEY` của Chat |
| `IDENTITY_INTERNAL_JWT_KEY` | Ký token Social gọi Identity (`aud=identity-internal`) | Khóa kiểm tra của Identity |
| `IDENTITY_BASE_URL` | Địa chỉ Identity | |
| `POSTGRES_PASSWORD` | Mật khẩu database của Social | |
