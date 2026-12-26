# Sổ Liên Lạc

Ứng dụng yêu cầu Node.js 24 trở lên, PostgreSQL và Bash. `npm test` chạy API với PostgreSQL giả lập trong bộ test; không cần thông tin truy cập database.

## Chạy local

1. Cài dependencies bằng `npm ci`.
2. Cấu hình `DATABASE_URL` trỏ tới PostgreSQL rồi chạy `npm start`; máy chủ lắng nghe trên `0.0.0.0` và cổng `PORT` (mặc định `3000`).
3. Tạo quản trị viên đầu tiên bằng `bash admin.sh` và tài khoản giáo viên bằng `bash teacher.sh`; cả hai lệnh dùng kết nối database trong môi trường hiện tại. Mỗi tài khoản nhận một mật khẩu tạm ngẫu nhiên, chỉ hiển thị một lần, và phải đổi ở lần đăng nhập đầu tiên. Quản trị viên có thể tạo giáo viên và tài khoản ban phụ huynh trong mục **Tài khoản**; tài khoản gia đình được tạo từ danh sách học sinh.

Giáo viên có thể ẩn học sinh khỏi danh sách đang hoạt động rồi lọc danh sách **Đã ẩn** để hiện lại; thao tác này không xóa tài khoản, bài đăng hay lịch sử. Phụ huynh đăng nhập có thể tự cập nhật tên hiển thị và thông tin liên hệ tùy chọn trong mục **Tài khoản**; quản trị viên xem được liên hệ, còn giáo viên lớp xem được khi vai trò được cấp quyền **Xem liên hệ gia đình trong lớp**.

Giáo viên và ban phụ huynh có thể đặt hạn hoàn thành tùy chọn cho **Nhắc học tập**. Hạn còn 2 ngày trở xuống được làm nổi bật; bài quá hạn có nhãn riêng. Hạn có thể thay đổi khi chỉnh sửa nội dung.

Giáo viên và ban phụ huynh có thể tạo **Bình chọn** trong lớp; mọi thành viên của đúng lớp được bỏ một phiếu và có thể cập nhật lựa chọn. Các lựa chọn gồm **Đồng ý**, **Từ chối** và **Ý kiến khác**; lựa chọn cuối yêu cầu nhập nội dung tối đa 500 ký tự. Thành viên xem tổng số phiếu; người tạo và người có quyền quản lý bài đăng xem được nội dung ý kiến. Trong danh sách **Học sinh**, giáo viên có nút gửi nhanh nhắc học tập hoặc thông báo điểm riêng tới từng gia đình; thông báo điểm vẫn cần chọn môn và nhập điểm hợp lệ. Nút làm mới hiển thị giờ cập nhật và thông báo rõ khi tải xong.

**Tin nhắn riêng** cho phép giáo viên, gia đình và Ban phụ huynh trao đổi 1–1 với thành viên khác trong cùng lớp; người dùng chỉ đọc được hội thoại có mình tham gia. Danh sách thể hiện tin chưa đọc và khi mở hội thoại sẽ đánh dấu đã đọc; tin nhắn tối đa 2.000 ký tự, không có tệp đính kèm. Lớp lưu trữ chỉ xem lịch sử, không gửi tin mới. **Đơn xin nghỉ** cho phép gia đình gửi ngày bắt đầu/kết thúc và lý do (tối đa 500 ký tự) cho giáo viên lớp; giáo viên duyệt hoặc từ chối, gia đình theo dõi trạng thái. Mỗi đơn chỉ được gửi cho học sinh gắn với tài khoản đang đăng nhập; giáo viên chỉ thấy đơn thuộc lớp mình phụ trách.

Lớp là bản ghi riêng trong bảng `classes`, không còn được tạo như người dùng giả trong `users`. Giáo viên xem và quản lý danh sách lớp mình phụ trách trong mục **Tài khoản**, có thể tạo lớp và đổi tên lớp; quản trị viên có thể tạo lớp, chọn hoặc đổi giáo viên phụ trách. Cập nhật schema tự chuyển liên kết lớp cũ sang cấu trúc mới khi ứng dụng khởi động. Khi nâng cấp database cũ, ứng dụng đổi khóa chính người dùng, lớp, bài đăng, môn học và tiết học sang UUID trong một transaction, đồng thời remap khóa ngoại; ID cũ sẽ thay đổi, vì vậy hãy sao lưu PostgreSQL trước lần deploy đầu tiên có migration này.

Thời khóa biểu được sửa trong popup, chỉ chọn môn đã đăng ký; thời gian bắt đầu/kết thúc không bắt buộc và có thể lưu giáo viên phụ trách từng tiết. Người có quyền quản lý lịch có thể tải thời khóa biểu hiện tại dưới dạng TSV, sửa rồi nhập lại; tệp tối đa 5 MiB, mỗi dòng một tiết, chỉ thêm/cập nhật ô thứ-tiết và từ chối cả tệp nếu có dữ liệu sai. Trên màn hình nhỏ lịch hiển thị theo ngày và từng tiết dạng thẻ; trên màn hình lớn vẫn có bảng tuần. Giáo viên có quyền này mặc định; để ban phụ huynh nhập lịch, quản trị viên bật **Quản lý thời khóa biểu (thêm/sửa/xóa/nhập từ mẫu)** trong quyền theo vai trò. Học sinh/gia đình chỉ xem lịch. Trong **Tài khoản**, chủ lớp có thể lưu trữ/khôi phục lớp; lưu trữ không xóa dữ liệu, phụ huynh vẫn xem được lịch sử và lớp cần được khôi phục trước khi gửi nội dung mới. Phụ huynh nhận push nếu đã cho phép thông báo trên thiết bị.

Các loại tài khoản là **Giáo viên**, **Quản trị**, **Học sinh/Phụ huynh** và **Ban phụ huynh**. Quản trị có toàn quyền; trong **Tài khoản**, quản trị cấu hình quyền theo từng loại tài khoản bằng các quyền chức năng. Ban phụ huynh được gán vào một lớp và mặc định có thể xem lịch/thông báo, tạo thông báo chung; chỉ bật thêm quyền khi cần. Không cấp quyền xem/sửa dữ liệu học sinh nếu không cần thiết.

Đăng nhập sai 6 lần liên tiếp sẽ tạm khóa tài khoản 15 phút; đăng nhập đúng hoặc hết thời gian khóa sẽ xóa bộ đếm. Để tránh dò tài khoản, tên đăng nhập sai, mật khẩu sai và tài khoản đang khóa đều trả thông báo chung. Quản trị viên vẫn có thể khóa thủ công tài khoản trong **Tài khoản → Quản lý người dùng**. Đặt lại mật khẩu cũng xóa khóa tạm và kết thúc các phiên hiện tại; tài khoản được đặt lại phải đổi mật khẩu khi đăng nhập tiếp theo. Tài khoản đã bị khóa vĩnh viễn bởi phiên bản cũ có thể cần quản trị viên mở khóa một lần. Khi API trả lỗi 403, giao diện hiển thị thêm nút **Đăng xuất**.

Trong danh sách tài khoản của giáo viên, trạng thái **Đang đăng nhập/Chưa đăng nhập** phản ánh phiên còn hiệu lực ngay lúc tải danh sách, không phải lịch sử từng đăng nhập; chỉ hiển thị người dùng thuộc lớp giáo viên đang chọn.

Không ghi `DATABASE_URL`, mật khẩu hoặc chứng chỉ vào Git. Mật khẩu tạm chỉ được hiển thị một lần sau khi tạo/cấp lại; hãy gửi qua kênh riêng và không tái sử dụng. Không đưa dữ liệu học sinh vào repository.

## Deploy Render (ứng dụng) + Aiven (database)

Render Free có thể host ứng dụng công khai; dữ liệu tiếp tục nằm trong PostgreSQL Aiven đã thiết lập. Gói miễn phí chỉ áp dụng cho host Render; phí/quota Aiven vẫn áp dụng. Không tạo Neon hoặc chuyển `school.sqlite`/dữ liệu cũ; database mới của ứng dụng cần tài khoản giáo viên mới.

1. Xác nhận PostgreSQL Aiven đang hoạt động và database đích (dự kiến `student`) đã tồn tại. Ứng dụng tự tạo bảng nhưng không tự tạo database. Nếu mật khẩu Aiven từng bị chia sẻ qua chat, hãy đổi mật khẩu trước khi triển khai.
2. Kết nối repository GitHub với Render, tạo **Web Service** từ nhánh `main`, chọn **Docker** và Dockerfile ở thư mục gốc. Dockerfile dùng Node.js 24, lắng nghe `PORT` (mặc định `3000`) và không đóng gói SQLite, `.env` hoặc chứng chỉ.
3. Trong **Environment** của Render, đặt `DATABASE_URL` là connection string Aiven trỏ đúng database và đánh dấu secret. Nếu URL trỏ tới database khác, đặt biến `PGDATABASE` đúng tên database. Giữ TLS được cấu hình trong connection string (`sslmode=require`); ứng dụng xác minh chứng chỉ máy chủ mặc định. Nếu cần CA riêng, thêm CA tin cậy dưới dạng **Secret File** rồi đặt `PGSSLROOTCERT` thành đường dẫn tệp đó; không ghi URL, mật khẩu hoặc chứng chỉ vào Git/README/chat.
4. Deploy để Render cấp domain HTTPS, sau đó đặt `ORIGIN` bằng origin chính xác đó, không có dấu `/` cuối, rồi redeploy/restart.
5. Nếu Aiven có IP allowlist, lấy các dải outbound của service tại Render **Connect → Outbound** và cho phép các CIDR cần thiết trong Aiven. Render chia sẻ các dải outbound theo vùng; chỉ thêm dải phù hợp, không mở `0.0.0.0/0` chỉ để né lỗi kết nối.
6. Trên máy an toàn có Node.js 24+, lấy connection string từ Aiven Console mà không lưu vào shell history, rồi chạy `bash teacher.sh` để tạo giáo viên mới trên đúng database.
7. Mở `https://<domain-render>/healthz` và xác nhận HTTP `200` với `{"status":"ok"}`; sau đó thử đăng nhập/đăng xuất và ghi/đọc một bản ghi giả.

### Connection pool cho Render Free + Aiven Free

`pg.Pool` mặc định giới hạn hai kết nối cho mỗi tiến trình Node.js (`PGPOOL_MAX` có thể đặt từ `1` đến `4`), đóng kết nối nhàn rỗi sau 30 giây và bật TCP keepalive. Khi một client nhàn rỗi phát lỗi, `pg-pool` loại client đó khỏi pool; yêu cầu database tiếp theo sẽ mở client mới. Lệnh đang chạy tại thời điểm mất kết nối vẫn có thể thất bại và không được tự retry mù vì thao tác ghi có thể đã được PostgreSQL thực hiện.

Aiven PostgreSQL Free giới hạn tổng cộng 20 kết nối, trong đó Aiven dành riêng 3–6 kết nối cho vận hành; giới hạn này áp dụng cho toàn bộ ứng dụng, mọi Render service/process, script quản trị và client local cộng lại. Giữ `PGPOOL_MAX=2` cho một Render process và tính thêm các kết nối của service cũ hoặc công cụ đang chạy; đừng tăng pool chỉ để che tình trạng nghẽn. Gói Free không có PgBouncer của Aiven. Xem [giới hạn kết nối PostgreSQL](https://aiven.io/docs/products/postgresql/reference/pg-connection-limits) và [giới hạn Free tier](https://aiven.io/docs/products/postgresql/concepts/pg-free-tier).

Render Free có thể ngủ sau một khoảng không truy cập, khiến lượt mở đầu tiên chậm; filesystem của service là tạm thời. Aiven vẫn tính phí và giới hạn theo gói dịch vụ hiện có. Đây là cấu hình demo/nhu cầu nhỏ, không cam kết SLA; cân nhắc quyền riêng tư, kiểm soát truy cập và sao lưu trước khi dùng dữ liệu học sinh thật.

Khi ứng dụng chạy trên HTTPS, nút “Chia sẻ để cài đặt” dùng URL hiện tại; người nhận có thể mở liên kết và thêm PWA từ trình duyệt. Tệp đính kèm được lưu trong PostgreSQL, không dựa vào filesystem của container.

Request API bị giới hạn tối đa 15 MiB theo số byte; mỗi tệp đính kèm, ảnh OCR, file Excel import và TSV thời khóa biểu bị giới hạn 5 MiB. Trình duyệt và máy chủ kiểm tra phần mở rộng/chữ ký định dạng được hỗ trợ; tệp không được quét mã độc. Phiên đăng nhập hết hạn sau 4 giờ. Giới hạn lưu lượng tại proxy và chỉ dùng dữ liệu giả khi thử nghiệm.

OCR ảnh mặc định tắt, kể cả khi có `OPENAI_API_KEY`. Chỉ bật `OPENAI_ALLOW_IMAGE_UPLOAD=true` sau khi tổ chức đánh giá và cho phép chia sẻ ảnh; khi người dùng xác nhận OCR, nội dung ảnh được gửi tới OpenAI. Không gửi ảnh có dữ liệu cá nhân nếu chưa có căn cứ/đồng ý phù hợp.
