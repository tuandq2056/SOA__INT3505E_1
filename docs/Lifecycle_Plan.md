# Kế hoạch vòng đời API của WebChat

| | |
|---|---|
| Phụ trách | Phạm Minh Nghĩa |
| Review | Đinh Quang Tuân |
| Trạng thái | Chờ review |
| Cập nhật | 15/12/2026 |

Tài liệu này quy định nhóm thay đổi API thế nào để client đang chạy không bị hỏng: khi nào được sửa thẳng trên `v1`, khi nào phải ra `v2`, và gỡ phiên bản cũ theo các bước nào. Mục 4 áp dụng quy định đó cho `GET /api/v1/users/me`, endpoint đầu tiên được lên lịch ngừng.

## 1. Cách đánh phiên bản

Số phiên bản chính nằm trên đường dẫn, nên nhìn URL là biết đang gọi bản nào. Từng endpoint lên phiên bản riêng: `users/me` đã có `v2`, các endpoint khác vẫn ở `v1`.

| Nhóm API | Số lượng | Trạng thái |
|---|---|---|
| `/api/v1/...` | 30 | Đang dùng |
| `GET /api/v1/users/me` | 1 | Sắp ngừng, thay bằng `/api/v2/users/me` |
| `GET`, `PATCH /api/v2/users/me` | 2 | Đang dùng |
| `/internal/v1/...` | 2 | Đang dùng, chỉ các service gọi nhau |
| WebSocket `/ws/v1/chat` | 1 kết nối | Đang dùng |

Ngoài số trên đường dẫn còn có `info.version` trong [`openapi.yaml`](../webchat/contracts/openapi.yaml), hiện là `1.0.0`. Số này tăng như sau:

| Thay đổi hợp đồng | Tăng | Ví dụ |
|---|---|---|
| Sửa mô tả, ví dụ hoặc chỗ ghi sai trong hợp đồng mà API không đổi | Số cuối | `1.0.0` → `1.0.1` |
| Thêm endpoint, thêm trường không bắt buộc hoặc nới giới hạn mà client cũ không bị ảnh hưởng; đánh dấu một endpoint sắp ngừng | Số giữa | `1.0.0` → `1.1.0` |
| Gỡ endpoint hoặc thay đổi làm hỏng client cũ | Số đầu | `1.1.0` → `2.0.0` |

## 2. Khi nào phải ra phiên bản mới

Câu hỏi để quyết định: **client viết theo hợp đồng cũ, không sửa gì, có còn chạy đúng không?** Còn chạy đúng thì sửa trên phiên bản hiện tại. Không thì phải ra phiên bản mới.

| Thay đổi | Cách làm | Ví dụ trong WebChat |
|---|---|---|
| Thêm endpoint mới | Giữ `v1` | `POST /api/v1/conversations/{id}/members` để thêm người vào nhóm |
| Thêm trường không bắt buộc vào request | Giữ `v1` | `display_name` khi đăng ký; không gửi thì lấy theo username |
| Nới giới hạn đầu vào, response vẫn đúng hợp đồng cũ | Giữ `v1` | Từ khóa tìm tin nhắn tối đa 200 ký tự tăng lên 500 |
| Nới giới hạn làm response vượt hợp đồng cũ | Ra `v2` | Nhóm tối đa 50 người tăng lên 100: client cũ có thể nhận `member_count` là 51, trong khi hợp đồng ghi tối đa 50 |
| Thêm trường vào response | Ra `v2` | `users/me` trả thêm `auth_provider`, `created_at` |
| Đổi tên, đổi kiểu hoặc bỏ một trường | Ra `v2` | Đổi `username` thành `name` |
| Thêm trường bắt buộc vào request | Ra `v2` | Bắt buộc gửi ảnh khi tạo nhóm |
| Siết giới hạn đầu vào | Ra `v2` | Tên nhóm tối đa 80 ký tự giảm còn 40 |
| Đổi mã lỗi hoặc status của một trường hợp đã có | Ra `v2` | `ALREADY_FRIENDS` từ 409 sang 400 |

Nhiều nơi coi việc thêm trường vào response là an toàn. WebChat thì không, vì các schema trong hợp đồng đặt `additionalProperties: false`: client kiểm tra chặt theo hợp đồng sẽ báo lỗi khi gặp trường lạ.

Bốn lưu ý khi áp dụng:

- **Áp dụng từ tag `v1.0.0`**, là tag gắn cho bản nộp cuối kỳ. Trước đó hợp đồng vẫn đang hoàn thiện nên nhóm đã siết vài quy tắc ngay trên `v1`: ngày 14/12/2026 Chat bắt đầu từ chối tin nhắn chỉ có khoảng trắng và các loại file ngoài danh sách, ngày 15/12/2026 Identity bắt đầu yêu cầu mật khẩu đăng ký có đủ chữ hoa, chữ thường, số và ký tự đặc biệt. Từ `v1.0.0` trở đi, thay đổi như vậy phải theo bảng trên.
- **Lỗi bảo mật là ngoại lệ.** Được siết ngay trên phiên bản hiện tại, nhưng phải ghi vào `CHANGELOG.md`.
- **WebSocket chặt hơn REST.** Web ngắt kết nối khi nhận loại frame lạ, nên server không được tự gửi loại frame mới cho mọi client trên `/ws/v1/chat`. Có thể giữ `v1` nếu client phải gửi một lệnh mới thì mới nhận frame đó. Các thay đổi khác làm hỏng client cũ thì mở `/ws/v2/chat` chạy song song. Trình duyệt không đọc được header của WebSocket, nên việc báo ngừng ghi trong `asyncapi.yaml`, `CHANGELOG.md` và thông báo cho người phụ trách client.
- **API nội bộ đơn giản hơn.** `/internal/v1/...` chỉ có Social và Chat gọi, nên không cần header báo ngừng. Thứ tự làm là: chạy bản mới song song, sửa service gọi sang bản mới, rồi mới gỡ bản cũ.

## 3. Các giai đoạn của một endpoint

| Giai đoạn | Client thấy gì | Điều kiện để sang giai đoạn sau |
|---|---|---|
| **1. Đang dùng** | Chạy bình thường | Bản thay thế đã chạy được, có test và có trong `openapi.yaml` |
| **2. Sắp ngừng** | Vẫn chạy như cũ, response có thêm header báo ngày ngừng | Đã tới ngày ngừng, **và** web không còn gọi bản cũ, **và** log 7 ngày gần nhất không còn lượt gọi |
| **3. Ngừng** | `410 Gone` với mã lỗi `ENDPOINT_GONE`, header `Link` trỏ tới bản mới | Đủ 14 ngày kể từ lúc bật `410` mà không có sự cố phải quay lui |
| **4. Đã gỡ** | `404 NOT_FOUND` | Kết thúc: code, test và hợp đồng của bản cũ đã xóa |

Response `410` vẫn theo dạng lỗi chung của hệ thống. `ENDPOINT_GONE` là mã mới, phải thêm vào `ErrorCode` trong `openapi.yaml` trước khi dùng.

Nếu tới ngày ngừng mà chưa đủ điều kiện thì **dời ngày và báo lại**, không tắt khi vẫn còn client đang dùng.

Từ lúc báo sắp ngừng tới lúc ngừng thật cần ít nhất **90 ngày** nếu có client ngoài nhóm. Khi mọi client đều do nhóm quản lý, như hiện nay, có thể rút ngắn vì nhóm tự sửa được hết.

## 4. Áp dụng: chuyển `users/me` từ `v1` sang `v2`

### 4.1 Khác nhau giữa hai bản

| | `GET /api/v1/users/me` | `GET /api/v2/users/me` |
|---|---|---|
| Trả về | `id`, `username` | `id`, `username`, `display_name`, `auth_provider`, `created_at` |
| Sửa hồ sơ | Không có | `PATCH /api/v2/users/me` đổi `display_name` |

`v2` giữ nguyên hai trường cũ, nên client chuyển sang chỉ cần đổi đường dẫn và chấp nhận thêm ba trường mới.

### 4.2 Ai còn gọi `v1`

| Nơi gọi | Ảnh hưởng nếu ngừng `v1` ngay |
|---|---|
| Web: hàm `getMe` trong [`api.ts`](../webchat/web/src/lib/api.ts), được [`AuthProvider.tsx`](../webchat/web/src/auth/AuthProvider.tsx) gọi khi đăng nhập và khi tải lại trang | **Không đăng nhập được trên web**: web lấy được token nhưng không lấy được hồ sơ |
| Test của web: `api.test.ts`, `AuthProvider.test.tsx`, `chat.live.spec.ts` | Đang ghi cứng đường dẫn `v1`, nên phải sửa cùng lúc với web |
| Test trong [`webchat/apitest`](../webchat/apitest): Postman `01_auth`, Locust, k6, load test, kiểm tra schema, bảo mật, tích hợp và E2E | Các test còn gọi `v1` thất bại, CI báo lỗi |
| Identity: `adapters/client.py` và test của service | Test báo lỗi |

Social và Chat không gọi endpoint này. Social dùng `/internal/v1/users/{user_id}`, còn Chat đọc thông tin từ token.

### 4.3 Hai chỗ cần sửa trong header hiện tại

Response của `v1` đang có:

```http
Deprecation: true
Sunset: Wed, 01 Jul 2026 00:00:00 GMT
Link: </api/v2/users/me>; rel="successor-version"
```

1. **Ngày ngừng sai.** Header này được thêm ngày 07/12/2026 nhưng lại ghi 01/07/2026, tức là báo ngừng vào một ngày đã qua. Ngày mới là **31/12/2026**.
2. **`Deprecation` sai định dạng.** RFC 9745 yêu cầu giá trị là thời điểm bắt đầu báo ngừng, không phải `true`. RFC 8594 mà tài liệu của nhóm đang dẫn chỉ quy định header `Sunset`.

Sau khi sửa:

```http
Deprecation: @1796601600
Sunset: Thu, 31 Dec 2026 23:59:59 GMT
Link: </api/v2/users/me>; rel="successor-version"
```

`1796601600` là 00:00 ngày 07/12/2026 theo giờ UTC, ngày `v2` ra mắt. `Sunset` theo giờ GMT, tức 06:59:59 sáng 01/01/2027 giờ Việt Nam.

### 4.4 Lịch thực hiện

Báo cáo tuần 15 về [vòng đời API](report/Tuan15/03_Vong_doi_API.pdf) đề xuất các mốc từ T0 đến T+60 vì lúc đó nhóm chưa chốt ngày. Lịch dưới đây là phương án có ngày cụ thể, đang chờ nhóm duyệt. Khi được duyệt, lịch này thay cho các mốc trong báo cáo.

| Thời gian | Việc | Người làm |
|---|---|---|
| 07/12/2026 | `v2` chạy song song với `v1`, `v1` được đánh dấu `deprecated` | Tuân (đã xong) |
| Trước 22/12/2026 | Sửa hai header ở mục 4.3 trong Identity, và sửa mô tả tương ứng trong `openapi.yaml`, `README.md`, `api-design-patterns-demo.md` | Tuân |
| Cùng pull request đó | Sửa hai chỗ test đang chờ giá trị `true` (`test_api.py` của Identity và `portman-config.json`), rồi chạy `webchat/apitest/gen_newman_from_openapi.sh`. CI chạy file Portman đã tạo sẵn, nên không tạo lại thì CI báo lỗi | Tuân |
| Trước 22/12/2026 | Đổi `getMe` của web sang `v2`, sửa ba file test của web ở mục 4.2 | Lâm |
| Trước 22/12/2026 | Chuyển các test trong `apitest` sang `v2`, chỉ giữ một test cho `v1` để kiểm tra header báo ngừng | Tuân |
| 22/12 – 31/12/2026 | Theo dõi log Gateway, tìm xem còn ai gọi `v1` | Nghĩa |
| Từ 07:00 ngày 01/01/2027 (giờ Việt Nam) | Đủ điều kiện ở mục 3 thì thêm mã `ENDPOINT_GONE` vào hợp đồng và cho Gateway trả `410` cho `v1`; chưa đủ thì dời ngày | Tuân |
| 14 ngày sau khi bật `410`, sớm nhất 07:00 ngày 15/01/2027 | Xóa code, test, phần hợp đồng của `v1/users/me` và quy tắc `410` ở Gateway | Tuân thực hiện, Nghĩa kiểm tra lại |

`v1` được đánh dấu sắp ngừng từ 07/12, tức trước ngày ngừng gần 25 ngày. Tuy nhiên header đang ghi sai ngày, nên client chỉ biết đúng ngày ngừng từ lúc header được sửa: nếu sửa xong sát hạn 22/12 thì còn khoảng 10 ngày. Cả hai mốc đều ngắn hơn mức 90 ngày ở mục 3. Nhóm chấp nhận được vì client duy nhất là web của nhóm.

## 5. Báo cho người dùng API

Mỗi lần đánh dấu một endpoint sắp ngừng, phải làm đủ bốn việc trong cùng một pull request:

1. Thêm header `Deprecation`, `Sunset`, `Link` vào response.
2. Đặt `deprecated: true` trong `openapi.yaml`. Swagger UI sẽ tự gạch ngang endpoint đó.
3. Ghi vào `CHANGELOG.md` (chưa có thì tạo trong cùng pull request): endpoint nào, ngày ngừng, thay bằng gì, phải sửa gì.
4. Thông báo trên kênh chung của nhóm và gắn thẻ người phụ trách client bị ảnh hưởng.

Mẫu ghi trong `CHANGELOG.md`:

```markdown
### Sắp ngừng
- `GET /api/v1/users/me` dự kiến ngừng ngày 31/12/2026. Dùng `GET /api/v2/users/me`.
  Response mới có thêm `display_name`, `auth_provider`, `created_at`; `id` và `username` giữ nguyên.
```

## 6. Theo dõi và quay lui

**Kiểm tra còn ai gọi bản cũ.** Gateway ghi lại mọi request. Mở Git Bash tại thư mục `webchat` rồi chạy:

```bash
docker compose logs --since 168h gateway | grep -cE '"GET /api/v1/users/me[ ?]'
```

Lệnh in ra số lượt gọi trong 7 ngày gần nhất; kết quả phải là `0` mới được ngừng. Container Gateway phải chạy liên tục đủ 7 ngày, vì tạo lại container thì log cũ mất và số `0` không còn ý nghĩa. Nếu chạy stack với tên project riêng thì thêm `-p <tên>`. Log chỉ ghi địa chỉ IP, không ghi client nào gọi, nên không chạy bộ test cũ trong thời gian theo dõi.

**Quay lui.** Gateway trả `410` trước khi request tới Identity, còn code `v1` trong Identity được giữ thêm 14 ngày. Nếu phát hiện client bị hỏng:

1. Bỏ quy tắc `410` trong `gateway/nginx.conf`, rồi chạy `docker compose up -d --build --no-deps gateway` ở thư mục `webchat`. File cấu hình nằm trong image của Gateway nên chỉ khởi động lại thì chưa đủ. `v1` chạy lại mà không phải build lại Identity.
2. Tìm và sửa client đó.
3. Chọn ngày ngừng mới, cập nhật header và `CHANGELOG.md`.

## 7. Kiểm tra trước khi merge thay đổi API

- [ ] Đã sửa `openapi.yaml` hoặc `asyncapi.yaml` trước khi sửa code.
- [ ] Đã đối chiếu bảng ở mục 2 để biết giữ phiên bản hay ra phiên bản mới.
- [ ] Đã tăng `info.version` theo mục 1.
- [ ] Các test của phiên bản cũ vẫn đạt.
- [ ] Đã ghi `CHANGELOG.md`.
- [ ] Người phụ trách client bị ảnh hưởng đã review.

CI hiện kiểm tra hợp đồng đúng cú pháp (Spectral, AsyncAPI CLI) và chạy test API, nhưng **chưa tự so hợp đồng mới với bản cũ** để phát hiện thay đổi làm hỏng client. Vì vậy danh sách trên phải kiểm tra bằng tay.

## Tài liệu tham khảo

- [RFC 9745: The Deprecation HTTP Response Header Field](https://www.rfc-editor.org/rfc/rfc9745)
- [RFC 8594: The Sunset HTTP Header Field](https://www.rfc-editor.org/rfc/rfc8594)
- [RFC 8288: Web Linking](https://www.rfc-editor.org/rfc/rfc8288) (header `Link`) và [RFC 5829](https://www.rfc-editor.org/rfc/rfc5829) (`rel="successor-version"`)
- [Semantic Versioning 2.0.0](https://semver.org/lang/vi/)
