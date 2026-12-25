#!/bin/bash
set -eu
read -rp "Tên đăng nhập giáo viên: " login
read -rp "Lớp · Trường · Giáo viên: " room
node server.mjs teacher "$login" "$room"
echo "Mật khẩu ban đầu: 123456aA@ — giáo viên phải đổi mật khẩu ở lần đăng nhập đầu tiên."
