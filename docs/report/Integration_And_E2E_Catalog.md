# Danh mục & Mô tả Chi tiết Toàn bộ Integration và E2E Test — WebChat SOA

Tài liệu liệt kê toàn bộ các bộ kiểm thử **Integration** và **End-to-End (E2E)** của hệ thống WebChat SOA (chạy qua Nginx Gateway `:8080` và Web UI `:5173`), kèm đánh giá phạm vi bao phủ Use-Case của công cụ tự sinh (`Portman`, `Schemathesis`) và các điểm bất thường / khoảng trống cần lưu ý.

---

## 1. Tổng quan Phân tầng Kiểm thử Integration & E2E

| Tầng kiểm thử | Công cụ / File nguồn | Quy mô | Nội dung kiểm chứng cốt lõi |
| --- | --- | :---: | --- |
| **Integration Probes** | `schema_check.py`, `security_identity_probe.mjs`, `chaos_redis_outbox.sh`, `chaos_cross_service.sh`, `live_google_azure_probe.mjs`, `integration_social_chat_probe.mjs` | **6 scripts** | Kiểm tra OpenAPI schema qua Gateway, bảo mật OWASP/IDOR, Chaos ngắt Redis/Social/MinIO, Google OAuth & Azure TTS live, luồng chéo 3 service |
| **Portman Chained E2E** | `portman-config.json` -> `webchat.portman.postman_collection.json` (`Integration Tests`) | **34 steps** (`75` assertions) | Sinh tự động từ `openapi.yaml`: chuỗi 4 user chạy xuyên suốt Identity -> Social -> Chat -> Thu hồi phiên |
| **Portman Variation** | `webchat.portman.postman_collection.json` (`Variation Tests`) | **51 cases** (`115` assertions) | Sinh tự động: `22` ca thiếu Bearer (`401`) + `29` ca kiểm tra ranh giới `required` / `minLength` / `maxLength` (`422`) |
| **Schemathesis Fuzz** | `generate_schemathesis_newman_data.py` -> `webchat.schemathesis_fuzz.postman_collection.json` | **100 reqs** (`10x10`) | Sinh payload ngẫu nhiên từ JSON Schema (`openapi.yaml`), kiểm chứng không gây lỗi `5xx` trên Gateway |
| **Postman Black-Box** | `01_auth.postman_collection.json`, `02_social.postman_collection.json`, `03_chat.postman_collection.json` | **69 cases** (`24+37+8`) | Kiểm thử hộp đen nghiệp vụ sâu: conflict, idempotency, cursor pagination, refresh reuse, đọc lịch sử |
| **JS & WebSocket E2E** | `e2e_identity_flow.mjs`, `ws/e2e_chat_flow.mjs` | **10 chặng** (`5 + 5`) | Đa phiên Identity song song, WebSocket gửi 15 tin nhắn liên tiếp, khử trùng lặp replay, backfill, read-state & AI unread summary |
| **Playwright Live UI** | `full-live.spec.ts`, `chat.live.spec.ts` | **12 kịch bản** (`3 + 9`) | Trình duyệt Chromium thật thao tác giao diện React, mất/nối lại WebSocket, upload file/ghi âm, tìm tiếng Việt, Azure TTS & Google OAuth callback |

---

## 2. Đánh giá Độ phủ Use-Case & Các Điểm Bất thường

### 2.1. Công cụ sinh tự động (`Portman` + `Schemathesis`) đã phủ những Use-Case nào?

| Nhóm Use-Case | Portman Chained (`34` bước) | Portman Variation (`51` ca) | Schemathesis (`100` fuzz + check) | Bổ sung bởi Test viết tay (Postman/JS/Playwright) |
| --- | :---: | :---: | :---: | --- |
| Đăng ký, đăng nhập, v1/v2 profile, đổi tên, tra cứu username | Phủ đầy đủ (`01`–`07`) | Phủ `401` & min/max/required (`19` ca) | Phủ fuzz input & regex mật khẩu | Thêm `security_identity_probe` (brute-force `429`, Unicode password, anti-enumeration) |
| Google OAuth 2.0 + PKCE (`start` / `exchange`) | Chưa phủ (cần browser redirect) | Chưa phủ | Chưa phủ | `01.14–01.15`, `e2e_identity_flow`, `live_google_azure_probe` (`302`, cookie, single-use `state`), `chat.live.spec.ts` |
| Refresh Token Rotation, Reuse Detection, Logout & Revoke All | Phủ bước `13`–`16` | Phủ `min`/`max`/`required` + `401` | Phủ một phần | `01.18–01.24`, `e2e_identity_flow` (test 2 phiên song song A & B, dùng lại A1 giết cả họ A) |
| Kết bạn, hủy/từ chối/chấp nhận, Direct & Group Chat, Members | Phủ happy path (`08`–`10d`) | Phủ `401` (`9` ca) & boundary (`6` ca) | Phủ fuzz payload | `02_social` (`37` ca: idempotency, reverse conflict `409`, cursor, unfriend -> mất quyền thêm nhóm `403`, outsider `404`) |
| Nhắn tin WebSocket realtime, ACK, Replay, Backfill khi rớt mạng | **Không phủ** (chỉ REST) | **Không phủ** | **Không phủ** | `ws/e2e_chat_flow.mjs`, `integration_social_chat_probe`, `full-live.spec.ts` & `chat.live.spec.ts` |
| Upload File / Voice Audio (multipart), Pre-bind IDOR, Phát lại TTS | Chưa upload multipart (chỉ gọi `tts` bước `12f`) | Phủ `tts [401]` | Không sinh file nhị phân hợp lệ | `integration_social_chat_probe` (fake WAV `415/422`, pre-bind `404`, Whisper STT), `full-live.spec.ts` (nhóm 3 người + file + voice + TTS) |
| Read-state, Search, AI Range/Unread Summary, Resilience Chaos | Phủ REST cơ bản (`11`–`12e`) | Phủ `401` + `through_seq` (`9` ca) | Phủ một phần | `03_chat` (`before_seq`/`after_seq`), `chaos_redis_outbox.sh`, `chaos_cross_service.sh` |

### 2.2. Các Use-Case / Hành vi BẤT THƯỜNG phát hiện được

1. **Bất thường Validation ở `POST /api/v1/tts` (`voice="-"`):** Khi gửi chuỗi `"-"` làm tên giọng đọc tới `/api/v1/tts`, input không bị chặn sớm ở bước schema validation (`422 VALIDATION_ERROR`) mà đi xuống tầng gọi Azure Speech rồi trả **`503 TTS_UNAVAILABLE`**. *(Cần siết regex `voice` trong `tts.py` và `openapi.yaml`).*
2. **Bất thường tuân thủ HTTP RFC 9110 (`ST204` trên `405 Method Not Allowed`):** Identity đã trả kèm header `Allow` khi gặp method không hỗ trợ, nhưng **Social, Chat và trang `@gateway_405` của Nginx** trả `405 VALIDATION_ERROR` mà **thiếu header `Allow`** trên 29/35 đường dẫn. *(Mức thấp, không ảnh hưởng chức năng người dùng).*
3. **Bất thường thiết kế giữa công cụ sinh REST và luồng Realtime WebSocket:** `Portman` và `Schemathesis` chỉ sinh test cho HTTP REST từ `openapi.yaml`, hoàn toàn **mù trước giao thức WebSocket `/ws/v1/chat`** và **upload multipart nhị phân**. Nếu chỉ dựa vào tool tự sinh, các lỗi mất tin nhắn khi rớt mạng, gửi trùng `client_message_id`, hay upload file giả mạo MIME sẽ lọt lưới.
4. **Bất thường đồng bộ thu hồi phiên liên dịch vụ:** Bước `16` của Portman chứng minh JWT bị `revoke_all` lập tức bị Identity từ chối (`401`), nhưng **Social và Chat xác thực JWT cục bộ** nên phiên đã thu hồi hoặc WebSocket đang mở vẫn sống cho tới khi Access JWT hết TTL.
5. **Giới hạn bất khả kháng ở Google OAuth live UI:** Phần boundary backend (`302` kèm PKCE `S256`, cookie `HttpOnly`, single-use `state`, gọi Google API với `code` giả trả `400`) đã tự động hóa hoàn toàn; riêng màn hình consent đăng nhập tài khoản Google thật vẫn cần thao tác tay do chính sách chống bot/MFA của Google.

---

## 3. Chi tiết các Bộ Integration Tests (`6` scripts)

| STT | File Script | Thành phần kiểm thử | Nội dung từng bước kiểm thử |
| :-: | --- | --- | --- |
| 1 | `schema_check.py` | Gateway -> Identity | Kiểm tra phản hồi JSON thực tế khớp chặt với kiểu/định dạng `OpenAPI` (`ErrorResponse`, `PublicUser`, `TokenResponse`, `RevokeResponse`) cho các luồng `401`, `register`, `login`, `users/me`, `lookup`, `refresh`, `reuse 401`, `logout 204`, `revoke` và đối chiếu `X-Request-ID` giữ nguyên UUID hợp lệ. |
| 2 | `security_identity_probe.mjs` | Gateway + Identity (OWASP) | Chạy 9 kịch bản bảo mật: (1) Chặn `/internal/*`, `../internal`, `%69nternal`, `//internal` trả `404`; (2) Ép `X-Request-ID` chứa XSS/SQLi/CRLF về UUIDv4 sạch; (3) Từ chối 5 JWT giả (`alg=none`, sai secret, sai `aud`, hết hạn, rỗng); (4) Anti-enumeration giữa sai user và sai mật khẩu; (5) Chặn `extra="forbid"` và body non-UTF-8 (`422`); (6) Cách ly `revoke` chéo user (`revoked: 0`); (7) Kiểm tra headers `nosniff`, `no-store`, `DENY`; (8) `revoke_all` vô hiệu hóa access token ngay lập tức; (9) Khóa brute-force login sau 8 lần sai (`429 RATE_LIMITED` + `Retry-After`). |
| 3 | `chaos_redis_outbox.sh` | Identity + Postgres + Redis | Tắt container `redis` giữa lúc hệ thống đang chạy -> đăng ký 3 user qua Gateway (vẫn phải trả `201` nhờ lưu transaction vào `identity_outbox` với `published_at IS NULL`) -> bật lại `redis` -> kiểm chứng Outbox relay tự phục hồi đẩy đủ 3/3 event sang Redis (`remaining unpublished = 0`). |
| 4 | `chaos_cross_service.sh` | Gateway + Chat + Social + MinIO | (1) Tạo phòng chat hợp lệ rồi dừng container `social` -> gọi `GET .../messages` phải fail-closed trả `503` (không lộ dữ liệu khi mất phân quyền); (2) Khởi động lại `social`, dừng container `minio` -> gọi upload attachment phải trả `503`. |
| 5 | `live_google_azure_probe.mjs` | Identity + Chat + Google + Azure | `[1/2]` Gọi `/api/v1/tts` với Azure thật bằng 2 giọng (mặc định & `vi-VN-NamMinhNeural`) xác minh trả về `200 audio/mpeg` > 1KB (hoặc `503` nếu tắt key); `[2/2]` Gọi `google/start` kiểm tra redirect URI & cookie `HttpOnly`/`SameSite=Lax`, gửi `code` giả qua `google/exchange` xác minh Google trả `400` và chứng minh `state` bị tiêu hủy sau 1 lần dùng (gọi lại lần 2 bị chặn `400`/`401`). |
| 6 | `integration_social_chat_probe.mjs` | Gateway -> Identity <-> Social <-> Chat | `[1]` Identity v2, `display_name`, deprecation headers; `[2]` Chuỗi Social: từ chối -> mời lại -> hủy -> mời lại -> đồng ý -> hủy kết bạn -> kết bạn lại + nhóm + phân trang + IDOR; `[3]` Upload file thật & WAV hợp lệ, chặn file WAV giả mạo (`415/422`), chặn tải file chưa gửi (`404`); `[4]` WebSocket từ chối frame sai/unauth/outsider, gửi text + file + audio, conflict; `[5]` Tìm kiếm, read-state visit/receipt, AI Summary (kèm Whisper), Azure TTS (`voice="-"` trả `503`). |

---

## 4. Chi tiết Toàn bộ E2E Tests

### 4.1. Portman Chained E2E (`34` bước nối tiếp — `Integration Tests`)

| Bước | Tên Test Case | Method & Đường dẫn | Nội dung & Assertion kiểm tra |
| :-: | --- | --- | --- |
| `01`–`02c` | Register User A, B, C, D | `POST /api/v1/auth/register` | Tạo 4 tài khoản bằng mật khẩu mạnh đạt chuẩn; kiểm `201`, lưu `id` |
| `03`–`04c` | Login User A, B, C, D | `POST /api/v1/auth/login` | Đăng nhập 4 user; kiểm `200`, trích `access_token` và `refresh_token` |
| `05` | Get Me v1 | `GET /api/v1/users/me` | Kiểm `200`, xác nhận tương thích ngược v1 |
| `06` | Get Me v2 Profile | `GET /api/v2/users/me` | Kiểm `200`, schema có `display_name`, `provider`, `created_at` |
| `06b`–`06c` | Update User A / B Display Name | `PATCH /api/v2/users/me` | Đổi `display_name` của A và B (cho phép đặt trùng tên); kiểm `200` |
| `07` | Lookup User B by Username | `GET /api/v1/users/by-username/{u}` | Tra cứu không phân biệt hoa thường; khớp đúng `id` của B |
| `08`–`09` | Friend Request A -> B & Accept | `POST /friend-requests` -> `PATCH` | A mời B (`201`), B chấp nhận thành `accepted` (`200`) |
| `09b`–`09e` | Friend A -> C & A -> D | `POST /friend-requests` -> `PATCH` | Thiết lập thêm quan hệ bạn bè A–C và A–D |
| `10` | Open Direct Conversation A<->B | `PUT /api/v1/conversations/direct/{id}` | Mở phòng chat trực tiếp duy nhất giữa A và B |
| `10b`–`10d` | Create Group (A+B+C), Add D, List Members | `POST /groups`, `POST .../members`, `GET .../members` | Tạo nhóm với `Idempotency-Key` -> thêm D -> xác nhận đủ 4 thành viên |
| `11` | List Chat Messages in Room | `GET .../messages` | Lấy trang lịch sử tin nhắn trong phòng (`200`) |
| `12`–`12b` | Get & Open Read State | `GET .../read-state`, `POST .../read-state/open` | Đọc mốc đã đọc và kích hoạt mở phòng đánh dấu lượt truy cập |
| `12c` | Search Messages | `GET .../messages/search` | Kiểm tra endpoint tìm kiếm tin nhắn trả mảng hợp lệ (`200`) |
| `12d`–`12e` | Unread Summary & Range Summary | `POST .../summary/unread`, `POST .../summary/range` | Kiểm tra API tóm tắt AI trên phòng chưa có nội dung vẫn trả `200` chuẩn schema |
| `12f` | Synthesize Speech via Azure TTS | `POST /api/v1/tts` | Gửi văn bản tổng hợp giọng nói; xác nhận `200 audio/mpeg` (>1KB) hoặc `503` khi tắt Azure |
| `13` | Rotate Refresh Token (User A) | `POST /api/v1/auth/refresh` | Xoay vòng lấy `access_token` và `refresh_token` mới cho A (`200`) |
| `14` | Logout User A | `POST /api/v1/auth/logout` | Đăng xuất User A, thu hồi token hiện tại (`204`) |
| `15`–`16` | Revoke All (User B) & Check `401` | `POST /auth/revoke` -> `GET /v2/users/me` | Thu hồi toàn bộ phiên B (`revoke_all: true`), gọi lại `/v2/users/me` bằng token cũ bắt buộc trả `401` |

### 4.2. Portman Variation Tests (`51` cases) & Schemathesis Fuzz (`100` reqs)

| Nhóm | Phạm vi endpoint | Số case | Nội dung kiểm tra |
| --- | --- | :---: | --- |
| **Unauthorized (`401`)** | Identity (`5`), Social (`9`), Chat (`8`) | **22** | Gửi request thiếu header `Authorization: Bearer` -> bắt buộc trả `401 UNAUTHENTICATED` kèm JSON hợp đồng (`ErrorResponse`) |
| **Identity Boundary (`422`)** | `register`, `login`, `v2/users/me`, `refresh`, `revoke` | **22** | Bỏ thiếu trường `required` (`username`, `password`, `display_name`, `refresh_token`) hoặc đẩy độ dài dưới `minLength` / vượt `maxLength` -> trả `422` |
| **Social Boundary (`422`)** | `friend-requests`, `groups`, `groups/members` | **6** | Bỏ thiếu `recipient_id`, `name`, `member_ids` hoặc sai `minLength`/`maxLength` tên nhóm -> trả `422` |
| **Chat Boundary (`422`)** | `read-state` (`PUT`) | **1** | Thiếu trường bắt buộc `through_seq` -> trả `422` |
| **Schemathesis Fuzz** | `10` endpoint x `10` payload ngẫu nhiên | **100** | Gửi dữ liệu sinh từ Hypothesis/Schemathesis qua Newman tới Gateway; kiểm tra `status < 500` (không lỗi server) |

### 4.3. Postman Black-Box Suites (`69` cases: `01_auth`, `02_social`, `03_chat`)

| Collection | Mã ca | Nội dung kiểm thử |
| --- | --- | --- |
| **`01_auth` (24 ca)** | `01.01`–`01.05` | Đăng ký 3 user A, B, C (`201`); trùng username không phân biệt hoa thường (`409`); username sai regex (`422`) |
| **`01_auth`** | `01.06`–`01.13` | Đăng nhập thành công (`200`), sai mật khẩu (`401`), `/users/me` có/không token (`200`/`401`), lookup `/by-username/BINH` không phân biệt hoa thường (`200`) và không tồn tại (`404`) |
| **`01_auth`** | `01.14`–`01.15` | `GET /google/start` (`302`/`501`) và `POST /google/exchange` thiếu cookie (`400`/`501`) |
| **`01_auth`** | `01.16`–`01.24` | Đăng ký/login User D -> Refresh Rotation (`01.18`) -> dùng token mới gọi `/users/me` + `X-Request-ID` (`01.19`) -> dùng lại token cũ gây thu hồi cả họ (`01.20`–`01.21` trả `401`) -> Re-login & `logout` `204` (`01.22`–`01.23`) -> `revoke_all` (`01.24`) |
| **`02_social` (37 ca)** | `02.01`–`02.08` | Gửi lời mời A->B (`201`), gửi lại cùng lời mời (*idempotent* `200`), B gửi ngược lại A bị xung đột (`409`), xem danh sách đến/đi, B đồng ý (`200`), gửi lại khi đã là bạn (`409`), tự kết bạn với chính mình (`422`) |
| **`02_social`** | `02.09`–`02.15` | Mở direct room khi chưa kết bạn (`403`), mở direct A<->B (`201`) & B<->A đối xứng (`200`), gửi lời mời A->C -> A tự hủy -> gửi lại -> C đồng ý |
| **`02_social`** | `02.16`–`02.18` | Phân trang `/friends` bằng `limit=1` và `cursor`, truyền `cursor=abc` sai định dạng (`422`) |
| **`02_social`** | `02.19`–`02.24` | Tạo nhóm thiếu `Idempotency-Key` (`422`), chỉ 1 thành viên (`422`), chứa người chưa kết bạn (`403`), tạo hợp lệ A+B+C (`201`), gửi lại cùng key đảo thứ tự thành viên (`200` trả nhóm cũ), cùng key nhưng đổi tên (`409`) |
| **`02_social`** | `02.25`–`02.37` | List hội thoại, chi tiết nhóm, phân trang members, người ngoài C xem phòng A–B (`404`), hủy kết bạn C và gọi lại *idempotent* (`204`), thêm người đã có trong nhóm (`200`), thêm người vào direct chat (`422`), thêm C vừa hủy kết bạn (`403`), D kết bạn A và tham gia nhóm (`200`, 4 thành viên) |
| **`03_chat` (8 ca)** | `03.01`–`03.08` | Lấy `read-state` ban đầu (`03.01`), tải trang tin mới nhất (`03.02`), cuộn tin cũ với `before_seq` (`03.03`), backfill khi nối lại với `after_seq`/`through_seq` (`03.04`), cấm kết hợp `before_seq + after_seq` (`422`, `03.05`), cập nhật `PUT read-state` (`03.06`), cấm đọc vượt `latest_seq` (`422`, `03.07`), người ngoài không đọc được lịch sử (`404`, `03.08`) |

### 4.4. Black-Box JS & WebSocket E2E (`e2e_identity_flow.mjs` + `ws/e2e_chat_flow.mjs`)

| Script | Chặng | Mô tả chi tiết kịch bản |
| --- | :---: | --- |
| `e2e_identity_flow.mjs` | `[1/5]` | Kiểm tra Gateway `/healthz`, chặn `/internal/*` trả `404`, giữ/tạo chuẩn `X-Request-ID` |
| `e2e_identity_flow.mjs` | `[2/5]` | Từ chối mật khẩu thiếu chuẩn/có space (`422`), test đăng ký mật khẩu Unicode đặc biệt + sai 1 ký tự khi login bị từ chối (`401`), kiểm tra biên Google OAuth (`302` / `400` / `501`) |
| `e2e_identity_flow.mjs` | `[3/5]` | Mở 2 phiên song song A & B cùng 1 user -> xoay vòng A1->A2->A3 -> dùng lại A1 khiến A3 chết theo nhưng phiên B khác họ vẫn hoạt động (`200`) |
| `e2e_identity_flow.mjs` | `[4/5]`–`[5/5]` | `logout` idempotent, user khác gọi `revoke` trả `{revoked: 0}`, gọi `revoke_all` chặn ngay access token (`401`), dọn sạch phiên còn lại |
| `ws/e2e_chat_flow.mjs` | `[1/5]`–`[2/5]` | Đăng ký/đăng nhập 2 user A, B qua Gateway -> kết bạn -> mở phòng direct chat |
| `ws/e2e_chat_flow.mjs` | `[3/5]` | Kết nối `/ws/v1/chat`, gửi `session.authenticate` + `conversation.subscribe`, gửi **15 tin nhắn liên tiếp**, xác minh B nhận realtime đủ 15 tin đúng thứ tự, A reconnect gửi lại cùng `client_message_id` nhận `replayed=true` |
| `ws/e2e_chat_flow.mjs` | `[4/5]`–`[5/5]` | Cuộn lịch sử `before_seq` / `after_seq`, kiểm tra AI `summary/unread` tổng hợp đủ 15 nguồn tin mà chưa đánh dấu đã đọc, sau đó cập nhật `read-state` đưa `unread_text_count` từ `15` về `0` |

### 4.5. Playwright Live Browser E2E (`12` kịch bản trên trình duyệt Chromium thật)

| Spec File | STT | Tên kịch bản & Hành vi UI kiểm chứng |
| --- | :-: | --- |
| `full-live.spec.ts` | 1 | Đăng ký 2 trình duyệt thật, xác thực lại phiên khi login, kết bạn, mở phòng 1-1, nhắn tin realtime, F5 tải lại trang và cuộn tải tin nhắn cũ |
| `full-live.spec.ts` | 2 | Cưỡng bức ngắt WebSocket trong khi đối phương gửi 5 tin liên tiếp -> nối lại tự backfill đủ 5 tin theo đúng thứ tự, không mất và không trùng tin (`#24`) |
| `full-live.spec.ts` | 3 | Chat nhóm 3 người, tìm kiếm tin nhắn tiếng Việt có dấu, upload file đính kèm & ghi âm voice-recorder audio, bật Azure TTS đọc tin và tự dừng phát khi chuyển sang phòng khác |
| `chat.live.spec.ts` | 4 | WebSocket gốc xác thực, khử trùng lặp giữa frame ACK và push broadcast, giữ AI Summary tách biệt khỏi thao tác đánh dấu đã đọc |
| `chat.live.spec.ts` | 5 | Khi rớt kết nối, UI tự xác thực lại và phát lại đúng `client_message_id` sau resync |
| `chat.live.spec.ts` | 6 | Khi có tin mới hơn mốc đọc trước đó, UI ghi nhận đúng `opened_unread_count` và giữ nguyên summary lúc mở phòng |
| `chat.live.spec.ts` | 7 | Khi `conversation.subscribe` bị từ chối, UI giữ nguyên bản nháp ở ô nhập liệu và không treo trạng thái "đang gửi" |
| `chat.live.spec.ts` | 8 | Ngắt WebSocket cưỡng bức khi peer gửi 5 tin liên tiếp -> backfill trộn với push frame đệm không tạo bản sao |
| `chat.live.spec.ts` | 9 | Bấm mục chưa đọc để AI tóm tắt và bật tự đọc TTS chỉ phát tin chưa đọc của peer (bỏ qua tin của chính mình) |
| `chat.live.spec.ts` | 10 | Chuyển biên nhận từ `Đã nhận` sang `Đã đọc` khi peer đọc, và tự động đọc tin chưa đọc khi quay lại phòng đang bật TTS |
| `chat.live.spec.ts` | 11 | Xóa viền nhấn mạnh chưa đọc khi đóng khung summary hoặc rời phòng rồi mở lại |
| `chat.live.spec.ts` | 12 | Hiển thị đúng thông báo lỗi khi Google OAuth tắt và hỗ trợ đăng nhập thành công qua callback exchange trên SPA |
