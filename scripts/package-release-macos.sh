#!/usr/bin/env bash
# Meridian macOS release packager (run on macOS).
#
# Builds the web UI, meridian-server, Tauri .app / .dmg, stages them with
# README/usage notes and SHA256SUMS.txt, and creates a zip archive.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_ROOT="$REPO_ROOT/dist"
SKIP_INSTALL=0
SKIP_SERVER=0
SKIP_DESKTOP=0
RUN_TESTS=0

usage() {
  cat <<'EOF'
用法: bash scripts/package-release-macos.sh [选项]

选项:
  --skip-install   跳过 pnpm install --frozen-lockfile
  --skip-server    跳过 meridian-server 构建与打包
  --skip-desktop   跳过桌面端 Tauri 构建（.app / .dmg）
  --run-tests      构建前运行 Rust 测试
  --help           显示帮助
EOF
}

for arg in "$@"; do
  case "$arg" in
    --skip-install) SKIP_INSTALL=1 ;;
    --skip-server) SKIP_SERVER=1 ;;
    --skip-desktop) SKIP_DESKTOP=1 ;;
    --run-tests) RUN_TESTS=1 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "未知参数: $arg" >&2; usage; exit 1 ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "此脚本只能在 macOS 上运行（当前系统：$(uname -s)）。" >&2
  exit 1
fi
if [ "$SKIP_SERVER" -eq 1 ] && [ "$SKIP_DESKTOP" -eq 1 ]; then
  echo "--skip-server 与 --skip-desktop 不能同时使用。" >&2
  exit 1
fi
for tool in pnpm cargo node ditto shasum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "找不到构建工具 $tool，请先安装并加入 PATH。" >&2
    exit 1
  fi
done

VERSION="$(node -e "const fs=require('fs');const c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(String(c.version||'0.0.0'))" "$REPO_ROOT/apps/desktop/src-tauri/tauri.conf.json")"
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  arm64) ARCH="arm64" ;;
  x86_64) ARCH="x64" ;;
  *) ARCH="$RAW_ARCH" ;;
esac
PACKAGE_NAME="Meridian-${VERSION}-macos-${ARCH}"
STAGE_DIR="$DIST_ROOT/$PACKAGE_NAME"
ZIP_PATH="$DIST_ROOT/$PACKAGE_NAME.zip"

echo "Meridian macOS release 打包"
echo "  仓库目录 : $REPO_ROOT"
echo "  版本     : $VERSION"
echo "  平台     : macOS $ARCH ($RAW_ARCH)"

cd "$REPO_ROOT"

if [ "$RUN_TESTS" -eq 1 ]; then
  echo ""
  echo "==> 运行 Rust 测试"
  cargo test --workspace --exclude meridian-desktop
  cargo test -p meridian-desktop
fi

if [ "$SKIP_INSTALL" -eq 0 ]; then
  echo ""
  echo "==> 安装前端依赖（pnpm install --frozen-lockfile）"
  pnpm install --frozen-lockfile
fi

echo ""
echo "==> 构建前端（typecheck + vite build）"
pnpm build:web

if [ "$SKIP_DESKTOP" -eq 0 ]; then
  YTDLP="$REPO_ROOT/resources/bin/yt-dlp"
  if [ ! -f "$YTDLP" ]; then
    echo ""
    echo "==> 下载 macOS yt-dlp 资源（resources/bin/yt-dlp）"
    pnpm setup:tools
  fi
  chmod +x "$YTDLP" 2>/dev/null || true
fi

SERVER_BIN="$REPO_ROOT/target/release/meridian-server"
if [ "$SKIP_SERVER" -eq 0 ]; then
  echo ""
  echo "==> 构建服务端 release（meridian-server）"
  cargo build --release -p meridian-server
  if [ ! -f "$SERVER_BIN" ]; then
    echo "找不到服务端 release 产物：$SERVER_BIN" >&2
    exit 1
  fi
fi

APP_PATH="$REPO_ROOT/target/release/bundle/macos/Meridian.app"
DMG_PATH=""
if [ "$SKIP_DESKTOP" -eq 0 ]; then
  echo ""
  echo "==> 构建桌面端 release 与 .app / .dmg（tauri build）"
  pnpm --dir apps/desktop tauri build
  if [ ! -d "$APP_PATH" ]; then
    echo "找不到桌面端应用：$APP_PATH" >&2
    exit 1
  fi
  DMG_DIR="$REPO_ROOT/target/release/bundle/dmg"
  if [ -d "$DMG_DIR" ]; then
    for candidate in "$DMG_DIR"/*.dmg; do
      if [ -f "$candidate" ]; then
        DMG_PATH="$candidate"
      fi
    done
  fi
  if [ -z "$DMG_PATH" ]; then
    echo "警告：未找到 .dmg 安装镜像，仅打包 .app。" >&2
  fi
fi

echo ""
echo "==> 汇集产物到 $STAGE_DIR"
rm -rf "$STAGE_DIR" "$ZIP_PATH"
mkdir -p "$STAGE_DIR"

if [ "$SKIP_DESKTOP" -eq 0 ]; then
  ditto "$APP_PATH" "$STAGE_DIR/Meridian.app"
  if [ -n "$DMG_PATH" ]; then
    cp "$DMG_PATH" "$STAGE_DIR/$(basename "$DMG_PATH")"
  fi
fi
if [ "$SKIP_SERVER" -eq 0 ]; then
  cp "$SERVER_BIN" "$STAGE_DIR/meridian-server"
  chmod +x "$STAGE_DIR/meridian-server"
fi
if [ -f "$REPO_ROOT/resources/bin/yt-dlp" ]; then
  mkdir -p "$STAGE_DIR/resources/bin"
  cp "$REPO_ROOT/resources/bin/yt-dlp" "$STAGE_DIR/resources/bin/yt-dlp"
  chmod +x "$STAGE_DIR/resources/bin/yt-dlp"
fi
if [ -f "$REPO_ROOT/README.md" ]; then
  cp "$REPO_ROOT/README.md" "$STAGE_DIR/README.md"
fi

cat > "$STAGE_DIR/使用说明.txt" <<EOF
Meridian $VERSION · macOS $ARCH 发布包
==================================================

桌面端：
  1. 打开 Meridian.app（可拖入「应用程序」）；或挂载 .dmg 后拖入。
  2. 首次打开若被 Gatekeeper 拦截（未签名/未公证构建），请右键 → 打开，
     或在终端执行：xattr -dr com.apple.quarantine /Applications/Meridian.app
  3. 默认共享目录为 文档/Meridian Space；可在「设置与系统 → 共享空间」更改，
     并可在「远程可访问路径」中添加其他网络环境可访问的本机文件夹。
  4. 本机可访问全部路径：文件页点击路径面包屑中的「位置」即可浏览磁盘与个人目录。
  5. 局域网共享在「共享空间」开启，在「授权设备」中一设备一令牌、扫码配对。

服务端（Web / 局域网共享）：
  ./meridian-server --root "/Users/你的用户名/Meridian Space" --data-dir "/Users/你的用户名/Library/Application Support/meridian-data"

  局域网访问（强烈建议设置访问令牌）：
  ./meridian-server --root "/你的共享目录" --data-dir "/你的数据目录" --host 0.0.0.0 --port 9001 --token "请换成一串足够长的随机令牌"

  - 数据目录必须位于共享目录之外；不存在的下载子目录会在下载时按需创建。
  - 本机（loopback）访问可浏览全部路径；其他网络环境仅能访问主共享目录与设置中配置的远程路径。
  - resources/bin/yt-dlp 随包附带；ffmpeg / ffprobe 请通过 Homebrew 安装（brew install ffmpeg），
    应用会自动探测 /opt/homebrew/bin、/usr/local/bin 与 PATH 中的工具。
  - 桌面端「设置 → 媒体工具」可检测三方工具版本；缺失的 yt-dlp 可一键下载到数据目录 tools/bin。
  - 可选备用解析引擎：Lux（brew install lux）与 You-Get（pip install you-get）安装后会在 yt-dlp 解析失败时自动回退。
  - 解析规则扩展：将插件包（根目录含 yt_dlp_plugins 的 .zip/.whl/.egg）直接放入数据目录 yt-dlp-plugins，或放入包含 yt_dlp_plugins 子目录的插件文件夹（设置页可打开该目录）后重新检测即可加载；插件以本机权限执行，请只安装可信来源。
  - 图片图集（多文件）下载暂不在当前单文件队列模型内。
  - 剪贴板：桌面端约每秒自动记录本机剪贴板文本/链接（设置中可关闭）；顶栏剪贴板按钮打开快速面板；开启「共享剪贴板」后其他授权设备可读写共享条目，详情见设置与系统 → 剪贴板。
  - 文件增删改：共享空间与已配置共享路径内可在文件页上传文件、新建文件夹/文本、编辑文本、重命名与删除（共享根本身与共享根之外保持只读）；资料库右上角「扫描目录」可递归索引共享目录文件并按视频/图片/音频/其他展示。
EOF

if [ -f "$STAGE_DIR/Meridian.app/Contents/MacOS/meridian-desktop" ]; then
  echo "  Meridian.app 已包含桌面端二进制。"
fi

echo ""
echo "==> 生成 SHA256SUMS.txt"
(
  cd "$STAGE_DIR"
  find . -type f ! -name 'SHA256SUMS.txt' | LC_ALL=C sort | while IFS= read -r file; do
    relative="${file#./}"
    shasum -a 256 "$relative"
  done
) > "$STAGE_DIR/SHA256SUMS.txt"

echo ""
echo "==> 生成 zip 压缩包"
ditto -c -k --keepParent "$STAGE_DIR" "$ZIP_PATH"

SIZE_MB="$(du -sm "$ZIP_PATH" | awk '{print $1}')"
echo ""
echo "打包完成："
echo "  目录：$STAGE_DIR"
echo "  压缩包：$ZIP_PATH（${SIZE_MB} MiB）"
if [ -d "$STAGE_DIR/Meridian.app" ]; then
  echo "  - Meridian.app"
fi
if [ -n "$DMG_PATH" ]; then
  echo "  - $(basename "$DMG_PATH")"
fi
if [ -f "$STAGE_DIR/meridian-server" ]; then
  echo "  - meridian-server"
fi
echo "  - README.md / 使用说明.txt / SHA256SUMS.txt"
