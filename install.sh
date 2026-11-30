#!/usr/bin/env bash
set -euo pipefail

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_DIR="${HOME}/.gemini/config/plugins"
TARGET="${PLUGINS_DIR}/agy-model-cost"

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "-u" ]]; then
  if [[ -e "$TARGET" || -L "$TARGET" ]]; then
    rm -rf "$TARGET"
    echo "Removed $TARGET"
  else
    echo "Not installed at $TARGET"
  fi
  exit 0
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: Node.js and npm are required. Please install Node.js first." >&2
  exit 1
fi

if [[ ! -d "$PLUGIN_ROOT/node_modules" ]]; then
  echo "Installing dependencies..."
  if [[ -f "$PLUGIN_ROOT/package-lock.json" ]]; then
    npm --prefix "$PLUGIN_ROOT" ci
  else
    npm --prefix "$PLUGIN_ROOT" install
  fi
fi

if [[ ! -f "$PLUGIN_ROOT/dist/index.html" ]]; then
  echo "Building MCP App UI..."
  npm --prefix "$PLUGIN_ROOT" run build:ui
fi

mkdir -p "$PLUGINS_DIR"
rm -rf "$TARGET"
mkdir -p "$TARGET"

if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete \
    --exclude '.git' \
    --exclude 'ui' \
    --exclude 'test' \
    --exclude 'tmp' \
    "$PLUGIN_ROOT/" "$TARGET/"
else
  cp -R "$PLUGIN_ROOT/." "$TARGET/"
  rm -rf "$TARGET/.git" "$TARGET/ui" "$TARGET/test" "$TARGET/tmp"
fi

echo "Installed agy-model-cost -> $TARGET"
