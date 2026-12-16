# Chuẩn OWASP API Security Top 10 & Công cụ Sinh Test — WebChat SOA

Tài liệu đối chiếu các kịch bản kiểm thử bảo mật E2E của WebChat theo chuẩn **OWASP API Security Top 10** kèm **công cụ sinh và thực thi test tương ứng**.

---

## 1. Bảng ánh xạ OWASP API Security Top 10 & Tool kiểm thử

| Mã chuẩn OWASP API | Tên lỗ hổng kiểm soát | Cách test cụ thể trong WebChat | Tool sinh / thực thi test |
| :---: | --- | --- | --- |
| **API1** | Broken Object Level Authorization (**IDOR**) | Người ngoài đọc phòng/nhóm (`404`), tải file chưa pre-bind (`404`), user B hủy refresh token của user A (`revoked: 0`), WS subscribe phòng người khác bị từ chối | **Test viết tay:** `integration_social_chat_probe.mjs`, `security_identity_probe.mjs`, `e2e_identity_flow.mjs`, Postman (`02_social`, `03_chat`) chạy qua **Newman** |
| **API2** | Broken Authentication | Thiếu Bearer (`401` trên 22 API), 5 kiểu JWT giả (`alg=none`, sai secret, sai `aud`, chữ ký sửa, rác), Refresh Reuse Detection giết cả họ, `revoke_all` chặn ngay Access JWT | **Tool tự sinh:** **Portman** (`@apideck/portman` đọc `openapi.yaml` sinh 22 ca `401`) chạy qua **Newman**; **Test viết tay:** `security_identity_probe.mjs`, `e2e_identity_flow.mjs`, `live_google_azure_probe.mjs` |
| **API3** | Broken Object Property Level Auth | Gửi thêm trường thừa `"is_admin": true` (*mass-assignment*) bị Pydantic `extra="forbid"` chặn ở `422` | **Tool tự sinh:** **Schemathesis + Hypothesis** (`generate_schemathesis_newman_data.py` & `test_contract_schemathesis.py` fuzz trường lạ từ `openapi.yaml`) + **Portman** (`29` ca boundary `422`); **Test viết tay:** `security_identity_probe.mjs` |
| **API4** | Unrestricted Resource Consumption | Brute-force login bị khóa `429` (`8 lần / 60s`), Nginx biên giới hạn `100r/s`, giới hạn kích thước upload (`10MB` audio / `25MB` file) | **Test viết tay & Load tool:** `security_identity_probe.mjs` (bắn 12 lần login sai -> `429`), **Locust** (`locustfile.py` ép ngưỡng Gateway), `pytest` (`chat` upload limits) |
| **API5** | Broken Function Level Authorization | Tách JWT `webchat` vs `*-internal` (`401` khi gọi nhầm `aud`), Nginx chặn `/internal/*` + path traversal (`404`) | **Test viết tay:** `security_identity_probe.mjs` (bypass `/internal/*`, `%69nternal`, `aud` confusion), **pytest** (`test_api.py` service token) |
| **API8 / API9** | Security Misconfiguration & Improper Inventory | Ép `Settings` cấm secret mặc định yếu, bật security headers (`nosniff`, `DENY`, `no-store`), fail-closed `503` khi ngắt Social/MinIO, lọc XSS/SQLi trong `X-Request-ID`, tiêu chuẩn `Deprecation` trên `/v1/users/me` (**RFC 8594**) | **Test viết tay & Chaos:** `test_config.py` (**pytest**), `security_identity_probe.mjs` (headers & `X-Request-ID`), `chaos_cross_service.sh` (ngắt Docker `social`/`minio` -> `503`), `integration_social_chat_probe.mjs` (kiểm header `Deprecation`) |

---

## 2. Phân loại Công cụ Sinh Test vs Công cụ Thực thi

| Công cụ | Vai trò (Sinh / Chạy) | Đầu vào | Sinh ra hoặc kiểm thử cái gì? |
| --- | --- | --- | --- |
| **Portman (`@apideck/portman@1.35.3`)** | **Sinh test** | `webchat/contracts/openapi.yaml` + `portman-config.json` | Sinh tự động chuỗi **34 bước Chained E2E** và **51 ca Variation** (`22` ca thiếu Bearer `401` + `29` ca thiếu field / min–max `422`) |
| **Schemathesis + Hypothesis** | **Sinh & Fuzz test** | `webchat/contracts/openapi.yaml` | Tự sinh `100` payload fuzz Positive/Negative ra `schemathesis_newman_data.json` (chống `5xx`), đồng thời chạy property-based testing trong `pytest` |
| **Newman** | **Thực thi API test** | Các collection `.postman_collection.json` | Chạy các bộ do Portman/Schemathesis sinh và 3 bộ viết tay (`01_auth`, `02_social`, `03_chat`) qua Gateway `:8080` |
| **Node.js Probe & Bash Chaos** | **Kiểm thử bảo mật sâu & Chaos** | Viết tay theo kịch bản OWASP | Bắt các lỗi mà tool đọc OpenAPI không sinh được: JWT giả, IDOR chéo 3 user, reuse refresh token, brute-force `429`, upload WAV giả, ngắt Redis/Social/MinIO |
| **Locust** | **Sinh tải & DoS/Rate-limit** | `webchat/apitest/locustfile.py` | Mô phỏng `30 -> 850 VUs` qua REST + WebSocket để đo ngưỡng chịu tải, timeout và ổn định dịch vụ |
