#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:/usr/bin:$PATH"

REPO_URL="${OBS_COMPANION_REPO:-https://github.com/Lminta/ObsCompanion.git}"
INSTALL_DIR="${OBS_COMPANION_DIR:-$HOME/.local/share/obs-companion}"

echo "✦ Installing ObsCompanion into $INSTALL_DIR..."

install_pkg() {
  local pkg="$1"
  if [ "$(id -u)" -eq 0 ]; then
    if command -v pacman >/dev/null 2>&1; then
      pacman -Sy --noconfirm --needed "$pkg"
    elif command -v apt-get >/dev/null 2>&1; then
      apt-get update && apt-get install -y "$pkg"
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y "$pkg"
    else
      return 1
    fi
  else
    if command -v pacman >/dev/null 2>&1; then
      sudo pacman -Sy --noconfirm --needed "$pkg"
    elif command -v apt-get >/dev/null 2>&1; then
      sudo apt-get update && sudo apt-get install -y "$pkg"
    elif command -v dnf >/dev/null 2>&1; then
      sudo dnf install -y "$pkg"
    else
      return 1
    fi
  fi
}

# Auto-install missing prerequisites (works on both desktop Linux and Omalauncher Arch proot!)
if ! command -v git >/dev/null 2>&1; then
  echo "→ Installing git..."
  install_pkg git
fi
if ! command -v node >/dev/null 2>&1; then
  echo "→ Installing nodejs..."
  install_pkg nodejs
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "→ Installing npm..."
  install_pkg npm
fi
if ! command -v rclone >/dev/null 2>&1; then
  echo "→ Installing rclone (for 1-click Google Drive login)..."
  install_pkg rclone || echo "Warning: could not auto-install rclone; you can install it from the setup window."
fi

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
