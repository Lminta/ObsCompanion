#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:/usr/bin:$PATH"

REPO_URL="${OBS_COMPANION_REPO:-https://github.com/Lminta/ObsCompanion.git}"
INSTALL_DIR="${OBS_COMPANION_DIR:-$HOME/.local/share/obs-companion}"

echo "✦ Installing ObsCompanion into $INSTALL_DIR..."

for dep in git node npm; do
  if ! command -v "$dep" >/dev/null 2>&1; then
    echo "Error: '$dep' is required. Please install it first."
    exit 1
  fi
done

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "→ Updating existing installation..."
  git -C "$INSTALL_DIR" pull --ff-only
else
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"
chmod +x setup.sh scripts/install-plugin.sh

echo "→ Installing dependencies and building..."
npm install --no-audit --no-fund
npm run build

echo "→ Launching ObsCompanion setup window..."
exec "$INSTALL_DIR/setup.sh"
