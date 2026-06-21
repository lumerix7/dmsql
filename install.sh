#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/dmsql"
CONFIG_PATH="$CONFIG_DIR/config.yaml"
PACKAGE_NAME="@damengdb/dmsql"
BIN_NAME="dmsql"
# 同包多 bin: dmsql (主程序) + dmdump (逻辑导出) ; npm i -g 按 package.json bin 各 key 自动建软链.
DUMP_BIN_NAME="dmdump"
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

# 无 -y/--yes 时, 在所有步骤之前一次性确认; 拒绝则什么都不做.
if [[ "$AUTO_YES" -ne 1 ]]; then
  cat <<EOF
This will:
  - npm install dependencies
  - npm pack + npm install -g $PACKAGE_NAME (global '$BIN_NAME' and '$DUMP_BIN_NAME' commands)
  - create $CONFIG_PATH (if absent)
EOF
  read -r -n 1 -p "Proceed? [y/N] " ANSWER
  echo
  if [[ ! "$ANSWER" =~ ^[Yy]$ ]]; then
    echo "Aborted."
    exit 0
  fi
fi

cd "$ROOT_DIR"

echo "Installing npm dependencies..."
npm install

# 质量门: 打包/安装前先 typecheck + test, 失败即停 (set -e) , 不把坏代码装到全局.
echo "Type-checking (tsc --noEmit)..."
npm run typecheck
echo "Running tests (vitest)..."
npm test

# Remove any prior install/link of this package so re-runs are idempotent
# (avoids "EEXIST: file already exists" on the bin).
echo "Removing any existing global $PACKAGE_NAME..."
npm uninstall -g "$PACKAGE_NAME" >/dev/null 2>&1 || true

# npm pack 会触发 prepack 构建 (esbuild 打成单文件 dist/cli.js) .
# 仅取最后一行作为 tarball 文件名, 避免生命周期脚本输出污染 (取最后一行兜底) .
echo "Packing $PACKAGE_NAME for copy-style global install..."
PACKAGE_TARBALL="$(npm pack --quiet | tail -n1)"

echo "Installing $PACKAGE_NAME globally as $BIN_NAME + $DUMP_BIN_NAME..."
npm install -g "./$PACKAGE_TARBALL"
rm -f "./$PACKAGE_TARBALL"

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
1. Edit $CONFIG_PATH (host/port/user/schema). Password is NOT stored:
   use the DMPASSWORD env var, or pass -W to be prompted at runtime.
2. List configured services, then test one by name (quote V\$ views with single quotes):
   $BIN_NAME --list-services
   $BIN_NAME --service <service-name> -c 'select * from v\$version'
   $BIN_NAME --service <service-name> -c '\dt'
3. Dump a table (or schema) to a replayable .sql, then replay with $BIN_NAME -f:
   $DUMP_BIN_NAME --service <service-name> -t <table> -f backup.sql
   $BIN_NAME --service <other-service> -f backup.sql
EOF
