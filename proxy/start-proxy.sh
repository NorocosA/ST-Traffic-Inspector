#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
echo "Starting ST-Traffic-Inspector Local HTTP Reverse Proxy..."
echo "[TIP] Pass --lan to allow phone / LAN access (Luker / TauriTavern / Mobile ST)."
exec node server.mjs "$@"
