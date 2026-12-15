# Chat Service · Gửi tin bền vững qua WebSocket

Chat xác nhận một lần gửi khi PostgreSQL đã commit tin, `seq` và bản ghi outbox trong cùng giao dịch. Nếu người dùng mất kết nối ngay sau commit, họ có thể gửi lại cùng khóa và nội dung để lấy đúng tin đã lưu. Đơn vị triển khai là thư mục [webchat/services/chat](../).

Phạm vi bàn giao gồm 10 sự kiện WebSocket tại `/ws/v1/chat`, upload và download cho tin audio/file, API lịch sử và tìm kiếm tin nhắn phân trang theo `seq`, các API mốc đọc, cùng điểm kiểm tra sẵn sàng `GET /health/ready`. Endpoint `POST /api/v1/conversations/{conversation_id}/unread-summary` dùng Ollama để tóm tắt tin văn bản và tin thoại chưa đọc của người khác. Identity cấp token người dùng và Social sở hữu quyền hội thoại. [Thiết kế tuần 12](../../../../docs/report/WebChat_Report_week12.docx) · [OpenAPI](../../../contracts/openapi.yaml) · [AsyncAPI](../../../contracts/asyncapi.yaml) · [AsyncAPI bundle](../../../contracts/asyncapi.bundled.yaml)

## Kiến trúc và quyền sở hữu dữ liệu

Endpoint `POST /api/v1/conversations/{conversation_id}/summary` nhận `start_at`, `end_before` có múi giờ và `limit` từ 1 đến 100 (mặc định 100). Chat kiểm tra quyền đọc, lọc tin văn bản và tin thoại của mọi thành viên trong khoảng nửa mở, rồi lấy các tin mới nhất theo thời điểm gửi và `seq`. Kết quả gồm nội dung tóm tắt, số tin nguồn và số tin cũ hơn bị bỏ qua. [Cấu hình triển khai Ollama](../../../../README.md#triển-khai-chức-năng-tóm-tắt-bằng-ollama)

```mermaid
flowchart LR
    B[Trình duyệt] <-->|WebSocket và REST| N[Nginx]
    N <--> W[FastAPI · một tiến trình Chat]
    W --> U[Ca sử dụng gửi tin]
    U -->|GET permissions · JWT dịch vụ| S[Social]
    U -->|Một transaction| P[(PostgreSQL · schema chat)]
    P -->|Outbox đã commit| R[Worker phát sự kiện]
    R -->|message.created| W
    W <-->|Bytes qua API S3| M[(MinIO riêng)]
```

| Bảng | Dữ liệu và ràng buộc |
| --- | --- |
| `chat.conversation_counter` | Mỗi phòng một dòng. Giá trị bắt đầu là 0. `last_seq` và tin mới cùng commit hoặc cùng rollback. |
| `chat.messages` | UUID, phòng, người gửi, snapshot username, thời điểm UTC, `seq`, khóa client và nội dung đã lưu. Hai unique constraint bảo vệ thứ tự trong phòng và khóa idempotency của từng người. `attachment_id UNIQUE` bảo đảm một tệp chỉ gắn với một tin. |
| `chat.attachments` | Người tải, phòng, loại, tên, MIME, kích thước, thời lượng audio, hạn dùng và khóa object. MinIO lưu bytes. Tin đã gắn giữ snapshot metadata để replay chính xác. |
| `chat.outbox` | Mỗi message có một dòng tham chiếu. Worker lấy các dòng chưa đánh dấu theo thứ tự chèn. Chỉ mục riêng phục vụ truy vấn các dòng đang chờ. |
| `chat.read_markers` | Mốc đọc riêng cho từng cặp `(conversation_id, user_id)`, mặc định logic là 0 khi chưa có dòng. |

Các UUID người dùng và hội thoại đi qua API. Chat không truy vấn bảng của Identity hay Social. Cổng `PermissionReader` và `MessageStore` cho phép kiểm tra ca sử dụng độc lập với HTTP và cơ sở dữ liệu.

## Luồng gửi và khôi phục

```mermaid
sequenceDiagram
    participant A as Socket gửi
    participant C as Chat
    participant S as Social
    participant D as PostgreSQL
    participant R as Worker outbox
    participant B as Socket trong phòng
    A->>C: session.authenticate(JWT), conversation.subscribe
    C->>S: GET permissions, kiểm tra can_read
    C-->>A: conversation.subscribed(latest_seq)
    A->>C: message.send(request_id, client_message_id, content)
    C->>C: Kiểm tra socket đã vào phòng
    C->>S: GET permissions, kiểm tra can_send
    C->>D: BEGIN, khóa bộ đếm phòng, tra khóa client
    alt Khóa mới
        C->>D: Kiểm tra tệp nếu có, UPDATE counter RETURNING seq
        C->>D: INSERT messages, INSERT outbox, COMMIT
        C-->>A: message.ack(replayed=false)
        R->>D: Đọc outbox đã commit
        R-->>A: message.created
        R-->>B: message.created
        R->>D: Ghi published_at
    else Cùng khóa, cùng nội dung
        D-->>C: Tin đã lưu
        C-->>A: message.ack(replayed=true)
    else Cùng khóa, khác nội dung
        C-->>A: error(CLIENT_MESSAGE_ID_CONFLICT)
    end
```

1. Client gửi JWT trong frame đầu trong vòng 5 giây. Chat kiểm tra chữ ký, issuer, `aud=webchat`, `exp`, `sub` và username. Phiên đóng khi token hết hạn. Mỗi lần subscribe, Chat hỏi `can_read`, đăng ký socket trước khi lấy `latest_seq` và giữ thứ tự phản hồi subscribe với sự kiện đến trong lúc lấy snapshot.
2. Khi gửi, Chat lấy `sender_id` từ phiên và hỏi Social qua `GET /internal/v1/conversations/{conversation_id}/members/{user_id}/permissions`. Token nội bộ có `sub=chat`, `aud=social-internal`. Dù đang subscribe, người vừa bị hủy kết bạn vẫn bị chặn gửi. Social timeout sau 1,5 giây, lỗi HTTP nội bộ hoặc phản hồi sai schema đều dừng thao tác trước bước ghi.
3. Dưới isolation `READ COMMITTED`, Chat tạo dòng counter nếu thiếu và khóa dòng bằng `SELECT ... FOR UPDATE`. Sau khi lấy khóa, Chat tra `(conversation_id, sender_id, client_message_id)`. Vì vậy hai retry sát nhau cũng nhìn thấy quyết định đã commit của nhau. Với khóa mới, `UPDATE ... SET last_seq=last_seq+1 RETURNING last_seq` cấp số. Các phòng khác có dòng khóa riêng. [Khóa dòng trong PostgreSQL](https://www.postgresql.org/docs/16/explicit-locking.html#LOCKING-ROWS)
4. ACK riêng và worker phát sự kiện đều phụ thuộc vào commit. Chúng có thể đến socket gửi theo hai thứ tự khác nhau. Client nối ACK theo `request_id`, gộp tin theo `message.id`, sắp xếp theo `seq`. Nếu socket mất trước ACK, lần thử tiếp giữ `client_message_id`, nội dung và dùng `request_id` mới.
5. Worker đọc lại outbox khi khởi động và định kỳ mỗi 0,5 giây, đồng thời được đánh thức sau lần ghi mới. Nếu worker ngắt giữa phát và ghi `published_at`, sự kiện có thể đến lần hai. Dòng outbox đánh dấu đã phát tới các socket hiện có, không đại diện cho biên nhận đọc hay giao tận thiết bị offline. Sau khi kết nối lại, client dùng `latest_seq` trong `conversation.subscribed` làm `through_seq` để tải bù tới mốc đó.

| Tình huống | Kết quả client |
| --- | --- |
| Socket chưa gửi `session.authenticate` sau 5 giây | Chat gửi `error` và đóng với mã `4408`. |
| JWT sai, hết hạn hoặc JWT dịch vụ | `UNAUTHENTICATED`, đóng với mã `4401`. Phiên đã xác thực cũng đóng với mã này khi JWT hết hạn. |
| Gửi khung nhị phân hoặc tin vượt 32 KiB UTF-8 | Đóng với mã `1003` cho khung nhị phân, `1009` khi vượt giới hạn. |
| Socket chưa vào phòng | `error.code=NOT_SUBSCRIBED` |
| Người ngoài hoặc phòng không tồn tại | `CONVERSATION_NOT_FOUND` |
| Social cho đọc và chặn gửi | `FRIENDSHIP_REQUIRED` |
| Social lỗi | REST HTTP 503. Trên socket đã nâng cấp, frame `error` mang `SOCIAL_UNAVAILABLE`, `retryable=true`. |
| DB từ chối commit | `CHAT_UNAVAILABLE`, `retryable=true`. Không có ACK hoặc sự kiện tạo tin cho giao dịch rollback. |
| Dùng lại khóa với nội dung khác | `CLIENT_MESSAGE_ID_CONFLICT`, `retryable=false` |

Với `message.send` loại `text`, nội dung phải dài 1–4000 ký tự và có ít nhất một ký tự khác khoảng trắng. Chat trả `INVALID_FRAME` trước khi lưu nếu tin chỉ có dấu cách, tab hoặc xuống dòng. Tin hợp lệ giữ nguyên khoảng trắng và xuống dòng.

## Luồng dữ liệu tệp và audio

Client gọi `POST /api/v1/conversations/{conversation_id}/attachments` bằng Bearer JWT, multipart gồm `kind` và một `file`. Chat hỏi `can_send`, kiểm tra kích thước, nhận diện file bằng libmagic hoặc phân tích audio bằng ffprobe. Giới hạn là 25 MiB cho file, 10 MiB và 300 giây cho audio. Adapter ghi khóa object vào PostgreSQL trước khi chuyển bytes tới MinIO. Cửa sổ pending 24 giờ bắt đầu sau khi upload thành công. [ffprobe](https://ffmpeg.org/ffprobe.html)

Với `kind=file`, Chat nhận diện MIME từ 8 KiB đầu của tệp. Tên tệp và `Content-Type` do client gửi không quyết định loại tệp. Chat nhận văn bản thuần, PDF và các định dạng ảnh, video, âm thanh liệt kê trong [OpenAPI](../../../contracts/openapi.yaml#L1004). Chat coi tệp chỉ chứa một ký tự ASCII in được là văn bản thuần. Nếu MIME nằm ngoài danh sách, Chat trả HTTP 415 `UNSUPPORTED_MEDIA_TYPE` trước khi ghi PostgreSQL hoặc MinIO.

Client gửi `content={"type":"file","attachment_id":"<uuid>"}` hoặc tương tự với audio. Chat kiểm tra người tải, phòng, tình trạng sử dụng, hạn pending và loại. Tra idempotency đi trước kiểm tra tệp đã dùng, nên replay hợp lệ vẫn lấy được ACK. Tin đã lưu chứa `content.attachment`, gồm cả `duration_ms` với audio.

`GET /api/v1/conversations/{conversation_id}/attachments/{attachment_id}/content` kiểm tra `can_read`. Trước khi gắn, chỉ uploader đọc được tệp còn hạn. Sau khi gắn, người có quyền đọc phòng nhận bytes cùng `Content-Type`, `Content-Disposition` và `Cache-Control: private, no-store`. Khi hết 24 giờ, tệp chờ hết quyền tải và gắn tin ngay. Chat quét mỗi phút để xóa các tệp chờ hết hạn và upload bị gián đoạn khỏi MinIO và PostgreSQL. Nếu MinIO tạm lỗi, Chat giữ bản ghi để thử lại.

## Bản đồ mã nguồn

Các đường dẫn dưới đây tính từ `webchat/services/chat/`.

| Tệp | Chức năng |
| --- | --- |
| `app/domain.py` | Kiểu frame có discriminator, dữ liệu phiên và lỗi nghiệp vụ. |
| `app/application.py` | Hai cổng ra và ca sử dụng `send_message` thực hiện kiểm quyền trước lưu. |
| `app/security.py` | Xác thực JWT người dùng, ký token Chat → Social và đọc quyền qua HTTP. |
| `app/socket.py` | Vòng đời WebSocket, xác thực, subscribe/unsubscribe, định tuyến ACK, đăng ký phòng và fan-out. |
| `app/postgres.py` | Transaction ghi tin, replay, truy vấn counter, dựng Message và worker outbox qua asyncpg. |
| `app/models.py`, `migrations/versions/` | Model SQLAlchemy và các revision Alembic cho schema `chat`. |
| `app/media.py`, `app/upload_form.py` | Upload/download REST, giới hạn byte khi đọc multipart, kiểm tra metadata và thu hồi tệp hết hạn trong MinIO. |
| `app/main.py`, `app/error_handlers.py` | Factory `create_app()` ghép adapter, quản lý vòng đời worker và đăng ký handler toàn cục cho lỗi HTTP. |
| `Dockerfile`, `requirements.txt` | Image chạy Chat và các target riêng cho test. Image chạy thật dùng user `chat`. |
| `compose.yaml`, `.env.example`, `deploy/` | PostgreSQL, MinIO, migration, Chat và gateway Nginx. Dockerfile MinIO cài gói server từ Alpine. |
| `compose.test.yaml`, `tests/test.env`, `tests/social.py`, `tests/helpers.py` | Stack kiểm thử biệt lập, JWT mẫu, fixture HTTP kiểm tra chữ ký token dịch vụ, client WebSocket và dữ liệu test. |
| `tests/{unit,integration,contract,e2e}/`, `tests/requirements.txt` | Bốn tầng kiểm thử và thư viện chỉ dùng cho test. |
| `../../../.github/workflows/chat.yml` | Chạy suite khi PR thay đổi Chat hoặc hợp đồng. |

## Kiểm thử

Ngày 01/12/2026, bộ kiểm thử trả `47 passed, 1 warning in 15.98s` trên Docker Desktop, gồm 14 unit, 3 integration, 15 contract và 15 E2E. Client qua Nginx kiểm tra mã đóng WebSocket, giới hạn UTF-8 và phản hồi khi Social từ chối quyền đọc. Hai phiên Chromium nhận hai ACK riêng với `seq` 1 và 2. Ca ép PostgreSQL từ chối commit nhận lỗi trên socket gửi, không phát `message.created` và retry lấy lại `seq=1`. Bộ test dùng JWT cấp cho dữ liệu mẫu và một HTTP fixture cho Social.

Từ gốc repo trên PowerShell, dùng Docker Desktop với Linux containers và Docker Compose v2. Project QA có database, volume MinIO và cổng gateway riêng. Bộ kiểm thử có tạo trigger lỗi có chủ đích trong database QA.

```powershell
cd webchat/services/chat
$qa = @('--env-file', 'tests/test.env', '-p', 'webchat-send-qa', '-f', 'compose.yaml', '-f', 'compose.test.yaml')
docker compose @qa run --build --rm tests
```

| Tầng | Điều được kiểm chứng |
| --- | --- |
| Unit | pytest + AsyncMock kiểm tra thứ tự subscribe → quyền → lưu. Kiểm chữ ký/claims JWT, timeout và phản hồi Social hỏng. |
| Integration | pytest-asyncio chạy nhiều kết nối asyncpg trên PostgreSQL 16 thật. Hai người gửi và nhiều retry đồng thời lấy đúng hai `seq`, hai message, hai dòng outbox. Hai nội dung cạnh tranh cùng khóa chỉ có một lần ghi. |
| Contract | Kiểm đủ 10 frame qua socket với cả hai bản AsyncAPI và schema OpenAPI dùng chung. Pact kiểm consumer Chat với các kết quả quyền khác nhau. Schemathesis sinh trường hợp cho endpoint download. Việc xác minh provider Social thật thuộc bộ test của Social. |
| E2E | Qua Nginx, hai phiên Chromium độc lập gửi đồng thời, các socket quan sát ACK/fan-out. Thử lại sau reconnect, từ chối commit bằng deferred constraint trigger, phát lại outbox còn chờ, kiểm quyền trước/sau khi gắn tệp và tải đúng bytes từ MinIO thật. |

Chạy riêng từng tầng sau lệnh build đầu tiên. Lệnh unit không cần khởi động dịch vụ phụ thuộc.

```powershell
docker compose @qa run --no-deps --rm tests python -m pytest -q tests/unit
docker compose @qa run --rm tests python -m pytest -q tests/integration
docker compose @qa run --rm tests python -m pytest -q tests/contract
docker compose @qa run --rm tests python -m pytest -q tests/e2e
docker compose @qa down
```

## Chạy với Identity và Social thật

1. Trong `webchat/services/chat`, sao chép `.env.example` thành `.env`. Điền `CHAT_JWT_ISSUER` và `CHAT_USER_JWT_KEY` khớp Identity. Điền `CHAT_SERVICE_JWT_KEY` theo khóa Social dùng để xác minh Chat. Adapter chọn HS256 theo ví dụ token trong OpenAPI. Dùng hai khóa riêng. Đặt `SOCIAL_BASE_URL` tới địa chỉ Chat container truy cập được, ví dụ `http://host.docker.internal:8001` khi Social chạy trên host Docker Desktop.
2. Điền `POSTGRES_PASSWORD` bằng chuỗi ngẫu nhiên URL-safe và đặt thông tin MinIO trong `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`. Compose dùng hai named volume để giữ dữ liệu qua lần khởi động lại.
3. Khởi động stack và kiểm tra gateway.

```powershell
docker compose --env-file .env up -d --build --wait
Invoke-RestMethod http://localhost:8080/health/ready
docker compose logs --tail=50 chat migrate
```

4. Lấy access token qua đăng nhập ở Identity và UUID hội thoại từ Social. Ví dụ dưới đây chạy trong console trình duyệt tại trang `http://localhost:8080/health/ready`. Nhập JWT trước khi mở socket để kịp hạn xác thực. Gọi `send()` sau `conversation.subscribed`, rồi gọi lại `send()` để quan sát replay.

```javascript
const token = prompt("Access token từ Identity");
const conversation_id = prompt("UUID hội thoại từ Social");
const client_message_id = crypto.randomUUID();
const ws = new WebSocket("ws://localhost:8080/ws/v1/chat");
const emit = (type, data) =>
  ws.send(JSON.stringify({type, request_id: crypto.randomUUID(), ...data}));
ws.onopen = () => emit("session.authenticate", {access_token: token});
ws.onmessage = ({data}) => {
  const event = JSON.parse(data);
  console.log(event);
  if (event.type === "session.ready") emit("conversation.subscribe", {conversation_id});
};
const send = () => emit("message.send", {
  conversation_id, client_message_id, content: {type: "text", text: "Chào Lâm!"}
});
```

## Triển khai

### Migration có phiên bản

Compose chạy `alembic upgrade head` trước khi khởi động Chat. Revision đầu tiên `0001_chat_baseline` tạo bảng trên database mới hoặc tiếp nhận các bảng do `app/schema.sql` ở bản cũ tạo, giữ dữ liệu tại chỗ. Bảng `chat.alembic_version` lưu revision hiện tại. Chuỗi thay đổi nằm trong `migrations/versions/`.

Từ thư mục `webchat/services/chat`, cài `requirements.txt` và đặt `DATABASE_URL` trỏ tới database phát triển để dùng các lệnh sau.

```bash
python -m alembic history       # Liệt kê các revision trong mã nguồn
python -m alembic current       # Xem revision đã áp dụng cho database
python -m alembic upgrade head  # Áp dụng các revision còn thiếu
```

Khi thay đổi cấu trúc bảng, sửa model trong `app/models.py`, chạy `python -m alembic revision --autogenerate -m "mo ta thay doi"`, kiểm tra cả `upgrade()` và `downgrade()` rồi commit file mới. Dùng `python -m alembic check` sau khi nâng cấp để kiểm tra khác biệt Alembic phát hiện giữa database và model. Lệnh `downgrade base` sẽ xóa các bảng và dữ liệu Chat, kể cả dữ liệu từ bản cũ.

### Chạy dịch vụ

Compose trên phục vụ demo một máy và chỉ bind gateway vào loopback. Khi tích hợp vào hạ tầng chung, build target `runtime`, dùng tài khoản DB có quyền trên schema `chat`, chạy migration một lần rồi chạy một replica, một worker. Cấp bucket riêng cùng credential đọc/ghi cho Chat. Bucket có thể được tạo trước, hoặc adapter sẽ tạo trong lần ghi đầu nếu credential được cấp quyền.

Ví dụ sau chạy từ `webchat/services/chat` trên máy Docker đã có network nội bộ `webchat`, PostgreSQL, MinIO, Social và gateway chung. Tạo file môi trường triển khai riêng ở ngoài repo, gồm `DATABASE_URL`, ba biến `CHAT_*JWT*`, `SOCIAL_BASE_URL`, `MINIO_ENDPOINT` (host:port), `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET` và `MINIO_TLS=true` khi endpoint S3 dùng HTTPS. Dùng credential có quyền DDL cho bước migration và credential DML cho tiến trình Chat nếu hạ tầng phân quyền riêng.

```bash
docker build --target runtime -t webchat/chat:send-v1 .
docker run --rm --network webchat --env-file /etc/webchat/chat-migrate.env webchat/chat:send-v1 alembic upgrade head
docker run -d --name chat --restart unless-stopped --network webchat --env-file /etc/webchat/chat.env webchat/chat:send-v1
```

Gateway chung kết thúc TLS, chuyển `/ws/v1/chat` với HTTP/1.1 và header Upgrade, cùng các route attachments, messages và read-state đến `chat:8000`. Mẫu route nằm ở `deploy/nginx.conf`. Dùng WSS/HTTPS cho trình duyệt, kiểm tra `/health/ready` rồi gửi thử bằng hai tài khoản thực. Readiness xác nhận kết nối DB và sự hiện diện của outbox. Kiểm tra Social qua subscribe/send và MinIO qua upload/download. Nhiều replica sẽ cần cơ chế fan-out liên tiến trình vì danh sách socket của bản này nằm trong RAM một tiến trình.

## Phân trang lịch sử theo seq

`GET /api/v1/conversations/{conversation_id}/messages` yêu cầu Bearer JWT và quyền `can_read`. Phản hồi gồm `items` và `has_more`. `limit` mặc định 30, nhận từ 1 đến 100. Dùng `seq` của phần tử cuối trong `items` làm cursor cho trang kế tiếp.

| Mục đích | Query ví dụ | Thứ tự và giới hạn |
| --- | --- | --- |
| Mở phòng | `?limit=30` | 30 tin mới nhất, `seq` giảm dần. |
| Lướt lên | `?before_seq=42&limit=30` | Các tin có `seq < 42`, giảm dần. |
| Bù tin sau khi kết nối lại | `?after_seq=40&through_seq=45&limit=2` | Trả 41, 42 nếu có. Tiếp tục với `after_seq=42`, giữ nguyên `through_seq=45` đến khi `has_more=false`. |

`has_more` cho biết còn tin trong chiều và khoảng đang hỏi. `after_seq=45&through_seq=45` trả trang rỗng. Kết hợp hai chiều, dùng `through_seq` một mình hoặc đặt `through_seq < after_seq` trả HTTP 422 với `error.code = "INVALID_RANGE"`. [Triển khai](../app/history.py) · [Kiểm thử qua gateway](../tests/e2e/test_history.py)

## Tìm nội dung tin nhắn

`GET /api/v1/conversations/{conversation_id}/messages/search?q=báo%20cáo` yêu cầu `can_read`. Chat tìm chuỗi con trong tin văn bản của hội thoại, giữ dấu tiếng Việt và bỏ qua khác biệt hoa thường. Chữ có dấu ở dạng dựng sẵn và dạng tổ hợp cho cùng kết quả sau khi chuẩn hóa NFC. Kết quả trả nội dung gốc.

`q` bắt buộc có từ 1 đến 200 điểm mã Unicode sau khi bỏ khoảng trắng hai đầu. Trang đầu trả tối đa 30 tin khớp mới nhất theo mặc định. Để lấy trang sau, giữ nguyên `q` và đặt `before_seq` bằng `seq` của tin cuối trang trước. `limit` nhận từ 1 đến 100. Khi hết kết quả, API trả `200` với `{"items": [], "has_more": false}`. [Kiểm thử tìm kiếm](../tests/e2e/test_search.py)

## Mốc đọc khi dùng nhiều trình duyệt

Khi người dùng chọn hội thoại, web gọi `POST /api/v1/conversations/{conversation_id}/read-state/open` với body `{"visit_id":"<uuid>"}`. Chat lưu mốc đọc cũ và số thứ tự tin mới nhất rồi cập nhật mốc đọc trong cùng giao dịch. Gửi lại cùng UUID sẽ giữ phạm vi ban đầu. Nút tóm tắt gửi cùng body đến `POST /api/v1/conversations/{conversation_id}/unread-summary` để mỗi tab dùng đúng lần mở của mình.

`GET` và `PUT /api/v1/conversations/{conversation_id}/read-state` đều xác thực Bearer JWT và kiểm tra quyền `can_read` với Social. Chat lấy người đọc từ JWT. Mỗi thành viên có mốc riêng trong phòng, dùng chung cho các thiết bị của họ. Người có quyền đọc vẫn đánh dấu được tin đã đọc khi `can_send=false`.

| Trường | Ý nghĩa |
| --- | --- |
| `last_read_seq` | Số thứ tự cao nhất người dùng đã đánh dấu đọc. Mặc định bằng 0. |
| `latest_seq` | Số thứ tự tin mới nhất đã commit trong phòng, gồm mọi loại tin và mọi người gửi. Phòng trống trả 0. |
| `unread_text_count` | Số tin có `seq > last_read_seq`, `content.type = "text"` và người gửi khác người đang gọi API. |

GET đọc cả ba giá trị trong một câu SQL để chúng phản ánh cùng một thời điểm. PUT nhận JSON `{"through_seq":45}` và trả đủ ba trường sau cập nhật. Revision `0002_read_markers` thêm bảng có khóa chính `(conversation_id, user_id)`. PUT chỉ ghi khi bộ đếm phòng đã đạt `through_seq`. Nếu dòng mốc đã tồn tại, PostgreSQL thực hiện `ON CONFLICT DO UPDATE` với `GREATEST(last_read_seq, EXCLUDED.last_read_seq)`. Hai trình duyệt cập nhật cùng lúc vì vậy đều giữ được mốc lớn nhất. Khi giá trị yêu cầu vượt tin cuối, Chat trả HTTP 422 với `error.code = "READ_AHEAD"` và giữ mốc cũ. [Endpoint](../app/read_state.py) · [Truy vấn PostgreSQL](../app/postgres.py) · [Migration](../migrations/versions/0002_read_markers.py)

### Thử trong Postman

Tạo **HTTP Request**, chọn **Authorization → Bearer Token** và dán access token của thành viên trong phòng. Dùng URL `http://127.0.0.1:8080/api/v1/conversations/<conversation_id>/read-state` qua gateway demo, hoặc cổng `8000` khi đã build phiên bản mới và mở trực tiếp FastAPI.

| Thao tác trên phòng có `latest_seq = 49` | Kết quả |
| --- | --- |
| GET với tài khoản chưa đánh dấu đọc | HTTP 200, `last_read_seq = 0`. |
| PUT, **Body → raw → JSON**, gửi `{"through_seq":45}` | HTTP 200, `last_read_seq = 45`. |
| PUT cùng tài khoản, gửi `{"through_seq":40}` | HTTP 200, `last_read_seq = 45`. |
| PUT cùng tài khoản, gửi `{"through_seq":50}` | HTTP 422, `READ_AHEAD`. GET lại vẫn trả mốc 45. |

Nếu phòng demo chỉ có hai tin, thử lần lượt 2, 1 và 3. Mốc sau hai lần PUT đầu bằng 2, lần thứ ba trả `READ_AHEAD`.

### Kiểm thử tự động

Test qua Nginx dùng PostgreSQL thật và tạo phòng riêng với 49 tin. Với người đọc A, các tin 1–45 và 49 là text của B, tin 46 là text của A, tin 47 là file và tin 48 là audio của B. GET ban đầu đếm 46 tin. Sau khi đọc đến 45, chỉ tin 49 còn được đếm. Test còn gửi các PUT song song từ cùng tài khoản B, kiểm tra mốc cuối của B bằng 49 và mốc của A vẫn bằng 45. Các ca khác kiểm tra phòng trống, yêu cầu lặp, thiếu token, thiếu quyền và body không hợp lệ. [Bộ test read-state](../tests/e2e/test_read_state.py)

Từ thư mục `webchat/services/chat`, chạy bộ test mốc đọc trong project Docker QA riêng.

```powershell
$qa = @('--env-file', 'tests/test.env', '-p', 'chat-readstate-qa', '-f', 'compose.yaml', '-f', 'compose.test.yaml')
docker compose @qa run --build --rm tests python -m pytest -q tests/e2e/test_read_state.py
docker compose @qa down
```
