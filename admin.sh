#!/bin/bash
set -eu
read -rp "Tên đăng nhập quản trị: " login
read -rp "Tên hiển thị: " name
node server.mjs admin "$login" "$name"