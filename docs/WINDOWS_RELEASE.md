# Windows 发布与验收

## 发布目录

- 双击 `scripts/package-release.cmd` 或从终端运行 `pnpm package:release`。先选预设或最后一项“自定义组合”，再选择便携版、安装包、独立服务端或多个产物。选择完成后可核对清单、重选或退出。用 `pnpm package:release --interactive --dry-run` 只预览。
- 自动化构建直接传参。用 `--list` 查看预设，`--preset all` 生成全功能集成桌面版，`--features files,books,videos --targets server` 只构建文件、书架和视频服务。预设默认生成便携版，原有的无终端无参调用仍生成标准工作台的全部产物。
- `--output-dir <目录>` 可显式覆盖输出目录；相对路径以仓库根目录为基准。
- 项目下的 `release/app/` 放全功能集成版和原有的标准完整包，`release/vision/` 放独立视觉包，`release/variants/` 放其他组合。版本号保留在目录名和 ZIP 文件名中。全功能包名包含 `-all`。外置原生视觉运行库的包名包含 `-no-runtime`。
- 如果 Windows 的项目路径带有低完整性标记，脚本会校验 `../releases/meridian/current/` 并为项目创建指向它的 `release` 目录联接。发布与清理只使用实路径，写入前检查祖先目录，拒绝重解析到其他位置。不会修改项目权限。自定义输出路径必须为普通完整性目录，不走自动回退。
- 完整性判断基于 Windows 安全描述符 SDDL，不依赖系统显示语言。暂存目录、文件与压缩包在发布前都会再次复检。
- 替换前核对新旧包的 `release.json`、`SHA256SUMS.txt`、全部文件与 ZIP 条目。若程序正在使用，停止替换，保留运行进程和文件。默认新包发布成功后只清理当前分类下版本更低且同规格的完整旧包。跳过有本地修改、链接或被占用的旧包。自定义输出或预览不执行历史清理。
- 未签名构建使用 `.scratch/package-target`；显式签名构建使用独立的 `.scratch/package-target-signed`，避免带签名的缓存 EXE 被下一次未签名构建复用。发布前还会核对实际签名状态与 `release.json` 的 `signing` 元数据。

## 普通权限验收

```powershell
node scripts/check-windows-release.mjs --artifact .\release\app\Meridian-0.2.0-windows-x64.zip
node scripts/check-windows-release.mjs --artifact <发布目录> --check-only
```

- 脚本必须从**未提权的普通权限终端**运行，仅启动本次检查的子进程；结束时只终止该子进程树，不会按名称清理其他 Meridian 或 WebView2 进程。
- 产物会复制或解压到独立临时目录，并核对结构、`SHA256SUMS.txt`、完整性标签和签名元数据。`--check-only` 只做静态检查，不启动界面。
- 启动检查使用隔离的 `MERIDIAN_DATA_DIR`、`MERIDIAN_ROOT` 与 `WEBVIEW2_USER_DATA_FOLDER`，并设置：
  `MERIDIAN_DISABLE_CLIPBOARD=1`、`MERIDIAN_DISABLE_NETWORK_SHARE=1`、`MERIDIAN_DISABLE_LEGACY_IMPORT=1`、`MERIDIAN_NO_DIALOG=1`。
- 桌面程序启动时只检查 **EXE 自身** 的实际完整性标签，不因上层目录标签误判正常的中等完整性文件。低完整性启动失败会提示用户把可信发布包重新解压到用户可写的普通文件夹，无需管理员权限，也不修改 ACL 或关闭安全防护。
- WebView2 初始化或内置服务启动失败会输出固定分类与诊断代码。`MERIDIAN_NO_DIALOG=1` 时非交互退出；正常启动失败最多显示一次提示。最小日志仅记录版本、分类和代码，不写令牌或路径。

## 显式 Windows 签名（opt-in）

默认不签名，控制台和 `release.json` 的 `signing` 字段会明确标记 `unsigned`，发布前核对实际文件确实未签名。

仅当显式传入 `--sign-windows` 时启用 Authenticode：

- 证书指纹只能通过环境变量提供：`MERIDIAN_WINDOWS_CERT_THUMBPRINT`（40 位 SHA1 十六进制指纹）。
- 证书必须已存在于当前用户的 `CurrentUser\My` 证书存储中并带有私钥；不会自动申请、安装或导入证书。
- 可选时间戳地址：`MERIDIAN_WINDOWS_TIMESTAMP_URL`，默认 `http://timestamp.digicert.com`。
- 签名使用 SHA256 文件摘要与 RFC3161 SHA256 时间戳。Tauri 在打包 NSIS 前签名应用程序并签名安装包；独立服务程序与便携 EXE 在暂存副本上签名，不改写缓存 release EXE。
- Tauri 的 NSIS 签名流程可能也会签捆绑的第三方程序，若只想签 Meridian 自己的二进制，启用签名时请同时使用 `--no-ytdlp`。
- 构建后校验实际签名证书指纹、受信任状态、时间戳证书、SHA256 与时间戳摘要算法；任一校验失败都会中断发布，不发布半成品。
- 缺少 `signtool.exe`（Windows SDK）、证书或有效时间戳服务时显式签名失败。未启用 `--sign-windows` 时不会探测或要求证书，也不会生成占位或伪造签名。

带证书环境的示例：

```powershell
$env:MERIDIAN_WINDOWS_CERT_THUMBPRINT = '<40位SHA1指纹>'
pnpm package:release -- --sign-windows
```

签名产物的静态校验同样需要上述环境变量；默认未签名产物不需要证书环境。
