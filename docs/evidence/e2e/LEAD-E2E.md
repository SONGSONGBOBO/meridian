# Lead 端到端复核记录

本机 Windows，2026-12-18，项目工作目录 `D:\workpalce\meridian`。以下均在隔离临时共享根/数据目录上完成，不使用演示数据，也不访问外网站点。脚本保存在本目录（`lead-e2e-download.mjs`、`lead-e2e-truncation.mjs`），均通过内置 `fetch` 调用真实的 HTTP API。

## 1. 真实 yt-dlp + 已有损坏成品：验证 H-02

- 服务：`target/debug/meridian-server.exe --root .scratch/lead-final-share --data-dir .scratch/lead-final-data --port 8808 --token <redacted>`
- 工具：仓库 `resources/bin/yt-dlp.exe` 2026.12.12；ffmpeg/ffprobe 9.1；本地静态源 `http://127.0.0.1:8899/real-test/clip.mp4`（4 秒 H.264/AAC，1,467,473 字节）。
- 准备：`Downloads/clip [clip].mp4` 预先写入 16 字节哨兵 `OLD-BROKEN-BYTES`，模拟旧实现中已被保留的坏成品。

实际响应摘要：

```json
{
  "parse": { "status": "ready", "duration": null, "extractor": "generic", "sourceId": "clip" },
  "duplicateItems": [{ "kind": "file", "confidence": "high", "fileName": "clip [clip].mp4", "reason": "文件名包含相同的来源 ID：clip" }],
  "history": { "status": "done", "error": null, "fileName": "clip [clip] (2).mp4", "fileRel": "Downloads/clip [clip] (2).mp4", "fileSize": 1467473 },
  "checks": { "oldFilePreserved": true, "newFileExists": true, "newFileNameHasSuffix": true, "newFileSize": 1467473, "temporaryFilesLeft": [], "oldEqualToNewPath": false }
}
```

结论：重复确认后不会复用旧成品；旧文件完整保留，新下载写入独立暂存、校验后落到 ` (2)` 后缀文件，大小与源一致，临时文件无残留。

## 2. 真实 ffmpeg 完整性校验 + 重试：补齐 QA 未覆盖项

- 服务：`target/debug/meridian-server.exe --root .scratch/lead-trunc-share --data-dir .scratch/lead-trunc-data --port 8809 --yt-dlp target/debug/meridian-fake-ytdlp.exe`；ffmpeg/ffprobe 为真实工具（9.1）。
- 解析替身元数据：来自测试环境变量 `FAKE_YTDLP_INFO`，`duration=6.5` 秒，作者 `Meridian Demo`，标题 `Probe clip`，来源 `probe`。
- 下载替身只负责把 `FAKE_YTDLP_COPY_FILE` 指向的真实 MP4 复制到约定输出路径（该测试能力在 `crates/meridian-core/src/bin/meridian-fake-ytdlp.rs`，不进入服务端生产路径）。
- 第一轮：复制 `truncated60.mp4`（由 4 秒有效素材截断 60%，磁盘 240,197 字节；容器仍声称可读约 4 秒）。ffmpeg 无转码扫描实际只读到约 2.5 秒，低于 6.5 − max(3, 2%) = 3.5 秒阈值 → 判为不完整。
- 第二轮：将输入文件替换为完整 `source4s.mp4`（400,329 字节，实际可读 4.0 秒），4.0 + 3.0 ≥ 6.5，满足阈值；调用历史重试，遇到重复（第一次完整成品已保留）时以 409 返回的确认 token 重新提交。

实际输出：

```text
FIRST {
  "status": "error",
  "error": "下载文件不完整：实际可读媒体约 2.5 秒（00:02），解析时长 6.5 秒，缺少约 4.0 秒",
  "fileName": "Meridian Demo - Probe clip [probe].mp4",
  "fileSize": 240197,
  "actualOnDisk": 240197
}
SECOND {
  "status": "done",
  "error": null,
  "fileName": "Meridian Demo - Probe clip [probe] (2).mp4",
  "fileSize": 400329,
  "actualOnDisk": 400329,
  "firstFileStillThere": 240197,
  "temporaryFilesLeft": []
}
TRUNCATION_AND_RETRY_OK
```

结论：真实 ffmpeg 扫描会把截断文件判为失败并在历史保留坏文件与原因；重试后重新下载完整内容、再次校验通过并归档为 done，不覆盖原坏文件。

## 3. 其他 Lead 复核

- 取消进程树：Rust 集成测试 `cancel_download_terminates_spawned_grandchild_process`（fake yt-dlp 派生子进程每 60ms 写心跳）：取消后历史为 `canceled`，心跳停止且无临时文件。Windows 实现使用 `taskkill /T /F`；没有用真实 yt-dlp+ffmpeg 合并阶段做人工取消注入。
- 并发标签：Rust 测试 `concurrent_tag_edits_respect_limit_without_lock_errors`：20 轮双文件同名新标签全过；24 路争抢 20 上限得到 20 接受 + 4 个 `BadRequest`、无数据库异常、最终 20 个标签。
- 设置并发：Rust 测试 `concurrent_partial_settings_updates_do_not_lose_fields` 12 轮双字段并发更新全部保留。
- 数据目录边界：Rust 测试 `data_directory_inside_share_is_rejected` 通过；非回环无令牌、查询令牌限制、统一 JSON 错误信封在 `crates/meridian-server/tests/http_api.rs` 中断言。
- 真实 yt-dlp 直链解析结果没有作者/时长（generic 提取器特性），因此第 1 节只验证下载/命名/保留旧文件；完整性阈值验证由第 2 节的受控元数据 + 真实 ffmpeg 完成。
