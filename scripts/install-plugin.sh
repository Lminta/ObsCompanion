#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <path-to-obsidian-vault>"
  exit 1
fi

VAULT_PATH="$1"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PLUGIN_DIR="$VAULT_PATH/.obsidian/plugins/obs-companion"

mkdir -p "$PLUGIN_DIR"
cp "$ROOT_DIR/packages/plugin/manifest.json" "$PLUGIN_DIR/manifest.json"
cp "$ROOT_DIR/packages/plugin/main.js" "$PLUGIN_DIR/main.js"
cp "$ROOT_DIR/packages/plugin/styles.css" "$PLUGIN_DIR/styles.css"

echo "Installed ObsCompanion plugin into: $PLUGIN_DIR"
echo "Reload Obsidian and enable 'ObsCompanion' in Settings -> Community Plugins."
