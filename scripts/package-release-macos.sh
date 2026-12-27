#!/usr/bin/env bash
set -euo pipefail
if [[ "$(uname -s)" != Darwin && "${1:-}" != --help && "${1:-}" != -h ]]; then
  echo "请在 macOS 上运行此脚本。" >&2
  exit 1
fi
exec node "$(dirname "$0")/package-release.mjs" "$@"
