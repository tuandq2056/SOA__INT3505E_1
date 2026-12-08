# WebChat – Hệ thống nhắn tin trên trình duyệt

WebChat cho phép chat riêng, chat nhóm, gửi tệp và bản ghi âm, tìm kiếm lịch sử, đọc tin mới thành
tiếng và tóm tắt tin chưa đọc. Hệ thống gồm ba dịch vụ **Identity**, **Social** và **Chat** (FastAPI),
một web frontend (React/TypeScript), và Nginx làm cổng vào. Frontend tích hợp qua REST và WebSocket.

## Trạng thái hiện tại

| Hạng mục | Trạng thái |
|---|---|
| Contract REST `webchat/contracts/openapi.yaml` (OpenAPI 3.1.1, **31 operations**, có `v1 -> v2`) | Đã hoàn thiện, lint bằng Spectral & `check_shared.py` |
| Contract WebSocket `webchat/contracts/asyncapi.yaml` (AsyncAPI 3.0.0, 10 sự kiện) | Đã hoàn thiện, bundle sạch |
| Tài liệu thiết kế, báo cáo chất lượng & vòng đời API | Trong `docs/` (xem [Identity & Infra Quality Report](docs/report/Identity_Infra_Quality_Report.md)) |
| Infra & Gateway (`webchat/docker-compose.yml`, `webchat/gateway`) | Đã triển khai: Nginx `:8080`, PostgreSQL riêng 3 DB, Redis 7, MinIO |
| Identity Service (`webchat/services/identity`) | Đã hoàn thiện: Auth JWT + Refresh Rotation, Google OAuth PKCE, Outbox, `/v2/users/me`, `/healthz/ready`, `/metrics` (42/42 tests, 88% coverage) |
| Social Service (`webchat/services/social`) | Đã triển khai: kết bạn, direct/group chat, internal permissions API |
| Chat Service (`webchat/services/chat`) | Lịch sử và tìm kiếm tin nhắn, attachments MinIO, mốc đọc, WebSocket `/ws/v1/chat` và tóm tắt tin chưa đọc bằng Ollama |
| Web Frontend (`webchat/web`) | React/TypeScript/Vite + Dockerfile: 103/103 unit tests (Vitest) + Playwright E2E |

## Cấu trúc thư mục

```text
.
├── Makefile                        # Lệnh chuẩn để khởi chạy, seed, kiểm thử & benchmark
├── README.md
├── docs/
│   ├── report/                     # Báo cáo tiến độ & Identity/Infra Quality Report
│   ├── diagrams/                   # Sơ đồ kiến trúc, ERD, Hexagonal
│   ├── demo/                       # Kịch bản demo, Swagger UI cho Prism, ảnh chụp
│   └── slides/                     # Slide thuyết trình
└── webchat/
    ├── contracts/                  # openapi.yaml (31 ops), asyncapi.yaml, check_shared.py
    ├── gateway/                    # Nginx API Gateway (rate limit, security headers, keepalive)
    ├── services/
    │   ├── identity/               # Identity Service (Hexagonal, FastAPI, Alembic, pytest + Schemathesis)
    │   ├── chat/                   # Chat Service (REST + WebSocket + MinIO)
    │   └── social/                 # Social Service (Friends, Conversations, Internal Permissions)
    ├── apitest/                    # Newman, Schemathesis, k6, OWASP probe, Chaos & Perf scripts
    ├── web/                        # Web Frontend (React + TypeScript + Vite)
    └── docker-compose.yml
```

## Cài đặt, Khởi chạy & Kiểm thử (Live Docker Stack)

```bash
# 1. Khởi chạy toàn bộ hạ tầng (3 PostgreSQL DB, MinIO, Redis, Identity, Social, Chat, Gateway :8080, Web :5173)
make up-all

# 2. Kiểm tra trạng thái container & nạp dữ liệu mẫu (long, lam, nghia, tuan + test1..test10)
make ps
make seed

# 3. Kiểm tra kiến trúc, contract chung & build frontend
make test

# 4. Chạy bộ kiểm thử toàn diện cho Gateway + Identity + Redis Outbox
#    (Unit/Race/OWASP + Schemathesis fuzz + Live OWASP probe + Grafana k6 + Redis Chaos + AB Perf)
make test-identity-hardcore

# 5. Chạy E2E tích hợp toàn hệ thống (Newman + WebSocket + Playwright live)
make test-e2e
```

Mở giao diện web tại `http://127.0.0.1:5173` (đăng nhập nhanh `long` / `example123`) hoặc gọi trực tiếp API qua Gateway `http://127.0.0.1:8080`. Nếu cổng `8080` bị trùng, truyền thêm `GATEWAY_PORT=18080`.

### Triển khai chức năng tóm tắt bằng Ollama

Trên máy chủ có Docker Compose, chạy `docker compose -f webchat/docker-compose.yml up -d --build` từ thư mục gốc.
Service `ollama` tự tải model `qwen3:4b-instruct` trong lần đầu và lưu vào volume `ollama_models` để dùng lại sau khi khởi động.
Máy chủ cần kết nối mạng để tải image và model (riêng trọng số khoảng 2,5 GB). Chat gọi Ollama qua mạng nội bộ tại
`http://ollama:11434`. Chạy `docker compose -f webchat/docker-compose.yml ps ollama` để kiểm tra trạng thái `healthy`.
Để đổi model, đặt `OLLAMA_MODEL` trong `webchat/.env` rồi chạy lại lệnh Compose. Cấu hình mặc định dùng bốn luồng CPU.
Biến `OLLAMA_NUM_THREADS` cho phép điều chỉnh theo máy chủ. Tóm tắt nhiều tin nhắn trên CPU có thể mất vài phút. [Model trên Ollama](https://ollama.com/library/qwen3:4b-instruct)

Khi tóm tắt lần đầu một tin thoại, Chat tải Whisper `base` đa ngôn ngữ từ Hugging Face nếu máy chủ chưa có model. Chat chép lời trên CPU, lưu bản chép trong PostgreSQL và gửi nội dung đó cùng tin văn bản cho Ollama. Volume `whisper_models` giữ model qua các lần khởi động. Bản ghi im lặng được bỏ qua.

Khi bạn chọn hội thoại, Chat lưu mốc đọc cũ và số thứ tự tin mới nhất rồi đánh dấu đã đọc. Nút **Tóm tắt tin chưa đọc** lấy tối đa 100 tin văn bản hoặc tin thoại mới nhất của người khác mà bạn chưa đọc khi mở hội thoại.

**Tóm tắt theo thời gian** cho phép chọn ngày giờ trên thiết bị và tổng số tin văn bản và tin thoại từ 1 đến 100. Phạm vi bao gồm cả phút kết thúc và tin của mọi người, kể cả tin đã đọc. Ví dụ, nếu có 150 tin và bạn chọn 20, Chat lấy 20 tin mới nhất trong khoảng, sắp theo thời gian từ cũ đến mới và cho biết có 130 tin cũ hơn.

### Chế độ frontend dev HMR / mock (tuỳ chọn)

Từ thư mục gốc repo, cài dependencies và tạo cấu hình frontend:

```powershell
npm.cmd --prefix webchat/web ci
Copy-Item webchat/web/.env.example webchat/web/.env
```

Mở hai terminal tại gốc repo: `npm.cmd --prefix webchat/web run mock` để bật Prism tại
`http://localhost:4010` và `npm.cmd --prefix webchat/web run dev` để bật frontend tại
`http://127.0.0.1:5173`. Trên Linux/macOS dùng `npm` thay cho `npm.cmd`.
Xem [hướng dẫn frontend](webchat/web/README.md) để chạy kiểm thử chi tiết.

## Xem Contract API

**Swagger UI (REST)**: chạy trong thư mục `webchat/contracts`.

```bash
docker run --rm -p 8081:8080 \
  -e SWAGGER_JSON=/spec/openapi.yaml \
  -v "$PWD:/spec" swaggerapi/swagger-ui
```

Mở http://localhost:8081. Trên PowerShell, thay `\` bằng dấu `` ` `` và `$PWD` bằng `${PWD}`.
Cách khác: mở https://editor.swagger.io/ rồi dán nội dung `openapi.yaml`.

**AsyncAPI (WebSocket)**: mở https://studio.asyncapi.com/ rồi dán nội dung `asyncapi.yaml`. File này
tham chiếu schema `Message` và `ErrorCode` trong `openapi.yaml`, nên khi xem bằng CLI cần để hai file
cùng thư mục.

**Kiểm tra Contract**

```bash
npx @stoplight/spectral-cli lint webchat/contracts/openapi.yaml   # cần file .spectral.yaml: extends: ["spectral:oas"]
npx @asyncapi/cli validate webchat/contracts/asyncapi.yaml
```

**Mock server (Prism) và demo**: chạy trong thư mục gốc repo.

```bash
npx @stoplight/prism-cli mock webchat/contracts/openapi.yaml -p 4010
npx http-server -p 8081 -c-1          # rồi mở http://localhost:8081/docs/demo/swagger.html
npx @asyncapi/cli bundle webchat/contracts/asyncapi.yaml -o webchat/contracts/asyncapi.bundled.yaml
```

Trong Swagger UI chọn server `http://localhost:4010` để dùng "Try it out". Prism trả example thành công
mặc định; muốn xem response lỗi thì gửi header `Prefer: code=401` (trang demo có sẵn ô nhập). Bản
`asyncapi.bundled.yaml` không còn tham chiếu ngoài nên dán thẳng được vào AsyncAPI Studio. Kịch bản
demo (gồm cả bước tóm tắt tin chưa đọc) và ảnh chụp nằm trong `docs/demo/`.

## Quy ước API

- Public API: `/api/v1`; Internal API (chỉ giữa các dịch vụ): `/internal/v1`; WebSocket: `/ws/v1/chat`.
- JSON UTF-8, `snake_case`, ID là UUID, thời gian theo RFC 3339 UTC (hậu tố `Z`).
- Mọi lỗi HTTP trả `ErrorResponse { request_id, error: { code, message, fields?, related_id? } }`;
  client xử lý theo `error.code`.
- Xác thực: JWT người dùng (`aud=webchat`, 3600 giây); JWT dịch vụ cho `/internal/v1`.
- Phân trang: cursor (`limit`, `cursor`, `next_cursor`) cho Social; theo `seq`
  (`before_seq`, `after_seq`, `through_seq`, `has_more`) cho tin nhắn.

## Phân công

| Thành viên | MSSV | Phụ trách chính |
|---|---|---|
| Đinh Quang Tuân | 24021654 | Repo, Contract OpenAPI/AsyncAPI, CI/CD, Docker Compose, Nginx, Identity, kiểm thử |
| Phạm Minh Nghĩa | 24021584 | Social Service: kết bạn, hội thoại, nhóm, API kiểm tra quyền nội bộ |
| Lê Thành Long | 24021552 | Chat Service: REST (lịch sử, tìm kiếm, tệp, mốc đọc, tóm tắt) và WebSocket |
| Lại Tùng Lâm | 24021544 | Web frontend (React/TypeScript), TTS, E2E bằng Playwright |

Backlog được quản lý bằng GitHub Issues, mỗi issue gắn label theo dịch vụ
(`identity`, `social`, `chat`, `web`, `infra`, `contract`) và milestone theo tuần (`W13`, `W14`, `W15`).

## Kế hoạch

| Tuần | Mục tiêu |
|---|---|
| 13 | Docker Compose, Nginx, CI; Identity hoàn chỉnh; khung Social và Chat; frontend đăng nhập và kết bạn trên mock |
| 14 | Social hoàn chỉnh; Chat REST (lịch sử, mốc đọc, tóm tắt tin chưa đọc) và WebSocket gửi/nhận text; frontend nối backend thật – **demo được MVP lõi** |
| 15 | Mở rộng: chat nhóm, tìm kiếm, tệp/audio, TTS; E2E hai trình duyệt; đo tải |

## Quy trình làm việc

- Nhánh `main` được bảo vệ; mỗi việc làm trên nhánh `feat/<dịch-vụ>-<mô-tả>` và gộp qua Pull Request
  có ít nhất một người review.
- Commit theo Conventional Commits, ví dụ `feat(social): accept friend request`.
- Mọi thay đổi Contract API sửa `webchat/contracts/*.yaml` trước, rồi mới sửa code.
