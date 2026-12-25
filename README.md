# Sổ Liên Lạc

Ứng dụng yêu cầu Node.js 24 trở lên, PostgreSQL và Bash. `npm test` chạy API với PostgreSQL giả lập trong bộ test; không cần thông tin truy cập Aiven.

## Chạy local

1. Cài dependencies bằng `npm ci`.
2. Cấu hình `DATABASE_URL` trỏ tới PostgreSQL rồi chạy `npm start`; máy chủ lắng nghe trên `0.0.0.0` và cổng `PORT` (mặc định `3000`).
3. Tạo giáo viên bằng `DATABASE_URL=... bash teacher.sh`. Tạo tài khoản riêng cho mỗi gia đình trong mục Học sinh.

Không ghi `DATABASE_URL`, mật khẩu hoặc chứng chỉ vào Git. Không đưa dữ liệu học sinh vào repository.

## Chuyển dữ liệu SQLite hiện có

`migrate-sqlite.mjs` chuyển tài khoản, lớp, bài đăng, tệp đính kèm, trạng thái đã đọc, đăng ký thông báo và khóa VAPID từ `school.sqlite` sang PostgreSQL. Phiên đăng nhập không được chuyển; người dùng sẽ đăng nhập lại. Migration chỉ chạy khi có cờ xác nhận rõ ràng và chỉ khi các bảng dữ liệu trong PostgreSQL còn rỗng; nếu có lỗi, transaction rollback. Sao lưu database trước, dừng ứng dụng trong lúc chuyển, và đừng chạy lại sau khi đã ghi dữ liệu mới vào PostgreSQL.

Việc này gửi thông tin tài khoản và dữ liệu học sinh lên Aiven. Chỉ chạy khi bạn có quyền và đã quyết định chuyển dữ liệu đó:

```bash
DATABASE_URL="$DATABASE_URL" node migrate-sqlite.mjs school.sqlite --confirm-cloud-transfer
```

Lấy connection string trong Aiven Console và giữ bí mật; không gửi nó trong chat. `sslmode=require` mã hóa kết nối nhưng không xác minh chứng chỉ máy chủ. Để xác minh TLS, tải CA của PostgreSQL từ Aiven và đặt `PGSSLROOTCERT` cùng `PGSSLMODE=verify-full` khi chạy lệnh.

## Triển khai lên Aiven

Liên kết Console bạn gửi là trang **Services** của project `minior-docment`. Aiven Runtime có thể host ứng dụng Node từ GitHub; PostgreSQL là service dữ liệu riêng cần được tạo hoặc chọn trong cùng project.

1. Đưa mã nguồn lên repository GitHub (nên để private); thư mục hiện tại chưa có Git remote. `Dockerfile` đã cấu hình Node 24, port 3000, cài production dependencies và không đóng gói `school.sqlite`, `.env` hay chứng chỉ.
2. Trong project `minior-docment`, tạo/chọn service **PostgreSQL** và đợi trạng thái hoạt động.
3. Mở **Runtime → Deploy application**, kết nối GitHub, chọn repository/branch và deploy ứng dụng theo `Dockerfile` (HTTP port `3000`). Aiven Runtime cần quyền truy cập repository; chưa có remote/ủy quyền GitHub trong môi trường này nên tôi không thể đẩy mã hoặc bấm deploy thay bạn.
4. Trong Runtime app, vào **Connected services → Connect service** và nối PostgreSQL vừa tạo. Runtime sẽ cấp `DATABASE_URL`; không tự tạo biến này trong mã nguồn.
5. Đặt biến `ORIGIN` thành origin HTTPS chính xác Aiven cấp cho ứng dụng, không có dấu `/` cuối; lưu cấu hình và restart/redeploy ứng dụng trước khi đăng nhập. Sau khi deploy, mở URL HTTPS để kiểm tra trang.
6. Nếu cần chuyển `school.sqlite`, làm theo mục trên từ máy an toàn có thể kết nối PostgreSQL Aiven; giữ app dừng đến khi migration hoàn tất. Nếu không chuyển dữ liệu, tạo tài khoản giáo viên trên database mới bằng `DATABASE_URL=... bash teacher.sh` sau khi kết nối database.

Sau khi ứng dụng chạy trên HTTPS, nút “Chia sẻ để cài đặt” dùng URL hiện tại để chia sẻ; phụ huynh có thể thêm trang vào màn hình chính từ trình duyệt. Tệp đính kèm được lưu trong PostgreSQL. Sao lưu PostgreSQL qua Aiven; không dựa vào filesystem của container để lưu dữ liệu.

Phiên hết hạn sau 12 giờ. Tệp đính kèm chỉ được kiểm tra phần mở rộng và kích thước, chưa quét mã độc; giới hạn lưu lượng tại proxy và chỉ dùng dữ liệu giả khi thử nghiệm.
