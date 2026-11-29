#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:/usr/bin:$PATH"
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22+ is required. Install Node.js and re-run ./setup.sh"
  exit 1
fi

if [ ! -f "$ROOT_DIR/packages/worker/dist/cli.js" ] || [ ! -f "$ROOT_DIR/packages/plugin/main.js" ]; then
  echo "[ObsCompanion] Building project (first run)..."
  npm install --no-audit --no-fund
  npm run build
fi

exec node "$ROOT_DIR/packages/worker/dist/cli.js" setup "$@"
