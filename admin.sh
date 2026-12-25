#!/bin/bash
set -eu
read -rp "Tên đăng nhập quản trị: " login
read -rp "Tên hiển thị: " name
node server.mjs admin "$login" "$name"
echo "Mật khẩu ban đầu: 123456aA@ — quản trị phải đổi mật khẩu ở lần đăng nhập đầu tiên."