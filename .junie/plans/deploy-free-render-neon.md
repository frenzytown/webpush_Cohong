---
sessionId: session-261225-144139-13gg
---

# Requirements

### Mục tiêu
Hoàn thiện trang hướng dẫn cài đặt Sổ Liên Lạc, sau đó tạo Render Web Service mới để dùng URL HTTPS mong muốn `https://so-lien-lac-7a4.onrender.com` (nếu slug còn trống), tiếp tục dùng PostgreSQL Aiven hiện có.

### Phạm vi
- Hướng dẫn thao tác theo từng màn hình của Render Dashboard; người dùng thực hiện các thao tác cần đăng nhập hoặc xác nhận quyền truy cập.
- Trang hướng dẫn cài đặt phải phản ánh tính năng PWA, cách đăng nhập và hướng dẫn riêng cho Android, iPhone/iPad và máy tính; link ứng dụng lấy từ origin hiện tại, không hard-code URL cũ.
- Giữ database Aiven hiện có; không tạo Neon, không chuyển `school.sqlite` hay dữ liệu giữa database.
- Không xóa service Render cũ cho đến khi service mới được deploy và xác minh.
- Không yêu cầu người dùng gửi mật khẩu, `DATABASE_URL`, token hoặc dữ liệu học sinh qua chat.

### Điều kiện và giới hạn
- Render không cho đổi slug `onrender.com` của service đã tạo chỉ bằng đổi tên service; yêu cầu URL mới cần tạo service khác với tên `so-lien-lac-7a4`. Slug có thể không khả dụng hoặc Render có thể cấp tên khác.
- Thay đổi mã nguồn cần được xem xét, kiểm thử và push lên `origin/main`; người dùng đã chọn tự push, không gửi credentials qua chat.
- Môi trường có Node.js 24.24.0 và `npm test` đã đạt trong lượt gần đây.
- Render Free có thể ngủ khi không có truy cập và filesystem của service là tạm thời; Aiven không được miễn phí theo gói Render và billing/quota Aiven vẫn áp dụng.
- Chỉ dùng dữ liệu thử cho bước kiểm tra; đánh giá quyền riêng tư, phân quyền và sao lưu trước khi dùng dữ liệu học sinh thật.

# Technical Design

### Hiện trạng và cách cấu hình
- `Dockerfile` dùng Node.js 24, cài production dependencies, chạy `npm start` và mặc định lắng nghe `0.0.0.0:3000`; Render cần tạo Web Service dạng Docker từ thư mục gốc.
- `.dockerignore` loại `.env`, chứng chỉ `*.pem`, `*.sqlite*` và thư mục phụ trợ khỏi image; không cần lưu database trên ổ đĩa Render.
- `server.mjs` dùng `PORT`, cung cấp `/healthz` bằng một truy vấn PostgreSQL, chỉ chấp nhận `ORIGIN` đã cấu hình cho request có Origin và bật cookie `Secure` khi `ORIGIN` là HTTPS.
- `database.mjs` nhận `DATABASE_URL`, hỗ trợ TLS và override bằng các biến `PG*`; pool mặc định giới hạn 2 kết nối mỗi tiến trình (`PGPOOL_MAX` từ 1–4), đóng kết nối idle sau 30 giây, bật TCP keepalive và để `pg-pool` thay client idle lỗi ở lần truy vấn kế tiếp. Schema được khởi tạo khi app khởi động nhưng database phải được tạo sẵn ở Aiven.
- `README.md` đã có quy trình Render + Aiven; `teacher.sh` tạo tài khoản giáo viên trên database mà biến môi trường hiện tại trỏ tới.
- Trang hướng dẫn cài đặt sẽ được phục vụ tại `/huong-dan-cai-dat`, dùng URL hiện tại để mở ứng dụng và có thể truy cập từ màn hình đăng nhập.

### Quyết định và luồng
Dùng một Render Web Service mới từ GitHub `main` với Dockerfile tại thư mục gốc để nhận URL mong muốn nếu slug còn trống; giữ service cũ đến khi xác minh xong. Lưu connection string Aiven vào Environment dưới dạng secret `DATABASE_URL`, không commit hoặc gửi trong chat. Đặt `ORIGIN` chính xác theo URL thực tế Render cấp (không có `/` cuối), rồi redeploy. Nếu Aiven giới hạn IP nguồn, chỉ cho phép outbound CIDR thích hợp của Render. Không chạy `migrate-sqlite.mjs`.

```mermaid
graph LR
GitHub --> Render
Browser --> Render
Render --> AivenPostgreSQL
```

# Testing

### Kiểm tra trước và sau deploy
- Trước deploy, chạy `npm test` bằng Node.js 24+ và đảm bảo thay đổi được xác nhận, không đẩy database hoặc secrets lên Git.
- Bộ test xác nhận giới hạn, timeout idle, keepalive, listener lỗi idle và từ chối giá trị `PGPOOL_MAX` ngoài phạm vi; không retry tự động các thao tác đang chạy khi mất kết nối.
- Trong Render, xác nhận build Docker và log khởi động thành công; nếu kết nối DB lỗi, kiểm tra `DATABASE_URL`, tên database, TLS và allowlist Aiven mà không đưa URL/mật khẩu vào chat.
- Mở URL HTTPS mới, xác nhận trang, `/huong-dan-cai-dat`, tài nguyên PWA và manifest tải được; gọi `/healthz` và xác nhận HTTP `200` cùng `{"status":"ok"}`.
- Tạo tài khoản giáo viên mới qua `teacher.sh` với kết nối an toàn tới đúng Aiven database, rồi thử đăng nhập/đăng xuất và tạo/đọc lại bản ghi giả.
- Xác nhận dữ liệu còn sau lần restart/redeploy; ghi nhớ Render Free có thể cold-start, còn billing/quota Aiven vẫn áp dụng.

# Delivery Steps

### ✓ Step 1: Tạo và kiểm tra trang hướng dẫn cài đặt
Mã nguồn có trang hướng dẫn đúng sản phẩm, được kiểm thử và sẵn sàng cho người dùng push lên `origin/main`.
- Tạo `/huong-dan-cai-dat` với nội dung PWA đúng dự án, hướng dẫn Android/iPhone/iPad/máy tính, và liên kết mở app dựa trên origin hiện tại.
- Thêm liên kết tới hướng dẫn từ màn hình đăng nhập và kiểm thử route, tài nguyên/style, cùng các hướng dẫn chính bằng `npm test` trên Node.js 24+.
- Rà soát để không commit `school.sqlite`, `.env`, chứng chỉ hoặc secrets; người dùng tự push mã đã xác nhận lên `origin/main`.

### * Step 2: Tạo Render Web Service mới cho URL mong muốn
Một service mới build từ `main` và có URL Render mới; service hiện tại vẫn được giữ lại.
- Sau khi mã mới đã có trên GitHub `main`, chọn **New + → Web Service**, kết nối repository `frenzytown/webpush_Cohong` và branch `main`.
- Đặt tên service `so-lien-lac-7a4` nếu khả dụng, chọn **Docker**, root directory để trống và Dockerfile path `./Dockerfile`.
- Chờ Render cấp URL thật. Nếu slug đã được dùng hoặc khác yêu cầu, dùng URL được cấp thực tế trong `ORIGIN` và hướng dẫn chia sẻ.

###   Step 3: Cấu hình kết nối Aiven và origin HTTPS cho service mới
Service mới khởi chạy với secret kết nối tới đúng PostgreSQL Aiven và chỉ chấp nhận origin public thực tế.
- Xác nhận PostgreSQL Aiven đang hoạt động và database đích (dự kiến `student`) tồn tại; đổi mật khẩu nếu thông tin cũ từng bị lộ.
- Trong Render **Environment**, thêm `DATABASE_URL` làm secret với connection string Aiven trỏ tới database đích và giữ cấu hình TLS; chỉ đặt `PGDATABASE` riêng nếu URL chưa trỏ đúng database.
- Giữ `PGPOOL_MAX=2` cho mỗi tiến trình Render Free; tính tổng kết nối của mọi service/process và công cụ cục bộ so với giới hạn Aiven Free là 20 (một phần được dành cho vận hành).
- Đặt `ORIGIN` bằng URL HTTPS thực tế của service mới, không có dấu `/` cuối, rồi lưu và deploy lại.
- Nếu Aiven bật IP allowlist, dùng outbound CIDR hiển thị trong phần Connect/Outbound của service Render và chỉ cho phép các dải cần thiết.

###   Step 4: Tạo tài khoản và xác minh ứng dụng public
Người dùng mở được ứng dụng HTTPS, đăng nhập bằng giáo viên mới và dữ liệu thử được lưu ở Aiven.
- Chạy `teacher.sh` trong môi trường an toàn với Node.js 24+ và cấu hình trỏ đúng database Aiven; không sử dụng hoặc chuyển dữ liệu SQLite cũ.
- Kiểm tra trang chính, `/huong-dan-cai-dat`, `/healthz`, đăng nhập/đăng xuất, và một thao tác ghi/đọc dữ liệu giả; xem Render logs nếu có lỗi.
- Chia sẻ URL HTTPS thực tế sau khi xác minh; thông báo rõ khả năng cold-start của Render Free và phí/quota của Aiven.