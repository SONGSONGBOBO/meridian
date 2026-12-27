# resources/bin

大型第三方工具二进制不会提交到仓库，它们由脚本按当前平台下载到本目录，并在运行时被自动探测。

| 文件 | 来源 | 说明 |
| --- | --- | --- |
| `yt-dlp.exe` | `pnpm setup:tools`（Windows） | 解析视频信息与下载 |
| `yt-dlp` | `pnpm setup:tools`（macOS / Linux） | 解析视频信息与下载 |
| `ffmpeg` / `ffprobe` | 系统包管理器单独安装 | 合并音视频、无转码完整性扫描、读取真实时长 |

```powershell
pnpm setup:tools            # 已存在则跳过
pnpm setup:tools -- --force # 重新下载当前平台的 yt-dlp
```

`ffmpeg` / `ffprobe` 不在本脚本下载范围内：Windows 可执行 `winget install Gyan.FFmpeg`，macOS 可执行 `brew install ffmpeg`，并确保它们在 `PATH` 中（Web 服务也可通过 `--ffmpeg/--ffprobe` 指定路径）。

使用 pnpm package:release 时，只有开启 downloads 且未指定 --no-ytdlp 才会获取并附带当前平台的 yt-dlp。只打安装器时，工具已包含在安装器内。直接运行 pnpm build:desktop 则使用平台默认资源配置，需要先执行 pnpm setup:tools。

## 许可证

- `yt-dlp` 是独立开源项目，采用 [Unlicense](https://github.com/yt-dlp/yt-dlp/blob/master/LICENSE)。
- `ffmpeg` / `ffprobe` 是独立开源项目，按构建方式遵循 LGPL / GPL；请以所选发行包自带的许可证为准。
- Meridian 自身采用 Apache-2.0，不包含上述第三方工具的所有权。
