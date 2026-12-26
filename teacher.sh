#!/bin/bash
set -eu
read -rp "Tên đăng nhập giáo viên: " login
read -rp "Lớp · Trường · Giáo viên: " room
node server.mjs teacher "$login" "$room"
