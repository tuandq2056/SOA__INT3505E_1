# Đối chiếu frontend với hợp đồng API

Frontend hiện có xác thực, bạn bè, mở hội thoại riêng, chat text, mốc đọc và tóm tắt tin chưa đọc. Chế độ mock dùng REST Prism và demo gửi tin trong bộ nhớ tab; chế độ live dùng client WebSocket theo AsyncAPI. Cần kiểm thử với backend thật để xác nhận lưu trữ và trao đổi giữa hai tài khoản.

Nguồn đối chiếu: [OpenAPI](../webchat/contracts/openapi.yaml), [AsyncAPI](../webchat/contracts/asyncapi.yaml), [API client](../webchat/web/src/lib/api.ts), [AuthProvider](../webchat/web/src/auth/AuthProvider.tsx) và các màn hình trong [components](../webchat/web/src/components/).

## REST công khai

Tất cả đường dẫn dưới đây có tiền tố `/api/v1`. Có 23 operation công khai; hai operation `/internal/v1/...` dành cho giao tiếp giữa dịch vụ và không được frontend gọi. Frontend có luồng sử dụng 15/23 operation công khai.

| Method và đường dẫn | Operation | Frontend |
| --- | --- | --- |
| `POST /auth/register` | `register` | Đăng ký, sau đó đăng nhập và lấy hồ sơ hiện tại. |
| `POST /auth/login` | `login` | Nhận `access_token`; mật khẩu đăng nhập không bị áp quy tắc độ dài tối thiểu của đăng ký. |
| `GET /users/me` | `getMe` | Nguồn định danh sau đăng nhập và khi khôi phục phiên; đối chiếu `user.id` với `message.sender.id`. |
| `GET /users/by-username/{username}` | `getUserByUsername` | Tìm đúng tên đăng nhập, không phân biệt hoa/thường; không phải tìm kiếm gần đúng. |
| `GET /auth/google/start` | `googleStart` | Chưa có giao diện đăng nhập Google. |
| `POST /auth/google/exchange` | `googleExchange` | Chưa tích hợp đổi mã Google. |
| `POST /friend-requests` | `createFriendRequest` | Gửi lời mời; dùng ID người nhận từ kết quả tìm kiếm. |
| `GET /friend-requests` | `listFriendRequests` | Danh sách lời mời đang chờ (`status=pending`) đã nhận/đã gửi, có phân trang cursor. Chưa có bộ chọn lịch sử các trạng thái khác trên giao diện. |
| `PATCH /friend-requests/{request_id}` | `decideFriendRequest` | Người nhận chấp nhận/từ chối; người gửi hủy lời mời. |
| `GET /friends` | `listFriends` | Danh sách bạn bè và phân trang cursor. |
| `DELETE /friends/{friend_id}` | `deleteFriend` | Hủy kết bạn; xử lý response `204` không có JSON. |
| `PUT /conversations/direct/{friend_id}` | `putDirectConversation` | Mở hội thoại riêng từ một người bạn; nhận hội thoại do server trả về. |
| `POST /conversations/groups` | `createGroupConversation` | Chưa có luồng tạo nhóm. |
| `GET /conversations` | `listConversations` | Danh sách hội thoại, lọc tên trên dữ liệu đã tải, tải thêm bằng cursor. |
| `GET /conversations/{conversation_id}` | `getConversation` | Chưa gọi riêng; màn hình dùng metadata từ danh sách hoặc kết quả mở chat. |
| `GET /conversations/{conversation_id}/members` | `listConversationMembers` | Chưa có màn hình thành viên nhóm. |
| `POST /conversations/{conversation_id}/attachments` | `uploadAttachment` | Chưa có gửi tệp/ghi âm. |
| `GET /conversations/{conversation_id}/attachments/{attachment_id}/content` | `downloadAttachment` | Chưa có tải/phát nội dung tệp; lịch sử chỉ hiện tên attachment nếu có. |
| `GET /conversations/{conversation_id}/messages` | `listMessages` | Đọc lịch sử, hiển thị tăng dần theo `seq`, tải tin cũ bằng `before_seq`. |
| `GET /conversations/{conversation_id}/messages/search` | `searchMessages` | Chưa có tìm kiếm nội dung tin nhắn. Ô tìm hội thoại không gọi operation này. |
| `GET /conversations/{conversation_id}/read-state` | `getReadState` | Mốc đọc của bản thân và số tin văn bản chưa đọc. |
| `PUT /conversations/{conversation_id}/read-state` | `putReadState` | Nút đánh dấu chủ động, chặn vượt phần đã tải và snapshot server; không tự đánh dấu khi mở hội thoại. |
| `POST /conversations/{conversation_id}/unread-summary` | `createUnreadSummary` | POST không body, hiển thị ready/empty, nguồn/phạm vi/snapshot, lỗi và thử lại; không thay đổi mốc đọc. |

Client gửi `Authorization: Bearer <access_token>` cho request có xác thực. Token và thời điểm hết hạn nằm trong `sessionStorage`; hồ sơ hiện tại được lấy lại từ `/users/me`. Lỗi hiển thị theo `error.code`; phản hồi `401` của request có xác thực xóa phiên, kể cả khi body trống. Client giữ `error.related_id` cho trường hợp lời mời ngược chiều đã tồn tại.

## Bộ dữ liệu Prism cho frontend

Prism chạy tại `http://localhost:4010`. Đây là các example cố định, không phải cơ sở dữ liệu có trạng thái. `VITE_API_MODE=mock` cho phép API client chọn example bằng `Prefer`; chế độ `live` không gửi các header chọn mock.

| Người dùng | ID | Trạng thái ban đầu từ góc nhìn Long |
| --- | --- | --- |
| `long` | `a1000000-0000-4000-8000-000000000001` | Người dùng hiện tại; `/users/me` và login cùng hồ sơ. |
| `lam` | `a1000000-0000-4000-8000-000000000002` | Chưa là bạn, chưa có lời mời trong hai danh sách ban đầu; có thể demo gửi lời mời. |
| `nghia` | `a1000000-0000-4000-8000-000000000003` | Bạn hiện tại. |
| `tuan` | `a1000000-0000-4000-8000-000000000004` | Đã gửi lời mời cho Long. |
| `minh` | `a1000000-0000-4000-8000-000000000005` | Long đã gửi lời mời cho Minh. |

Lookup có các example `long`, `lam`, `nghia`, `tuan`, `minh`; example `lam` gốc được giữ đầu tiên. Trong chế độ mock, client chọn example trùng tên chính xác hoặc chọn response `404` cho tên ngoài bộ mẫu. Backend thật thực hiện tra cứu theo contract.

| Operation | Example frontend dùng | Dữ liệu |
| --- | --- | --- |
| `GET /friends` | `longFriends` mặc định | Nghia; `next_cursor: null`. |
| `GET /friend-requests?direction=incoming` | `incomingPending` | Request `f1000000-0000-4000-8000-000000000003`: Tuan → Long. |
| `GET /friend-requests?direction=outgoing` | `outgoingPending` | Request `f1000000-0000-4000-8000-000000000004`: Long → Minh. |
| `GET /friend-requests` với trạng thái khác `pending` | `emptyRequests` | Danh sách rỗng trong bộ dữ liệu ban đầu. |
| `POST /friend-requests` | `replayed` mặc định `200` | Request `f1000000-0000-4000-8000-000000000001`: Long → Lam, `pending`; gửi lại có thể trả chính request cũ. |
| `PATCH /friend-requests/{id}` | `acceptedIncoming`, `declinedIncoming` | Cùng request Tuan → Long, trả đúng quyết định. |
| `PATCH /friend-requests/{id}` | `cancelledOutgoing`, `cancelledLam` | Hủy đúng request Long → Minh hoặc Long → Lam. |
| `PUT /conversations/direct/{friend_id}` | `longOpens`, `longOpensNghia`, `longOpensTuan`, `longOpensMinh` | Peer lần lượt Lam/Nghia/Tuan/Minh; ID hội thoại có hậu tố `001`/`003`/`004`/`005`. |
| `GET /conversations/{id}/messages` | `identityDemo` cho hội thoại `c1000000-0000-4000-8000-000000000001` | Ba tin có cả Long và Lam, kiểm tra hai phía bong bóng tin nhắn. |
| `GET /conversations/{id}/messages` | `emptyHistory` cho hội thoại khác trong mock | Không lấy lịch sử của Long–Lam để hiển thị dưới tên một peer khác. |

Hội thoại Long–Lam có thể còn lịch sử dù hai người không còn là bạn: contract hủy kết bạn vẫn cho đọc lịch sử chat riêng. Các example `longOpensTuan`/`longOpensMinh` mô tả thời điểm đã chấp nhận kết bạn, không thay đổi danh sách bạn bè ban đầu.

Các example gốc của buổi review tuần 12, như `accepted` với request Long → Lam và `lamOpens` với caller Lam, được giữ nguyên. Frontend chọn example theo góc nhìn Long để không nhầm người gửi/người nhận hay peer. Những example gốc và bộ dữ liệu tuần 13 không mô phỏng một phiên lưu trữ chung.

Sau tạo/chấp nhận/hủy/xóa, server Prism vẫn trả bộ mẫu ban đầu khi tải lại. Thông báo thành công chỉ xác nhận response thao tác; cần backend thật để kiểm chứng lưu trữ, quyền tác nhân, tính duy nhất, cạnh tranh giữa thao tác và đồng bộ hai tài khoản. Việc đổi `Prefer` không phải triển khai nghiệp vụ của Prism.

## Chat và WebSocket

Client trong [realtime.ts](../webchat/web/src/chat/realtime.ts) hỗ trợ frame xác thực, subscribe/unsubscribe, gửi text, ACK, push và error. Xác thực gửi ngay khi socket mở, không đặt token trên URL; `session.ready.user_id` phải khớp `/users/me`. Lỗi phiên hoặc hết hạn đóng kết nối và xóa phiên.

Khi reconnect, client xác thực lại, subscribe, giữ các sự kiện mới trong buffer và tải phần thiếu bằng `after_seq`/`through_seq` tới snapshot `latest_seq`, có phân trang và chặn vòng lặp không tiến triển. Tin được gộp theo ID, sắp theo seq. Tin chưa được xác nhận giữ nguyên client ID và nội dung khi replay; ACK timeout/lỗi retryable cho phép gửi lại chủ động. Lỗi không cho retry chỉ hiển thị nguyên nhân. Có dọn socket, timer và request khi đăng xuất.

Prism không hỗ trợ WebSocket. [mockSocket.ts](../webchat/web/src/chat/mockSocket.ts) mô phỏng các frame cho tin của chính người dùng trong bộ nhớ tab, hiển thị nhãn rõ trên màn hình. Tin mô phỏng không lưu sau tải lại, không đồng bộ hai tài khoản và không kiểm chứng quyền kết bạn. REST read-state/tóm tắt vẫn dùng Prism; bộ mẫu Long có last_read=10, latest=12, unread=1, nguồn seq11 của Lâm. Các tin gửi cục bộ không thay đổi snapshot REST cố định này.

`GET read-state` dùng `longUnread`; `PUT` dùng example tương ứng mốc 10/11/12, vượt 12 trả `READ_AHEAD`. Summary dùng `longReady`, còn trạng thái rỗng và lỗi có example trong hợp đồng. Giao diện chỉ chuyển mốc đọc sau response cập nhật; xem summary không gửi PUT read-state. Khi đọc lịch sử và nhận read-state chéo thời điểm, frontend đối chiếu các tin văn bản mới để giữ đúng số unread.

## Phần còn lại

- Kiểm chứng backend thật: cấu hình `VITE_API_MODE=live`, `VITE_API_BASE_URL` bằng origin gateway và `VITE_WS_URL` nếu dùng origin riêng, rồi chạy luồng hai tài khoản và kiểm tra dữ liệu sau tải lại. E2E native WebSocket hiện dùng harness để kiểm tra giao thức frontend.
- Mở rộng: nhóm và thành viên, tìm nội dung tin, upload/download/phát tệp và audio, TTS, đăng nhập Google nếu được bật. TTS chưa được triển khai; OpenAPI hiện không định nghĩa operation REST riêng cho TTS.

Các luồng frontend của MVP chat đã có; kết quả trên mock/harness chưa xác nhận dịch vụ Chat/Social thật đáp ứng đầy đủ quyền, persistence, concurrency và trao đổi giữa hai tài khoản.
