# WebChat · Tài nguyên, định danh và luồng hoạt động

Đối chiếu tại commit `369e48b` trên nhánh `chat/validate`. Các bảng dùng tên kiểu dữ liệu ở tầng API và tên bảng ở tầng lưu trữ. Một tài nguyên có thể xuất hiện dưới nhiều dạng phản hồi.

## 2.1. Tài nguyên cốt lõi và định danh

Identity xác lập danh tính. Social quản lý quan hệ bạn bè, hội thoại và quyền thành viên. Chat lưu tin nhắn, phân phối sự kiện và theo dõi mốc đọc. Ba dịch vụ dùng chung giá trị UUID của người dùng và hội thoại để liên kết dữ liệu qua API.

### Tài khoản và phiên đăng nhập

| Tài nguyên | Định danh và chủ sở hữu | Ý nghĩa đối với ứng dụng web |
|---|---|---|
| Người dùng<br>PublicUser | id (UUID) · Identity | Hồ sơ công khai gồm id và username. Web tra cứu chính xác theo username. Bạn bè, người gửi tin và thành viên đều dùng cấu trúc này. |
| Hồ sơ cá nhân<br>PublicUserV2 | Cùng id của người dùng · Identity | Bổ sung display_name, auth_provider và created_at cho chính chủ. Đổi tên hiển thị vẫn giữ nguyên username và mã người dùng. |
| Phiên đăng nhập<br>TokenResponse | JWT có sub và jti. Refresh token có id và family_id nội bộ · Identity | Đăng nhập trả thông tin người dùng, access token, refresh token và thời hạn. Các token được cấp nối tiếp khi làm mới thuộc cùng một họ phiên. |
| Đăng nhập Google<br>OAuthFlow và OAuthIdentity | Luồng có id riêng. Cặp (provider, provider_user_id) xác định liên kết · Identity | Mỗi lượt đăng nhập có state dùng một lần. Liên kết danh tính Google giúp những lần đăng nhập sau trở về cùng tài khoản WebChat. |

### Bạn bè và hội thoại

| Tài nguyên | Định danh và chủ sở hữu | Ý nghĩa đối với ứng dụng web |
|---|---|---|
| Lời mời<br>FriendRequest | id (UUID) · Social | Gồm sender, recipient, status và created_at. Mỗi cặp có tối đa một lời mời pending. Người nhận được chấp nhận hoặc từ chối, người gửi được hủy. |
| Quan hệ bạn bè<br>Friendship | (user_low, user_high) · Social | Cặp UUID sắp tăng dần biểu diễn quan hệ hai chiều. Trong /friends/{friend_id}, friend_id là mã người bạn. Danh sách trả PublicUser. |
| Chat riêng<br>DirectConversation | id (UUID) và cặp người dùng duy nhất · Social | Hai thành viên cùng dùng một conversation_id. Trường peer là người còn lại theo góc nhìn của bên gọi. Xóa bạn vẫn giữ lịch sử. |
| Chat nhóm<br>GroupConversation | id (UUID) · Social | Nhóm từ 3 đến 50 người. Phản hồi gồm name, created_by, member_count và created_at. Thành viên có thể thêm bạn của mình vào nhóm. |
| Thành viên<br>Membership | (conversation_id, user_id) · Social | Ghi nhận người tham gia và thời điểm joined_at. API danh sách trả hồ sơ công khai. Một người có thể thuộc nhiều phòng. |
| Quyền trong phòng<br>Permissions | (conversation_id, user_id) · Social | Social tính can_read và can_send khi Chat hỏi qua API nội bộ. Sau khi xóa bạn, hai bên vẫn đọc được phòng riêng nhưng không được gửi tin mới. |

DirectConversation và GroupConversation là hai dạng của cùng tài nguyên Conversation. PublicUser và PublicUserV2 cũng dùng chung một bản ghi tài khoản.

## 2.1. Tài nguyên tin nhắn, trạng thái đọc và AI

Chat phân biệt ba loại dữ liệu gồm nội dung đã lưu, trạng thái riêng của từng người trong phòng và kết quả tính theo yêu cầu. Một số kết quả chỉ tồn tại trong phản hồi API.

### Trao đổi tin và đồng bộ

| Tài nguyên | Định danh và chủ sở hữu | Ý nghĩa đối với ứng dụng web |
|---|---|---|
| Tin nhắn<br>Message | id (UUID) · Chat<br>Thứ tự duy nhất theo (conversation_id, seq) | Gồm sender, created_at, client_message_id và content. Nội dung thuộc một trong ba kiểu text, audio, file. Văn bản dài 1–4.000 ký tự và phải có ký tự khác khoảng trắng. |
| Tệp đính kèm<br>Attachment | id (UUID) · Chat<br>MinIO lưu nội dung theo object_key | Metadata có kind, file_name, media_type và byte_size. Tin thoại có duration_ms. Tệp chờ gắn hết hạn sau 24 giờ. Mỗi tệp được gắn tối đa một tin. |
| Lịch sử và tìm kiếm<br>MessagePage | Phòng, điều kiện lọc và mốc seq · Chat | Trả items và has_more. Lịch sử, tải bù và tìm kiếm trả lại cùng các Message đã lưu. Tin được nhận diện bằng id dù đến từ REST hay WebSocket. |
| Phiên WebSocket | session_id (UUID) · Chat | Một kết nối đã xác thực có thể đăng ký nhiều phòng. Mỗi phòng có tập kết nối nhận sự kiện trong bộ nhớ. Kết nối lại tạo phiên mới. |

### Mốc đọc và hỗ trợ tiếp nhận

| Tài nguyên | Định danh và chủ sở hữu | Ý nghĩa đối với ứng dụng web |
|---|---|---|
| Trạng thái đọc<br>ReadState | (conversation_id, user_id) · Chat | Lưu last_read_seq. Khi truy vấn, Chat lấy latest_seq và đếm unread_text_count từ tin chữ do người khác gửi sau mốc. Mốc mặc định là 0. |
| Lần mở phòng<br>ConversationVisit<br>OpenReadState | (conversation_id, user_id, visit_id) · Chat | Web tạo visit_id. Chat lưu mốc cũ và giới hạn tin lúc mở, sau đó cập nhật mốc đọc. opened_unread_count tính cả tin chữ lẫn tin thoại của người khác. |
| Biên nhận đã đọc<br>PeerReadReceipt | Phòng và người hỏi · Chat | peer_last_read_seq là mốc lớn nhất của những người khác, mặc định 0. Trong nhóm, một người đã đọc đến tin đó là đủ để đạt mốc này. |
| Tóm tắt chưa đọc<br>UnreadSummary | Người gọi, phòng và lần mở hoặc mốc hiện tại · Chat | Lấy tối đa 100 tin chữ và thoại gần nhất của người khác trong phạm vi đã chốt. Trả snapshot_seq, mốc cũ, khoảng nguồn, số tin và bản tóm tắt. |
| Tóm tắt theo giờ<br>MessageSummary | Phòng, start_at, end_before và limit · Chat | Xét cả tin của người gọi và tin đã đọc trong khoảng thời gian. Trả status, summary, source_count và omitted_count. Cả hai loại tóm tắt đều không cấp summary_id. |
| Đọc thành tiếng<br>TTS | Yêu cầu có text và voice tùy chọn · Chat và web | API trả trực tiếp audio/mpeg từ Azure Speech. Trình duyệt có thể tự đọc khi API không khả dụng. Âm thanh tổng hợp không tạo tin nhắn hay tệp đính kèm. |

## Dữ liệu nội bộ và quan hệ giữa các tài nguyên

Bản MVP sử dụng ba cơ sở dữ liệu PostgreSQL riêng. Các bảng dưới đây liệt kê 18 bảng nghiệp vụ trong mã nguồn, không tính bảng theo dõi phiên bản migration. Khóa giữa các dịch vụ được đối chiếu qua API.

### Identity · 5 bảng

| Bảng | Khóa chính | Vai trò và ràng buộc |
|---|---|---|
| users | id | username duy nhất. Lưu tên hiển thị, mật khẩu đã băm và ngày tạo. |
| refresh_tokens | id | token_hash duy nhất. family_id liên kết các lần cấp, replaced_by_id trỏ đến bản thay thế. |
| oauth_flows | id | state_hash duy nhất. Lưu code_verifier, nonce, expires_at và consumed_at để kiểm tra lần đổi mã. |
| oauth_identities | id | Liên kết tài khoản qua user_id. Cặp nhà cung cấp và mã người dùng bên ngoài là duy nhất. |
| identity_outbox | id | Lưu sự kiện tạo tài khoản và thu hồi phiên để tiến trình nền phát qua Redis khi được cấu hình. |

### Social · 7 bảng trong schema social

| Bảng | Khóa chính | Vai trò và ràng buộc |
|---|---|---|
| users | id | Bản sao id và username từ Identity để dựng hồ sơ, tra cứu và sắp xếp thành viên. |
| friend_requests | id | Cặp user_low, user_high duy nhất khi pending. Giữ chiều gửi và nhận cùng thời điểm quyết định. |
| friendships | user_low, user_high | Mỗi quan hệ có một hàng với user_low < user_high. |
| conversations | id | Bảng chung cho direct và group, có người tạo, thời điểm tạo và tên nhóm nếu có. |
| direct_conversations | conversation_id | Liên kết một phòng riêng với đúng một cặp UUID duy nhất. |
| conversation_members | conversation_id, user_id | Mỗi người chỉ có một dòng thành viên trong một phòng. |
| idempotency_keys | user_id, key | Lưu request_hash và phản hồi tạo nhóm để xử lý yêu cầu lặp trong 24 giờ. |

### Chat · 6 bảng trong schema chat

| Bảng | Khóa chính | Vai trò và ràng buộc |
|---|---|---|
| conversation_counter | conversation_id | last_seq là số thứ tự cuối đã cấp trong phòng. Chat khóa hàng này trong giao dịch gửi tin. |
| messages | id | Duy nhất theo phòng và seq, đồng thời theo phòng, người gửi và client_message_id. attachment_id duy nhất khi có giá trị. |
| attachments | id | object_key duy nhất. Lưu trạng thái tải, hạn gắn tệp và bản chép lời transcript nếu đã xử lý. |
| read_markers | conversation_id, user_id | Lưu last_read_seq riêng cho từng người trong từng phòng. |
| conversation_visits | position | Bộ ba phòng, người dùng và visit_id duy nhất. position giúp tìm lần mở gần nhất. |
| outbox | position | message_id duy nhất. published_at ghi thời điểm xử lý phát sự kiện, không chứng minh người nhận đã xem tin. |

## Quy ước REST và giao thức WebSocket

| Thành phần | Quy ước áp dụng trong bản MVP |
|---|---|
| URI và phiên bản | API công khai dùng /api/v1. Hồ sơ cá nhân có thêm GET và PATCH /api/v2/users/me. API liên dịch vụ dùng /internal/v1 và bị Nginx chặn từ bên ngoài. |
| Tài nguyên con | Các đường dẫn /members, /messages, /attachments, /read-state, /unread-summary và /summary nằm dưới /conversations/{conversation_id}. API đọc thành tiếng /api/v1/tts nhận văn bản trực tiếp. |
| Thao tác | GET truy vấn, PATCH cập nhật một phần, DELETE xóa quan hệ bạn bè. PUT mở lại phòng riêng hoặc cập nhật mốc đọc. POST dùng cho tạo mới và các thao tác như mở phiên đọc, tóm tắt và tổng hợp giọng nói. |
| Dữ liệu và lỗi | Tên trường dùng snake_case. Các mã định danh nghiệp vụ thường là UUID. Thời gian dùng RFC 3339. Lỗi HTTP gồm request_id và error với code, message, có thể thêm fields hoặc related_id. |
| Phân trang | Social dùng cursor và next_cursor. Chat dùng before_seq hoặc after_seq và trả has_more. Mặc định 30, tối đa 100 mục mỗi trang. through_seq chỉ đi cùng after_seq và lấy cả tin tại cận trên. |
| Xác thực | REST dùng Bearer JWT cho người dùng. Lời gọi nội bộ sử dụng JWT dịch vụ riêng. WebSocket xác thực bằng thông điệp đầu tiên trong 5 giây, dùng khung văn bản JSON UTF-8 tối đa 32 KiB. |

### 11 loại thông điệp trên /ws/v1/chat

| Thông điệp | Chiều | Dữ liệu và tác dụng |
|---|---|---|
| session.authenticate | Web → Chat | Gửi request_id và access_token ngay khi mở kết nối. |
| session.ready | Chat → Web | Trả request_id, session_id, user_id và expires_at. |
| conversation.subscribe | Web → Chat | Gửi request_id và conversation_id để đăng ký nhận tin. |
| conversation.subscribed | Chat → Web | Trả request_id, conversation_id và latest_seq làm cận tải bù. |
| conversation.unsubscribe | Web → Chat | Gửi request_id và conversation_id để dừng đăng ký. |
| conversation.unsubscribed | Chat → Web | Xác nhận bỏ đăng ký theo request_id và conversation_id. Tư cách thành viên trong Social vẫn giữ nguyên. |
| message.send | Web → Chat | Gửi request_id, conversation_id, client_message_id và content. Phải đăng ký phòng và có quyền gửi. |
| message.ack | Chat → Web | Trả request_id, message và replayed. Chỉ xác nhận sau khi ghi thành công hoặc tìm được tin cũ cùng nội dung. |
| message.created | Chat → Web | Phát message đến các kết nối đăng ký phòng, có thể gồm cả người gửi. Web gộp theo message.id. |
| read_state.updated | Chat → Web | Phát conversation_id, reader_id và last_read_seq để cập nhật trạng thái đã đọc. |
| error | Chat → Web | Trả request_id nếu xác định được, code, message và retryable để web quyết định thử lại. |

request_id ghép một lệnh với phản hồi. client_message_id nhận diện cùng một lần gửi qua nhiều lần thử. message.id nhận diện tin đã lưu. seq xác định thứ tự trong một phòng.

## 2.6. Đối chiếu luồng chính với hợp đồng

Ví dụ Long và Lâm kết bạn rồi trao đổi trong phòng riêng. Trong bảng, C là /api/v1/conversations/{conversation_id}. Các lời gọi tải lịch sử, mở phòng và khởi tạo WebSocket có thể chạy song song.

| Bước | Thao tác hoặc sự kiện | Kết quả quan sát được |
|---|---|---|
| 1. Đăng nhập | POST /api/v1/auth/register<br>POST /api/v1/auth/login<br>GET /api/v1/users/me | Mỗi bên nhận tài khoản và phiên đăng nhập riêng. Web kiểm tra danh tính và lưu access token cùng thời điểm hết hạn trong phiên của thẻ. |
| 2. Tìm và mời | GET /api/v1/users/by-username/{username}<br>POST /api/v1/friend-requests | Long lấy id của Lâm và gửi recipient_id. Social hỏi Identity để xác nhận người nhận rồi trả lời mời pending. |
| 3. Chấp nhận | PATCH /api/v1/friend-requests/{request_id}<br>status = accepted | Lâm chấp nhận. Social cập nhật lời mời và tạo quan hệ hai chiều trong cùng giao dịch. Web của Lâm tiếp tục gọi PUT mở phòng riêng. |
| 4. Mở chat riêng | PUT /api/v1/conversations/direct/{friend_id} | Lần tạo trả 201, các lần mở lại trả 200. Long và Lâm nhận cùng id nhưng peer của mỗi người là phía bên kia. |
| 5. Nạp phòng và đăng ký | GET /api/v1/conversations<br>GET C/messages<br>session.authenticate → session.ready<br>conversation.subscribe → conversation.subscribed | Web nạp lịch sử của các phòng đã tải và đăng ký nhận sự kiện. Chat hỏi Social về quyền đọc và trả latest_seq. Phòng nền vẫn có thể nhận tin. |
| 6. Gửi tin | message.send → message.ack<br>Phát message.created | Chat kiểm tra quyền gửi, lưu tin, cấp seq và ghi outbox trong một giao dịch. ACK cho Long và sự kiện phát đến phòng có thể đến theo thứ tự khác nhau. |
| 7. Chưa mở phòng | GET C/read-state | Giả sử Lâm đang xem phòng khác và đã đọc đến seq 40. Long gửi 5 tin chữ. Mốc của Lâm vẫn là 40, latest_seq là 45 và unread_text_count là 5. |
| 8. Mở phòng | POST C/read-state/open<br>Body có visit_id.<br>GET C/read-state/receipt | Chat lưu khoảng (40, 45] trước khi tăng mốc lên 45. Phản hồi có opened_unread_count = 5 và unread_text_count = 0 nếu chưa có tin mới. |
| 9. Tóm tắt | POST C/unread-summary<br>Dùng visit_id của bước 8. | Lâm vẫn có thể tóm tắt 5 tin từ 41 đến 45. Phản hồi ghi last_read_seq = 40 và snapshot_seq = 45 của lần mở. Mốc hiện tại vẫn là 45. |
| 10. Tin tiếp theo | PUT C/read-state<br>through_seq = 46<br>read_state.updated | Khi có thêm tin và đủ điều kiện, web cập nhật mốc tới 46. Long nhận sự kiện về mốc của Lâm và cập nhật chỉ báo ở tin cuối. |
| 11. Nối lại | Xác thực và đăng ký lại.<br>GET C/messages?after_seq=46&through_seq=50 | Nếu máy chủ đã có tin 50, web tải 47–50, gộp với tin đệm theo id và sắp theo seq. Chỉ gửi lại tin còn chờ với cùng client_message_id. |

### Điểm khác với luồng tuần 12

Việc mở phòng đã có thể làm thay đổi mốc đọc. Thao tác tóm tắt chỉ đọc lại phạm vi đã lưu. Giao diện có thể tự chọn phòng đầu tiên trong danh sách, nên trạng thái “đã đọc” chưa chứng minh người nhận đã xem hết nội dung.

## Luồng tài khoản, xác thực và quản lý phiên

Identity cung cấp 11 thao tác công khai và một thao tác nội bộ. Tài khoản có thể đăng nhập bằng mật khẩu hoặc Google khi được cấu hình. Hồ sơ v1 và v2 cùng dùng một mã người dùng.

| Nghiệp vụ | Phương thức và đường dẫn | Xử lý và kết quả |
|---|---|---|
| Tạo tài khoản | POST /api/v1/auth/register | Nhận username, password và display_name tùy chọn. Chuẩn hóa username về chữ thường, băm mật khẩu. Trả 201 PublicUser. Tên trùng trả 409. |
| Đăng nhập | POST /api/v1/auth/login | Nhận username và password. Trả 200 TokenResponse. Sai thông tin trả 401, vượt giới hạn thử sai trả 429. |
| Xem hồ sơ | GET /api/v1/users/me<br>GET /api/v2/users/me | V1 trả id và username. V2 thêm tên hiển thị, nguồn đăng nhập và ngày tạo. Khi thiếu tên hiển thị, dùng username. |
| Đổi tên hiển thị | PATCH /api/v2/users/me | Cập nhật display_name, dài 1–64 ký tự sau khi bỏ khoảng trắng hai đầu. API trả hồ sơ v2. Hộp thoại hồ sơ hiện không có nút lưu thay đổi này. |
| Tìm người | GET /api/v1/users/by-username/{username} | Tra cứu chính xác username, không phân biệt hoa thường. Trả PublicUser hoặc 404. |
| Google OAuth | GET /api/v1/auth/google/start<br>POST /api/v1/auth/google/exchange | Bắt đầu bằng chuyển hướng 302 và cookie wc_google_flow. Web nhận code và state, gửi tới Identity để đổi lấy TokenResponse. Khi tắt, cả hai trả 501 GOOGLE_DISABLED. |
| Làm mới | POST /api/v1/auth/refresh | Đổi refresh_token còn hiệu lực lấy cặp token mới. Nếu phát hiện dùng lại token đã thu hồi, Identity thu hồi cả họ phiên và trả 401. |
| Đăng xuất | POST /api/v1/auth/logout | Gửi refresh_token để thu hồi họ phiên. Nếu kèm access token hợp lệ, Identity ghi nhận thu hồi theo jti. Trả 204. |
| Thu hồi phiên | POST /api/v1/auth/revoke | Có Bearer JWT. Chọn một họ bằng refresh_token. Khi revoke_all là true hoặc bỏ qua token, xử lý tất cả phiên của người gọi. Trả số lượng revoked. |
| Kiểm tra nội bộ | GET /internal/v1/users/{user_id} | Social dùng JWT dịch vụ để kiểm tra người nhận lời mời theo UUID. Identity trả PublicUser hoặc 404. |

### Cách web sử dụng các API

Sau đăng ký, web gọi đăng nhập rồi kiểm tra /users/me. Khi tải lại trang, web khôi phục access token và thời hạn từ sessionStorage, sau đó lấy hồ sơ. Trang chat gọi thêm GET v2 để hiển thị thông tin cá nhân.

Ba API làm mới, đăng xuất và thu hồi đã có ở Identity. Giao diện hiện xóa phiên cục bộ khi đăng xuất hoặc hết hạn. Social và Chat tự kiểm tra JWT, chưa đối chiếu trực tiếp kho thu hồi của Identity.

Vận hành riêng tại Identity có GET /healthz, GET /healthz/ready và GET /metrics. Các đường dẫn này nằm ngoài 35 thao tác nghiệp vụ.

## Luồng bạn bè, nhóm và kiểm tra quyền

Social cung cấp 11 thao tác công khai và một thao tác nội bộ. Quan hệ bạn bè, tư cách thành viên và đăng ký nhận sự kiện WebSocket có vòng đời riêng.

| Nghiệp vụ | Phương thức và đường dẫn | Xử lý và kết quả |
|---|---|---|
| Mời kết bạn | POST /api/v1/friend-requests | Nhận recipient_id. Tạo mới trả 201. Mời lại cùng chiều trả 200 và lời mời cũ. Nếu đã có lời mời ngược chiều, trả 409 kèm related_id để web xử lý. |
| Xem lời mời | GET /api/v1/friend-requests | Lọc direction theo incoming hoặc outgoing và lọc status. Mặc định lấy lời mời đến đang pending. Trả FriendRequestPage. |
| Quyết định | PATCH /api/v1/friend-requests/{request_id} | Người nhận chọn accepted hoặc declined. Người gửi chọn cancelled. Sai vai trò trả 403. Đổi quyết định đã chốt trả 409. |
| Bạn bè | GET /api/v1/friends<br>DELETE /api/v1/friends/{friend_id} | GET trả UserPage. DELETE xóa quan hệ hai chiều, trả 204 kể cả khi đã xóa. Lịch sử riêng và tư cách thành viên nhóm chung vẫn còn. |
| Chat riêng | PUT /api/v1/conversations/direct/{friend_id} | Thao tác này yêu cầu hai người đang là bạn. Social khóa quan hệ khi tìm hoặc tạo phòng. Sau khi kết bạn lại, hai bên vẫn có thể dùng phòng cũ. |
| Tạo nhóm | POST /api/v1/conversations/groups | Gửi name dài 1–80 ký tự, member_ids gồm 2–49 người bạn khác nhau và Idempotency-Key. Người tạo được thêm tự động. Tạo mới trả 201. |
| Danh sách và chi tiết | GET /api/v1/conversations<br>GET /api/v1/conversations/{conversation_id} | GET danh sách trả ConversationPage. Chi tiết trả DirectConversation hoặc GroupConversation theo góc nhìn của thành viên. |
| Xem thành viên | GET /api/v1/conversations/{conversation_id}/members | Trả UserPage sắp theo username rồi id. Người ngoài phòng nhận 404. |
| Thêm người | POST /api/v1/conversations/{conversation_id}/members | Một thành viên nhóm có thể thêm bạn của mình. Bỏ qua người đã thuộc nhóm khi tính số chỗ mới. Tổng số người tối đa 50. Trả thông tin nhóm mới. |
| Kiểm tra quyền | GET /internal/v1/conversations/{conversation_id}/members/{user_id}/permissions | Chat gọi bằng JWT dịch vụ. Thành viên nhóm có cả hai quyền. Phòng riêng đã xóa bạn chỉ cho đọc. Người ngoài hoặc phòng không tồn tại trả 404. |

### Các quy tắc ảnh hưởng trực tiếp đến giao diện

Khi trang hiển thị, web định kỳ tải lại trang đầu danh sách hội thoại khoảng 2,5 giây một lần và lời mời đến khoảng 3 giây một lần. Các cập nhật này dùng REST.

Gửi lại cùng khóa tạo nhóm và cùng dữ liệu trong 24 giờ trả kết quả cũ với mã 200. Đổi nội dung với khóa đó trả 409. Thứ tự các mã thành viên không ảnh hưởng đến phép so sánh.

Nếu Social không phản hồi trong 1,5 giây, Chat dừng thao tác cần quyền. REST trả 503 SOCIAL_UNAVAILABLE. WebSocket trả error có thể thử lại và không xác nhận gửi thành công.

## Luồng tin nhắn, tệp, trạng thái đọc và AI

Chat có 11 thao tác REST công khai. Web gửi tin mới qua `message.send` trên WebSocket.

| Nghiệp vụ | Phương thức và đường dẫn | Xử lý và kết quả |
|---|---|---|
| Tải tệp lên | POST /api/v1/conversations/{conversation_id}/attachments | Gửi multipart gồm kind và file. Kiểm tra quyền gửi, định dạng và dung lượng. Tệp tối đa 25 MiB, tin thoại tối đa 10 MiB và 300 giây. Trả 201 Attachment. |
| Tải xuống | GET /api/v1/conversations/{conversation_id}/attachments/{attachment_id}/content | Tệp chờ chỉ người tải lên được lấy trong thời hạn. Sau khi gắn với tin, người có quyền đọc phòng có thể nhận dữ liệu nhị phân. |
| Tải lịch sử | GET /api/v1/conversations/{conversation_id}/messages | Mặc định mới nhất trước. before_seq lấy tin cũ hơn. after_seq lấy tin mới hơn theo thứ tự tăng, có thể chặn tại through_seq. Không kết hợp before_seq và after_seq. |
| Tìm kiếm | GET /api/v1/conversations/{conversation_id}/messages/search | Tìm chuỗi con trong văn bản của đúng phòng. q dài 1–200 ký tự, chuẩn hóa NFC, giữ dấu và bỏ phân biệt hoa thường. Phân trang bằng before_seq. |
| Mốc cá nhân | GET /api/v1/conversations/{conversation_id}/read-state<br>PUT /api/v1/conversations/{conversation_id}/read-state | GET đọc trạng thái. PUT nhận through_seq và giữ mốc lớn hơn giữa cũ và mới. Vượt latest_seq trả 422 READ_AHEAD. |
| Mở phòng | POST /api/v1/conversations/{conversation_id}/read-state/open | Lần đầu lưu khoảng chưa đọc rồi tăng mốc. Gửi lại cùng visit_id trả số tin khi mở ban đầu và trạng thái hiện tại, không mở một lượt mới. |
| Biên nhận | GET /api/v1/conversations/{conversation_id}/read-state/receipt | Trả peer_last_read_seq. Web kết hợp giá trị này với read_state.updated để hiển thị biên nhận ở tin mới nhất. |
| Tóm tắt chưa đọc | POST /api/v1/conversations/{conversation_id}/unread-summary | Có visit_id thì dùng lần mở chỉ định. Nếu bỏ qua, dùng lần mở gần nhất. Nếu chưa từng mở, dùng mốc hiện tại. Mã lần mở không tồn tại trả 404. |
| Tóm tắt theo giờ | POST /api/v1/conversations/{conversation_id}/summary | Chọn tin từ start_at đến trước end_before. Lấy tối đa limit tin gần nhất, mặc định 100, hợp lệ từ 1 đến 100. Không thay đổi mốc đọc. |
| Đọc tin | POST /api/v1/tts | Nhận text dài 1–2.000 ký tự có nội dung và voice tùy chọn. Trả MP3. Nếu dịch vụ không khả dụng, web có thể dùng Web Speech API. |

### Xử lý nội dung đa phương tiện

Sau khi tải lên, web gửi message.send với type và attachment_id. Chat kiểm tra đúng phòng, đúng người tải và tệp còn hạn. Với tin thoại cần tóm tắt, Whisper chép lời và lưu transcript để dùng lại. Ollama nhận nội dung theo trình tự. Phản hồi có trạng thái ready hoặc empty.

Khi bật đọc tự động, web xếp hàng tin mới và có thể phát phần chưa đọc đã tải của lần mở phòng. Web bỏ qua tin của chính mình, dừng phát khi chuyển phòng và lưu tùy chọn theo tài khoản và phòng trong localStorage.

Các đường dẫn vận hành ngoài hợp đồng nghiệp vụ gồm GET /health/ready tại Social và Chat, cùng GET /healthz tại Gateway.

## Dữ liệu ngoài PostgreSQL và vị trí đối chiếu trong mã nguồn

| Nơi lưu | Khóa hoặc phạm vi | Cách sử dụng |
|---|---|---|
| [Redis của Identity](../../webchat/services/identity/app/adapters/outbound/redis_adapter.py) | `jti`, `user_id`, cặp địa chỉ IP và username | Ghi nhận token đã thu hồi, mốc vô hiệu hóa các token của người dùng và giới hạn số lần đăng nhập sai. Identity còn dùng Redis Pub/Sub để phát sự kiện từ outbox. |
| [MinIO của Chat](../../webchat/services/chat/app/media.py) | `{conversation_id}/{attachment_id}` | Lưu nội dung tệp. Chat kiểm tra quyền trên mỗi lần tải. MinIO không lưu mốc đọc hay lịch sử tin. |
| [Bộ nhớ tiến trình Chat](../../webchat/services/chat/app/socket.py) | Phòng và tập kết nối | Đăng ký, bỏ đăng ký và phát sự kiện. Khi kết nối mất, Chat gỡ kết nối khỏi các phòng. Danh sách thành viên trong Social được giữ nguyên. |
| [Trạng thái nhận tin trên web](../../webchat/web/src/chat/realtime.ts) | Phòng, mã tin, mã lần gửi | Giữ tin đang chờ, đệm sự kiện, tải bù rồi loại trùng. Đây là dữ liệu trong bộ nhớ của trang. |
| [Phiên trên web](../../webchat/web/src/auth/session.ts) | `sessionStorage` theo thẻ | Khôi phục access token và thời điểm hết hạn sau khi tải lại trang. |
| [Tùy chọn đọc tin](../../webchat/web/src/chat/ttsQueue.ts) | `localStorage` theo người dùng và phòng | Nhớ lựa chọn bật hoặc tắt. Hàng đợi phát âm thanh được quản lý trong bộ nhớ. |

### Nguồn kiểm tra

- [OpenAPI](../../webchat/contracts/openapi.yaml) và [AsyncAPI](../../webchat/contracts/asyncapi.yaml) mô tả 35 thao tác REST và 11 loại thông điệp WebSocket.
- Các bảng nghiệp vụ nằm trong [mô hình Identity](../../webchat/services/identity/app/models.py), [schema Social](../../webchat/services/social/app/schema.sql) và [mô hình Chat](../../webchat/services/chat/app/models.py).
- [API Identity](../../webchat/services/identity/app/adapters/inbound/http_adapter.py), [API Social](../../webchat/services/social/app/routes.py) và [đăng ký route Chat](../../webchat/services/chat/app/main.py) xác định các thao tác mà từng dịch vụ cung cấp.
- [Giao dịch Chat](../../webchat/services/chat/app/postgres.py), [trạng thái đọc](../../webchat/services/chat/app/read_state.py) và [tóm tắt](../../webchat/services/chat/app/summary.py) xác định lúc cập nhật mốc và phạm vi nguồn.
- [Danh sách phòng](../../webchat/web/src/components/ChatPage.tsx), [xử lý lời mời](../../webchat/web/src/components/FriendsPanel.tsx) và [luồng chat trên web](../../webchat/web/src/chat/useConversationChat.tsx) cho biết khi nào giao diện thực sự gọi API.
