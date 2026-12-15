# Minh chứng tuần 15 · WebChat · Nhóm 9

Mốc mã nguồn [fe3c092](https://github.com/tuandq2056/SOA__INT3505E_1/tree/fe3c092d8c388cf058d30ffddce92a675b50be5f) ngày 15/12/2026. Thư mục này lưu kết quả mới của báo cáo 01–05. Các bảng Locust, Social, Chat và Portman trong báo cáo được trích từ [kết quả lưu trong kho](https://github.com/tuandq2056/SOA__INT3505E_1/blob/9cbb14d/docs/report/Test_Metrics_Report.md).

## Tái hiện phép đo và kịch bản đăng xuất

Dùng bản sao thư mục kết quả để giữ nguyên bộ số liệu đã nộp. Đặt thư mục Tuan15 trong docs/report của kho mã nguồn. Chạy PowerShell từ gốc kho mã, dùng Python 3.12 trong môi trường ảo. Bật UTF-8 để Schemathesis in được kết quả trên Windows.

```powershell
$env:PYTHONUTF8 = '1'
python -m pip install -r webchat/services/identity/requirements-dev.txt coverage
python docs/report/Tuan15/Minh_chung/do_identity.py
```

- Script tạo 10 tài khoản giả lập trên SQLite tạm. Mỗi tài khoản đọc hồ sơ một lần để khởi động. Đo hai mức tải 1 và 10 người dùng, mỗi mức 10 giây. Mỗi người gửi tuần tự, không có thời gian nghỉ. Thời gian đo bao gồm chờ phản hồi cuối cùng.
- Tệp latency_1vu.csv và latency_10vu.csv lưu từng lượt. Tính p95 bằng cách sắp tăng dần độ trễ thành công, lấy phần tử thứ ceil(0,95 × N), đánh số từ 1. Dùng cột status để kiểm tra lỗi. RPS bằng tổng lượt chia số giây thực.
- Tệp identity_run.json lưu môi trường, số liệu và phản hồi API. So sánh phần tử thứ 2 và 3 của checks để thấy khác biệt v1 và v2. Phần tử 7–9 cho biết kết quả đăng xuất, đọc lại bằng JWT cũ và phiên đối chứng.
- Chạy lại tạo ID, request_id và mốc thời gian mới. Không yêu cầu số đo trùng khít giữa các máy. Các yêu cầu đều ở trong tiến trình, không gọi máy chủ thật.

## Chạy lại bộ kiểm thử

```powershell
Push-Location webchat/services/identity
python -m coverage run --source=app -m pytest -q --tb=short --show-capture=no
python -m coverage report -m
Pop-Location
Push-Location webchat/web
npm.cmd ci
npm.cmd test -- --reporter=dot
Pop-Location
```

Xem identity.txt, coverage.txt và web.txt để đối chiếu số lượng và cảnh báo. Phép đo coverage chỉ bao gồm mã ứng dụng Identity chạy dưới coverage trong phiên pytest. Phép đo độc lập do_identity.py không gộp vào tỷ lệ này.

## Đối chiếu lịch sử

git_log.tsv gồm mã commit, ngày tác giả, tên tác giả, cha và tiêu đề theo thứ tự Git. contributors.txt lưu kết quả đếm tác giả không tính merge, các merge có tiêu đề “Merge pull request” và thay đổi sau rà soát của Social. Các tên gộp theo thành viên được giải thích ở trang 3 báo cáo 05. Git cục bộ không lưu đầy đủ nhận xét hoặc trạng thái phê duyệt trên GitHub.
