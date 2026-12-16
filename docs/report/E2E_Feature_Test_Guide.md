# Hướng dẫn Chạy Integration & E2E Tách Theo Tính năng — Payload Chi tiết Từng Use-Case

Tài liệu ánh xạ cả **Integration (`make int-*`)** và **E2E (`make e2e-*`)** trong `webchat/apitest/features.mk` (gọi qua `Makefile` gốc), đánh số thứ tự `1–28` liên tục kèm **mục tiêu kiểm chứng cụ thể** và **Request / Payload / Header thực tế gửi đi**.

---

## 1. `[Integration]` `make int-schema` & `[E2E]` `make e2e-auth` — OpenAPI Schema, Password Policy & Refresh Session Family

| STT | Use-case này làm gì (Mục tiêu kiểm chứng cụ thể) | Request & Payload / Header gửi đi |
| :-: | --- | --- |
| **1** | `[Integration]` Kiểm tra JSON phản hồi từ Gateway -> Identity khớp chặt schema trong `openapi.yaml` (`ErrorResponse`, `PublicUser`, `TokenResponse`, `RevokeResponse`) và bảo toàn `X-Request-ID` chuẩn UUID | `GET /api/v1/users/me` (không Bearer) kèm header `X-Request-ID: <uuid4>` -> `401` trả khớp `x-request-id` & `body.request_id`; tiếp tục test `register` (`PublicUser`), `login` (`TokenResponse`), `refresh` (`refresh_token` mới != cũ), `reuse` (`401`), `logout` (`204`), `revoke` (`RevokeResponse`) |
| **2** | `[E2E]` Kiểm tra API đăng ký chặn mật khẩu yếu hoặc chứa khoảng trắng (`422`), đồng thời chứng minh hàm băm `PBKDF2` giữ nguyên độ chính xác cho mật khẩu có Emoji/Unicode (sai 1 ký tự khi đăng nhập phải bị từ chối `401`) | `POST /api/v1/auth/register` gửi lần lượt `{"username":"u","password":"Bad Pass1!"}`, `"weakpass1!"`, `"WEAKPASS1!"`, `"WeakPass!!"`, `"WeakPass12"` -> `422`; sau đó đăng ký `"😀Secret_<tag>!1"` (`201`) -> `POST /api/v1/auth/login` sai 1 ký tự `"😀Secret_<tag>!2"` -> `401` |
| **3** | `[E2E]` Kiểm tra phát hiện trùng tên đăng nhập không phân biệt chữ hoa/thường (`409 USERNAME_TAKEN`) | Đăng ký `u_lower` (`201`), sau đó gửi `POST /api/v1/auth/register` với `{"username":"U_LOWER","password":"StrongPass1!"}` -> `409` |
| **4** | `[E2E]` Kiểm tra xoay vòng Refresh Token (*Rotation*) và cơ chế tự động hủy cả họ token khi kẻ xấu dùng lại token cũ (*Reuse Detection*), trong khi thiết bị B khác họ vẫn hoạt động bình thường | Login 2 phiên `A` & `B`; xoay `POST /api/v1/auth/refresh` với `{"refresh_token":"<A1>"}` -> lấy `<A2>` -> xoay tiếp lấy `<A3>`; gửi lại token cũ `{"refresh_token":"<A1>"}` -> `401`, kéo theo `<A3>` cũng `401`, còn `<B1>` vẫn refresh được `200` |
| **5** | `[E2E]` Kiểm tra tính *idempotent* của đăng xuất và khả năng cô lập thu hồi phiên giữa 2 user khác nhau (User B không thể hủy token của User A) | Gửi `POST /api/v1/auth/logout` `{"refresh_token":"<rt>"}` 2 lần liên tiếp (đều `204`); lấy Bearer của B gọi `POST /api/v1/auth/revoke` gửi `{"refresh_token":"<A_rt>"}` -> trả `200 {"revoked": 0}` |
| **6** | `[Integration]` Kiểm tra API v1 gắn header cảnh báo lỗi thời (`Deprecation`) và API v2 từ chối các `display_name` chứa ký tự điều khiển, xuống dòng, rỗng hoặc quá dài (`101` ký tự) | `GET /api/v1/users/me` kiểm tra có header `Deprecation`; `PATCH /api/v2/users/me` gửi lần lượt `{"display_name":""}`, `"   "`, `"\r\n"`, `"x" * 101`, `"bad\u0000name"` -> đều trả `422` |

---

## 2. `[Integration]` `make int-security` / `make e2e-security` — OWASP Edge, JWT Giả & Brute-Force

| STT | Use-case này làm gì (Mục tiêu kiểm chứng cụ thể) | Request & Payload / Header gửi đi |
| :-: | --- | --- |
| **7** | `[Integration]` Kiểm tra lớp biên Nginx Gateway chặn triệt để đường dẫn nội bộ `/internal/*` kể cả khi bị path traversal hoặc URL-encode | `GET /internal/v1/users/<id>`, `GET /internal/`, `GET /api/v1/auth/../../internal/v1/users/<id>`, `GET /%69nternal/v1/users/<id>`, `GET //internal/v1/users/<id>` -> đều trả `404 NOT_FOUND` |
| **8** | `[Integration]` Kiểm tra Gateway/Identity tự động làm sạch header `X-Request-ID` khi client cố tình chèn payload XSS, SQLi hoặc chuỗi sai định dạng | `GET /api/v2/users/me` (không Bearer) kèm header `X-Request-ID: <script>alert(1)</script>`, `' OR 1=1 --`, `not-a-uuid-at-all` -> response `401` trả header `X-Request-ID` và JSON `request_id` là UUIDv4 mới |
| **9** | `[Integration]` Kiểm tra lớp xác thực từ chối toàn bộ 5 kiểu giả mạo JWT (sửa chữ ký, bỏ ký `alg=none`, sai khóa bí mật, sai `aud` nội bộ, token rác) | `GET /api/v2/users/me` với `Authorization: Bearer <token>`: (1) cắt chữ ký ghép `AAAA`; (2) header `{"alg":"none","typ":"JWT"}` đuôi `.`; (3) ký HMAC bằng `wrong-attacker-secret-32-bytes-long!`; (4) payload `{"aud":"identity-internal"}`; (5) `"invalid.token"` -> đều `401` |
| **10** | `[Integration]` Kiểm tra chặn gửi thừa trường nhạy cảm (*mass-assignment*), sai kiểu dữ liệu/null và dữ liệu nhị phân không phải UTF-8 mà không làm sập server (`500`) | `POST /api/v1/auth/register` gửi `{"username":"u","password":"Strong1!","is_admin":true}` -> `422`; `POST /api/v1/auth/revoke` gửi `{"revoke_all":0}` và `{"refresh_token":null}` -> `422`; `POST /api/v1/auth/login` gửi raw bytes `[0xff, 0xfe, 0x25, 0x43]` -> `422` |
| **11** | `[Integration]` Kiểm tra chống dò tài khoản (*Account Enumeration*) và khóa tài khoản tạm thời khi brute-force mật khẩu sai nhiều lần | So sánh JSON lỗi giữa `POST /api/v1/auth/login` sai username vs sai password (cùng `401`); bắn liên tiếp 12 lần sai mật khẩu -> trả `429 RATE_LIMITED` kèm header `Retry-After >= 1` |
| **12** | `[Integration]` Kiểm tra `revoke_all` vô hiệu hóa Access JWT tức thời ở Identity và response luôn gắn đầy đủ Security Headers | Gọi `POST /api/v1/auth/revoke` với `{"revoke_all":true}` -> dùng Access JWT cũ gọi ngay `GET /api/v2/users/me` (`401`); kiểm tra headers `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `X-Frame-Options: DENY` |

---

## 3. `[Integration]` `make int-oauth-tts` & `[E2E]` `make e2e-oauth-tts` — Google OAuth 2.0 + PKCE & Azure Speech TTS

| STT | Use-case này làm gì (Mục tiêu kiểm chứng cụ thể) | Request & Payload / Header gửi đi |
| :-: | --- | --- |
| **13** | `[Integration]` Kiểm tra khởi tạo luồng Google OAuth sinh PKCE `S256` chuẩn và gắn cookie bảo mật cho phiên đăng nhập Google | `GET /api/v1/auth/google/start` -> nhận `302` redirect sang `accounts.google.com` có `code_challenge_method=S256`, `scope=openid email profile`, `state` và header `Set-Cookie: wc_google_flow=...; HttpOnly; SameSite=Lax` |
| **14** | `[Integration]` Kiểm tra bảo vệ bước đổi `code` Google khỏi tấn công CSRF (thiếu cookie, lệch `state`), gửi `code` giả lên Google thật và đảm bảo `state` chỉ dùng được 1 lần | `POST /api/v1/auth/google/exchange`: (1) gửi `{"code":"x","state":"y"}` không cookie -> `400 OAUTH_STATE_INVALID`; (2) gửi `{"code":"x","state":"mismatched-state-value"}` kèm cookie -> `400` + xóa cookie (`Max-Age=0`); (3) gửi `{"code":"4/0AcvDMrInvalidProbeCodeForTesting","state":"<real>"}` kèm cookie -> `401 GOOGLE_CODE_INVALID`; (4) gửi lặp lại đúng payload bước 3 -> `400 OAUTH_STATE_INVALID` |
| **15** | `[Integration]` Kiểm tra Azure Speech TTS từ chối văn bản rỗng/chứa ký tự XML injection, ghi nhận biên `voice="-"`, và xác nhận gọi Azure thật tạo file MP3 hợp lệ | `POST /api/v1/tts`: `{"text":"   "}` -> `422`; `{"text":"xin chao","voice":"vi-VN-HoaiMyNeural' /><bad"}` -> `422`; `{"text":"xin chao","voice":"-"}` -> hiện trả `503` (ghi nhận finding); `{"text":"Xin chao WebChat","voice":"vi-VN-NamMinhNeural"}` -> `200 audio/mpeg`, `no-store`, MP3 `>= 1000` bytes |

---

## 4. `[Integration]` `make int-social-chat` & `[E2E]` `make e2e-social` — Bạn bè, Nhóm Idempotent & Phân quyền IDOR

| STT | Use-case này làm gì (Mục tiêu kiểm chứng cụ thể) | Request & Payload / Header gửi đi |
| :-: | --- | --- |
| **16** | `[Integration / E2E]` Kiểm tra toàn bộ vòng đời kết bạn gãy khúc (từ chối -> mời lại -> hủy -> mời lại -> đồng ý -> hủy kết bạn -> kết bạn lại) vẫn mở về đúng phòng chat trực tiếp cũ | `POST /api/v1/friend-requests {"recipient_id":"<B>"}` -> `PATCH .../friend-requests/<id> {"status":"rejected"}` / `{"status":"cancelled"}` / `{"status":"accepted"}` -> `DELETE /api/v1/friends/<B>` -> kết bạn lại -> `PUT /api/v1/conversations/direct/<B>` trả đúng `conversation_id` cũ |
| **17** | `[E2E]` Kiểm tra tính *idempotent* khi tạo nhóm theo `Idempotency-Key` (chuẩn hóa thứ tự thành viên, chặn đổi tên nhóm trùng key) | `POST /api/v1/conversations/groups` kèm header `Idempotency-Key: <k1>` và `{"name":"Nhom Test","member_ids":["<B>","<C>"]}` (`201`); gửi lại cùng `<k1>` nhưng đảo `["<C>","<B>"]` -> `200` trả cùng nhóm cũ; gửi lại cùng `<k1>` đổi `"name":"Ten Khac"` -> `409`; bỏ trống header `Idempotency-Key` -> `422` |
| **18** | `[Integration / E2E]` Kiểm tra rào cản phân quyền (IDOR) bạn bè/nhóm giữa Social <-> Chat và validate con trỏ phân trang `cursor` | `GET /api/v1/conversations/<direct_AB>` bằng token người ngoài C -> `404`; `POST /api/v1/conversations/<group>/members` với `{"member_ids":["<C_vua_unfriend>"]}` -> `403`; thêm thành viên vào phòng direct -> `422`; `GET /api/v1/friends?cursor=not-valid-base64` -> `422` |

---

## 5. `[Integration]` `make int-social-chat` & `[E2E]` `make e2e-chat` — WebSocket Replay, Media Binary/WAV & AI Summary

| STT | Use-case này làm gì (Mục tiêu kiểm chứng cụ thể) | Request & Payload / Header gửi đi |
| :-: | --- | --- |
| **19** | `[Integration]` Kiểm tra upload file văn bản + file âm thanh WAV chuẩn thật sự (kèm Whisper STT), đồng thời chặn file giả mạo định dạng âm thanh (sai magic bytes) | `POST /api/v1/conversations/<id>/attachments`: (1) gửi `kind=audio` với binary **44-byte RIFF/WAVE/fmt (PCM 16kHz mono) + sóng sin 440Hz** -> `201`; (2) gửi `kind=audio` với nội dung `"not wav"` (`text/plain`) gắn MIME `audio/wav` -> `415` hoặc `422` |
| **20** | `[Integration]` Kiểm tra cô lập file đính kèm trước khi gửi (*Pre-bind Attachment IDOR*): người ngoài/đối phương không thể tải file nếu người gửi chưa đính kèm vào tin nhắn | User A upload file ở bước 19 lấy `attachment_id`; trước khi A gửi WS frame đính kèm, User B gọi `GET /api/v1/conversations/<id>/attachments/<attachment_id>/download` -> bắt buộc `404`; chỉ sau khi A gửi tin nhắn xong B mới tải được `200` |
| **21** | `[Integration]` Kiểm tra WebSocket xử lý frame lỗi cú pháp không sập kết nối và chặn người ngoài subscribe phòng chat người khác | Kết nối `WS /ws/v1/chat`: gửi chuỗi thô `"not-json{{{"` -> trả frame `error` nhưng socket vẫn sống; User C gửi `{"type":"conversation.subscribe","request_id":"<r>","conversation_id":"<room_AB>"}` -> trả `error` từ chối |
| **22** | `[E2E]` Kiểm tra gửi 15 tin nhắn liên tiếp qua WebSocket (B nhận đủ theo thứ tự) và khử trùng lặp khi client ngắt mạng nối lại gửi trùng `client_message_id` | Gửi 15 frame `{"type":"message.send","request_id":"<r>","conversation_id":"<id>","client_message_id":"<cid>","content":{"type":"text","text":"msg i"}}`; đóng WS của A, mở lại và gửi lại đúng `<cid>` cũ -> server trả ACK có `"replayed": true` và không sinh `seq` mới |
| **23** | `[E2E]` Kiểm tra cuộn/backfill lịch sử tin nhắn (`before_seq`, `after_seq`), validate giới hạn `read-state` và tách bạch AI tóm tắt chưa đọc với việc đánh dấu đã đọc | `GET .../messages?before_seq=5&after_seq=1` -> `422`; `PUT .../read-state {"through_seq":999}` -> `422`; gọi `POST .../summary/unread` khi chưa đọc -> `{"status":"ready","source_count":15}`; gửi `PUT .../read-state {"through_seq":15}` -> gọi lại `summary/unread` trả `{"status":"empty"}` |

---

## 6. `[Integration]` `make int-chaos` / `make e2e-chaos` — Khả năng Chịu Lỗi Hạ tầng

| STT | Use-case này làm gì (Mục tiêu kiểm chứng cụ thể) | Hành động giả lập & Request gửi đi |
| :-: | --- | --- |
| **24** | `[Integration]` Kiểm tra Outbox Pattern: khi Redis chết giữa chừng, đăng ký tài khoản vẫn thành công và tự động phát bù 100% sự kiện khi Redis sống lại | Chạy `docker compose stop redis` -> gửi 3 request `POST /api/v1/auth/register` (`201`) -> truy vấn Postgres `identity_outbox` xác nhận 3 dòng `published_at IS NULL` -> `docker compose start redis` -> xác nhận tự xả về `0` dòng chờ |
| **25** | `[Integration]` Kiểm tra cơ chế *Fail-Closed* bảo mật giữa các container: khi dịch vụ phân quyền `social` hoặc lưu trữ `minio` sập, Chat bắt buộc từ chối `503` thay vì cho truy cập lậu hoặc văng `500` | (1) `docker compose stop social` -> gửi `GET /api/v1/conversations/<id>/messages` -> bắt buộc `503`; (2) `docker compose start social && docker compose stop minio` -> gửi `POST /api/v1/conversations/<id>/attachments` -> bắt buộc `503` |

---

## 7. `[E2E]` `make e2e-contract` & `make e2e-ui` — Hợp đồng OpenAPI & Trình duyệt Thật

| STT | Use-case này làm gì (Mục tiêu kiểm chứng cụ thể) | Request & Thao tác đặc biệt gửi đi |
| :-: | --- | --- |
| **26** | `[E2E]` Kiểm tra toàn bộ hợp đồng OpenAPI tự sinh: từ chối không token (`401`), kiểm tra biên độ dài/trường bắt buộc (`422`) và fuzz dữ liệu dị biệt chống `5xx` | Gọi `22` endpoint bỏ trống header `Authorization` -> `401`; gửi `29` biến thể thiếu field `required` hoặc vượt `minLength`/`maxLength` -> `422`; bắn `100` payload ngẫu nhiên sinh bởi `Schemathesis` (`10x10`) đảm bảo mọi status `< 500` |
| **27** | `[E2E]` Kiểm tra trình duyệt thật phục hồi khi rớt WebSocket giữa lúc nhận 5 tin liên tiếp và giữ bản nháp khi `subscribe` bị từ chối (`Playwright`) | Tab trình duyệt B bị `route` ngắt WS ngay lúc Tab A gửi 5 tin liên tiếp -> khôi phục WS tự merge backfill + push frame không trùng tin; khi khung `subscribe` trả lỗi, text đang gõ trong ô chat giữ nguyên, không kẹt spinner |
| **28** | `[E2E]` Kiểm tra luồng UI nhóm 3 người: tìm tiếng Việt có dấu, ghi âm micro gửi file audio, bật Azure TTS chỉ đọc tin đối phương và tự ngắt âm thanh khi chuyển phòng (`Playwright`) | 3 browser tạo nhóm -> gửi tin có dấu tiếng Việt + search từ khóa có dấu -> ghi âm/gửi WAV -> bật tự đọc TTS (xác minh không đọc tin của mình) -> bấm chuyển phòng xác nhận `audio.pause()` được kích hoạt ngắt ngay |
