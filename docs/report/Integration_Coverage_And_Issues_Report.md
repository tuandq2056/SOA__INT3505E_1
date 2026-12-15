# WebChat SOA — Báo cáo Độ phủ Integration & Danh sách Lỗi phát hiện (`HEAD 17477e6`)

## 1. Kết quả tăng độ phủ Integration Test (đo trực tiếp trong Docker qua Nginx Gateway)

Đã bổ sung 2 kịch bản integration mới vào `webchat/apitest/`:
- [`integration_social_chat_probe.mjs`](../../webchat/apitest/integration_social_chat_probe.mjs): Kiểm thử xuyên biên Gateway cho Identity `v1/v2` (`display_name`, Google `501`), vòng đời Social (`declined -> cancelled -> accepted -> unfriend -> re-friend`), phân trang cursor, Group + `Idempotency-Key`, IDOR chéo user, upload/download attachment (`file` + WAV `audio`), pre-bind vs post-bind isolation, WS negative frames + `CLIENT_MESSAGE_ID_CONFLICT`, Search tiếng Việt, `read-state/open` (`visit_id`) + `receipt`, Whisper + AI Summary, TTS.
- [`chaos_cross_service.sh`](../../webchat/apitest/chaos_cross_service.sh): Tắt `social` và `minio` giữa chừng để kiểm chứng Chat fail-closed đúng `503`.

### So sánh độ phủ trước và sau khi bổ sung (Integration-only qua Gateway)

| Service | Tổng Stmts | Trước (`--suite integration` cũ: `schema_check` + `security_identity` + `chaos_redis`) | Sau (+ `integration_social_chat_probe` + `chaos_cross_service`) | Mức tăng |
| --- | :---: | :---: | :---: | :---: |
| **Identity** | `1432` | **66%** (`481` miss) | **70%** (`435` miss) | **+4%** |
| **Social** | `636` | **29%** (`453` miss) | **83%** (`106` miss) | **+54%** |
| **Chat** | `991` | **42%** (`579` miss) | **78%** (`219` miss) | **+36%** |

Chi tiết các module tăng mạnh ở **Social** và **Chat**:
- **Social:** `domain.py` (`44% -> 93%`), `routes.py` (`13% -> 80%`), `postgres.py` (`30% -> 84%`), `security.py` (`34% -> 78%`), `main.py` (`69% -> 90%`).
- **Chat:** `media.py` (`36% -> 77%`), `upload_form.py` (`29% -> 88%`), `transcription.py` (`33% -> 88%`), `summary.py` (`45% -> 83%`), `socket.py` (`19% -> 81%`), `tts.py` (`52% -> 89%`), `read_state.py` (`71% -> 89%`), `postgres.py` (`29% -> 73%`).

*(Tham chiếu kèm theo từ bộ Unit/Container nội bộ: Identity `99%` [`56/57 passed`], Social `93%` [`46/46 passed`], Chat Unit `53%` [`31/31`] / Full 4-layer `93%` [`98/98 passed`], Web Vitest `88.37% Lines` / `83.06% Stmts` [`148/148 passed`].)*

---

## 2. Danh sách Lỗi & Lệch Hợp đồng đã ghi nhận (để sửa sau)

| STT | Mức độ | Khu vực | Mô tả vấn đề & Bằng chứng tái hiện | Hướng xử lý đề xuất |
| :---: | :---: | --- | --- | --- |
| **1** | Trung bình | `openapi.yaml` ↔ Identity (`display_name`) | Schemathesis (`ST202`) báo fail ở `test_schemathesis_identity_openapi_contract_all_checks`: gửi `PATCH /api/v2/users/me` với `{"display_name": "\r"}` hoặc `POST /api/v1/auth/register` với `display_name` chứa `\x00` bị trả `422 VALIDATION_ERROR`, nhưng `openapi.yaml` mới chỉ ghi `minLength: 1`. | Bổ sung `pattern` vào `display_name` trong `contracts/openapi.yaml` (cấm chỉ toàn whitespace và control characters). |
| **2** | Trung bình | `openapi.yaml` ↔ Social (`cursor`) | Schemathesis Live Gateway (`ST202`) trên 3 endpoint `GET /api/v1/conversations?cursor=`, `GET /api/v1/friend-requests?cursor=`, `GET /api/v1/friends?cursor=`: truyền `cursor=""` bị Social trả `422 INVALID_CURSOR`. | Thêm `minLength: 1` (hoặc `nullable: true` / pattern) cho query param `cursor` trong `openapi.yaml`, hoặc xem `""` như không truyền cursor. |
| **3** | Thấp–TB | Chat TTS (`app/tts.py` + `openapi.yaml`) | (a) Gửi `POST /api/v1/tts` với `voice: "\b"` bị `422`, nhưng `openapi.yaml` chưa khai báo `pattern` cho `voice` (`ST202`).<br>(b) Gửi `{"text": "0", "voice": "-"}` **lọt qua bước validate `422`** của `tts.py` và đi tới bước gọi Azure Speech, trả `503 TTS_UNAVAILABLE` (`ST101`). | Siết validate tên `voice` ở `app/tts.py` (pattern chuẩn Azure voice như `^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+$`) và đồng bộ `pattern` đó vào `openapi.yaml`. |
| **4** | Thấp | `schemathesis.toml` | Khi `AZURE_SPEECH_KEY` không cấu hình trong môi trường test, `/api/v1/tts` trả `503 TTS_UNAVAILABLE`, làm Schemathesis đánh fail `ST101` vì `schemathesis.toml` hiện chỉ có `expected-statuses = ["1xx", "2xx", "3xx", "4xx", "501"]`. | Cân nhắc cấu hình mock/Azure hoặc đánh dấu rõ `503` cho các endpoint phụ thuộc external service (TTS/Ollama) khi chạy fuzz CI. |
| **5** | Thấp | HTTP Compliance (`405` trên Gateway/Services) | Schemathesis (`ST204`) ghi nhận **29/35 endpoints** (`/api/*` và `/internal/*`) khi nhận HTTP method không khai báo (`TRACE`) trả `405 VALIDATION_ERROR` nhưng **thiếu response header `Allow`** theo RFC 9110. | Bảo toàn header `Allow` từ FastAPI/Starlette `HTTPException(405)` trong custom error handler của Identity/Social/Chat (hoặc bỏ qua check `ST204` nếu cố tình không lộ `Allow`). |
| **6** | Ghi chú | Schemathesis Stateful Links | Fuzz đơn user trên `35/35` endpoints gặp `403` ở `PUT /api/v1/conversations/direct/{friend_id}` và `404` lặp lại ở `17` endpoints do chưa tự phối hợp 2 tài khoản kết bạn trước. | Đã được bù đắp bởi `integration_social_chat_probe.mjs`, `ws/e2e_chat_flow.mjs` và Portman 33 steps. |
