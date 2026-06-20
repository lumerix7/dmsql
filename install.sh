#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/dmsql"
CONFIG_PATH="$CONFIG_DIR/config.yaml"
PACKAGE_NAME="@damengdb/dmsql"
BIN_NAME="dmsql"
AUTO_YES=0

usage() {
  cat <<EOF
Usage: ./install.sh [options]

Options:
  -y, --yes   Install the CLI globally without prompting
  -h, --help  Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--yes)
      AUTO_YES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

cd "$ROOT_DIR"

echo "Installing npm dependencies..."
npm install

INSTALL_GLOBAL="n"
if [[ "$AUTO_YES" -eq 1 ]]; then
  INSTALL_GLOBAL="y"
else
  read -r -n 1 -p "Install $PACKAGE_NAME globally as $BIN_NAME? [y/N] " INSTALL_GLOBAL
  echo
fi

if [[ "$INSTALL_GLOBAL" =~ ^[Yy]$ ]]; then
  # Remove any prior install/link of this package so re-runs are idempotent
  # (avoids "EEXIST: file already exists" on the bin).
  echo "Removing any existing global $PACKAGE_NAME..."
  npm uninstall -g "$PACKAGE_NAME" >/dev/null 2>&1 || true

  # npm pack 会触发 prepack 构建（esbuild 打成单文件 dist/cli.js）。
  # 仅取最后一行作为 tarball 文件名，避免生命周期脚本输出污染（取最后一行兜底）。
  echo "Packing $PACKAGE_NAME for copy-style global install..."
  PACKAGE_TARBALL="$(npm pack --quiet | tail -n1)"

  echo "Installing $PACKAGE_NAME globally as $BIN_NAME..."
  npm install -g "./$PACKAGE_TARBALL"
  rm -f "./$PACKAGE_TARBALL"
else
  echo "Skipped global install. Run './install.sh --yes' later if needed."
fi

echo "Ensuring config directory exists..."
mkdir -p "$CONFIG_DIR"

if [[ ! -f "$CONFIG_PATH" && ! -f "$CONFIG_DIR/config.json" ]]; then
  cp "$ROOT_DIR/config.example.yaml" "$CONFIG_PATH"
  echo "Created $CONFIG_PATH from config.example.yaml"
else
  echo "Config already exists in $CONFIG_DIR"
fi

cat <<EOF

Install complete.

Next:
1. Edit $CONFIG_PATH (host/port/user/database/schema). Password is NOT stored:
   use the DMPASSWORD env var, or pass -W to be prompted at runtime.
2. Test (quote V\$ views with single quotes):
   $BIN_NAME -c 'select * from v\$version'
   $BIN_NAME -c '\dt'
EOF
