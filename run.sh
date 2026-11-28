#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi
# 默认绑定 0.0.0.0，方便同一局域网的其他成员访问；只在本机使用时传 --host 127.0.0.1
exec python3 app.py --host "${HOST:-0.0.0.0}" "$@"
