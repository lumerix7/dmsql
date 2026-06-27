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
  - install bash completion to \${XDG_DATA_HOME:-\$HOME/.local/share}/bash-completion/completions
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

# Bash 补全: 落地到用户级 XDG 补全目录 (无需 sudo; bash-completion 按命令名惰性加载).
# 用本仓库刚构建的 dist/cli.js 生成, 不依赖全局 PATH; best-effort, 失败不阻断安装.
echo "Installing bash completion..."
COMPLETION_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions"
mkdir -p "$COMPLETION_DIR"
if node "$ROOT_DIR/dist/cli.js" --completion bash > "$COMPLETION_DIR/$BIN_NAME" 2>/dev/null; then
  echo "Wrote $COMPLETION_DIR/$BIN_NAME (open a new shell, or: source <($BIN_NAME --completion bash))"
else
  rm -f "$COMPLETION_DIR/$BIN_NAME"
  echo "Note: skipped bash completion (could not generate); enable later with: source <($BIN_NAME --completion bash)" >&2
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
1. Edit $CONFIG_PATH (host/port/user/schema). Password is NOT stored:
   use the DMPASSWORD env var, or pass -W to be prompted at runtime.
2. List configured services, then test one by name (quote V\$ views with single quotes):
   $BIN_NAME --list-services
   $BIN_NAME --service <service-name> -c 'select * from v\$version'
   $BIN_NAME --service <service-name> -c '\dt'
3. Dump a table (or schema) to a replayable .sql, then replay with $BIN_NAME -f:
   $DUMP_BIN_NAME --service <service-name> -t <table> -f backup.sql
   $BIN_NAME --service <sample-service> -f backup.sql
4. Bash completion is installed; open a new shell, then try:
   $BIN_NAME --service <TAB>     (completes configured service names)
EOF
