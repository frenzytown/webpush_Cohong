#!/bin/bash
set -eu
read -rp "Tên đăng nhập giáo viên: " login
read -rp "Lớp · Trường · Giáo viên: " room
read -rsp "Mật khẩu (10–128 ký tự): " PASSWORD
echo
read -rsp "Nhập lại mật khẩu: " repeat
echo
[[ "$PASSWORD" == "$repeat" ]] || { echo "Mật khẩu không khớp"; exit 1; }
export PASSWORD
node server.mjs teacher "$login" "$room"
echo "Đã tạo tài khoản giáo viên."
