---
sessionId: session-261225-144139-13gg
---

# Requirements

### Mục tiêu
Hướng dẫn triển khai Sổ Liên Lạc lên Render để mọi người truy cập bằng URL HTTPS, tiếp tục dùng PostgreSQL Aiven hiện có.

### Phạm vi
- Hướng dẫn thao tác theo từng màn hình của Render Dashboard; người dùng thực hiện các thao tác cần đăng nhập hoặc xác nhận quyền truy cập.
- Giữ database Aiven hiện có; không tạo Neon, không chuyển `school.sqlite` hay dữ liệu giữa database.
- Không yêu cầu người dùng gửi mật khẩu, `DATABASE_URL`, token hoặc dữ liệu học sinh qua chat.

### Điều kiện và giới hạn
- Trước khi Render có thể deploy, thay đổi mã nguồn cần được xem xét, kiểm thử và push lên `origin/main`. Hiện working tree còn thay đổi ở `README.md`, `database.mjs`, `test.mjs`; push dry-run bị chặn do thiếu GitHub authentication.
- Kiểm thử chưa chạy được trong môi trường hiện tại: Node đang là `20.20.2`, thiếu `node:sqlite`, và Node 24 không có ở đường dẫn nvm đã kiểm tra.
- Render Free có thể ngủ khi không có truy cập và filesystem của service là tạm thời; Aiven không được miễn phí theo gói Render và billing/quota Aiven vẫn áp dụng.
- Chỉ dùng dữ liệu thử cho bước kiểm tra; đánh giá quyền riêng tư, phân quyền và sao lưu trước khi dùng dữ liệu học sinh thật.

# Technical Design

### Hiện trạng và cách cấu hình
- `Dockerfile` dùng Node.js 24, cài production dependencies, chạy `npm start` và mặc định lắng nghe `0.0.0.0:3000`; Render cần tạo Web Service dạng Docker từ thư mục gốc.
- `.dockerignore` loại `.env`, chứng chỉ `*.pem`, `*.sqlite*` và thư mục phụ trợ khỏi image; không cần lưu database trên ổ đĩa Render.
- `server.mjs` dùng `PORT`, cung cấp `/healthz` bằng một truy vấn PostgreSQL, chỉ chấp nhận `ORIGIN` đã cấu hình cho request có Origin và bật cookie `Secure` khi `ORIGIN` là HTTPS.
- `database.mjs` nhận `DATABASE_URL`, hỗ trợ TLS và override bằng các biến `PG*`; khi app khởi động, schema được khởi tạo nhưng database phải được tạo sẵn ở Aiven.
- `README.md` đã có quy trình Render + Aiven; `teacher.sh` tạo tài khoản giáo viên trên database mà biến môi trường hiện tại trỏ tới.

### Quyết định và luồng
Dùng Render Web Service từ GitHub `main` với Dockerfile tại thư mục gốc; lưu connection string Aiven vào Environment của Render dưới dạng secret `DATABASE_URL`, không commit hoặc gửi trong chat. Sau khi Render cấp URL HTTPS, đặt `ORIGIN` bằng origin chính xác (không có `/` cuối), rồi redeploy. Nếu Aiven giới hạn IP nguồn, cho phép outbound CIDR thích hợp của Render thay vì mở truy cập toàn mạng. Không chạy `migrate-sqlite.mjs`.

```mermaid
graph LR
GitHub --> Render
Browser --> Render
Render --> AivenPostgreSQL
```

# Testing

### Kiểm tra trước và sau deploy
- Trước deploy, chạy `npm test` bằng Node.js 24+ và đảm bảo thay đổi được xác nhận, không đẩy database hoặc secrets lên Git.
- Trong Render, xác nhận build Docker và log khởi động thành công; nếu kết nối DB lỗi, kiểm tra `DATABASE_URL`, tên database, TLS và allowlist Aiven mà không đưa URL/mật khẩu vào chat.
- Mở domain HTTPS, xác nhận trang và tài nguyên PWA tải được; gọi `/healthz` và xác nhận HTTP `200` cùng `{"status":"ok"}`.
- Tạo tài khoản giáo viên mới qua `teacher.sh` với kết nối an toàn tới đúng Aiven database, rồi thử đăng nhập/đăng xuất và tạo/đọc lại bản ghi giả.
- Xác nhận dữ liệu còn sau lần restart/redeploy; ghi nhớ Render Free có thể cold-start, còn billing/quota Aiven vẫn áp dụng.

# Delivery Steps

### ✓ Step 1: Chuẩn bị và xuất bản mã nguồn lên GitHub
Nhánh `main` có phiên bản đã được xác nhận để Render lấy làm nguồn deploy.
- Rà soát thay đổi hiện có trong `README.md`, `database.mjs` và `test.mjs`; chỉ đưa lên các thay đổi người dùng chấp thuận.
- Dùng Node.js 24+ để chạy `npm test` và kiểm tra cấu hình Docker; hiện môi trường chưa có Node 24 khả dụng và chưa có GitHub credentials.
- Người dùng push phiên bản đã xác nhận lên `origin/main` sau khi đăng nhập GitHub cục bộ; không đưa `school.sqlite`, `.env`, chứng chỉ hoặc secrets vào Git.

### ✓ Step 2: Tạo Render Web Service từ repository
Render có một Web Service dùng Dockerfile ở thư mục gốc và bắt đầu build từ `main`.
- Trong Render Dashboard, chọn **New + → Web Service**, kết nối repository `frenzytown/webpush_Cohong` và chọn nhánh `main`.
- Chọn **Docker** làm runtime, đặt Dockerfile path là `./Dockerfile` và root directory là thư mục gốc; để container sử dụng lệnh mặc định từ Dockerfile và port `3000`.
- Chờ build/deploy hoàn tất để Render cấp domain HTTPS; chưa công khai thông tin bí mật khi thao tác.

### * Step 3: Cấu hình kết nối Aiven và origin HTTPS
Render khởi chạy ứng dụng với secret kết nối tới đúng PostgreSQL Aiven và origin public được cho phép.
- Xác nhận PostgreSQL Aiven đang hoạt động và database đích (dự kiến `student`) tồn tại; đổi mật khẩu nếu thông tin cũ từng bị lộ.
- Trong Render **Environment**, thêm `DATABASE_URL` làm secret với connection string Aiven trỏ tới database đích và giữ cấu hình TLS; chỉ đặt `PGDATABASE` riêng nếu URL chưa trỏ đúng database.
- Đặt `ORIGIN` bằng domain HTTPS do Render cấp, không có dấu `/` cuối, rồi lưu và deploy lại.
- Nếu Aiven bật IP allowlist, dùng outbound CIDR hiển thị trong phần Connect/Outbound của service Render và chỉ cho phép các dải cần thiết.

###   Step 4: Tạo tài khoản và xác minh ứng dụng public
Người dùng mở được ứng dụng HTTPS, đăng nhập bằng giáo viên mới và dữ liệu thử được lưu ở Aiven.
- Chạy `teacher.sh` trong môi trường an toàn với Node.js 24+ và cấu hình trỏ đúng database Aiven; không sử dụng hoặc chuyển dữ liệu SQLite cũ.
- Kiểm tra trang, `/healthz`, đăng nhập/đăng xuất, và một thao tác ghi/đọc dữ liệu giả; xem Render logs nếu có lỗi.
- Chia sẻ URL HTTPS sau khi xác minh; thông báo rõ khả năng cold-start của Render Free và phí/quota của Aiven.