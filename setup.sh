#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:/usr/bin:$PATH"
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

ensure_rclone() {
  if command -v rclone >/dev/null 2>&1; then
    return 0
  fi
  echo "[ObsCompanion] rclone not found — installing automatically for Google Drive sync..."
  if [ "$(id -u)" -eq 0 ]; then
    if command -v pacman >/dev/null 2>&1; then
      pacman -Sy --noconfirm --needed rclone || true
    elif command -v apt-get >/dev/null 2>&1; then
      apt-get update && apt-get install -y rclone || true
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y rclone || true
    fi
  else
    if command -v pacman >/dev/null 2>&1; then
      sudo pacman -Sy --noconfirm --needed rclone || true
    elif command -v apt-get >/dev/null 2>&1; then
      sudo apt-get update && sudo apt-get install -y rclone || true
    elif command -v dnf >/dev/null 2>&1; then
      sudo dnf install -y rclone || true
    fi
  fi
}

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22+ is required. Install Node.js and re-run ./setup.sh"
  exit 1
fi

# Auto-check & install rclone when running interactively (can be skipped with OBS_SKIP_RCLONE=1)
if [ "${OBS_SKIP_RCLONE:-0}" != "1" ]; then
  ensure_rclone
fi

if [ ! -f "$ROOT_DIR/packages/worker/dist/cli.js" ] || [ ! -f "$ROOT_DIR/packages/plugin/main.js" ]; then
  echo "[ObsCompanion] Building project (first run)..."
  npm install --no-audit --no-fund
  npm run build
fi

exec node "$ROOT_DIR/packages/worker/dist/cli.js" setup "$@"
