//! FFmpeg subprocesses for one private live session. The owner retains the
//! proxy, output directory and returned child until playback/recording ends.
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    fs,
    io::AsyncReadExt,
    process::{Child, Command},
    time::{sleep, timeout, timeout_at, Instant},
};

#[path = "engine/input.rs"]
mod input;

#[derive(Clone)]
pub(super) struct Input {
    pub url: String,
    pub protocol: String,
}

pub(super) struct Output {
    pub mode: String,
    pub encoder: String,
    pub dir: PathBuf,
    pub window_secs: u32,
}

pub(super) struct Running {
    pub encoder: String,
    pub child: MediaChild,
}

// Native UDP/RTP inputs can keep FFmpeg alive even after a hard application
// exit. Bind the child to the existing Windows job guard from the moment it
// starts, including while the first segment is still being written.
pub(super) struct MediaChild {
    process: Child,
    #[cfg(windows)]
    _guard: std::os::windows::io::OwnedHandle,
}
impl MediaChild {
    fn new(process: Child) -> std::io::Result<Self> {
        Ok(Self {
            #[cfg(windows)]
            _guard: meridian_core::tools::hold_process_tree(&process)?,
            process,
        })
    }
}
impl std::ops::Deref for MediaChild {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.process
    }
}
impl std::ops::DerefMut for MediaChild {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.process
    }
}

#[derive(Debug)]
pub(super) struct Probe {
    pub codec: String,
    pub width: u32,
    pub height: u32,
}

const SEGMENT_SECS: u32 = 2;
const START_TIMEOUT: Duration = Duration::from_secs(22);
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_PROBE_BYTES: u64 = 64 * 1024;
const NO_VIDEO: &str = "未取得有效视频帧，请检查频道是否仅含音频、已离线或编码不受支持";
const START_FAILED: &str = "无法启动 FFmpeg，请检查主机上的媒体工具";
const START_EXPIRED: &str = "直播启动超时，未收到完整视频分片，请检查线路或关键帧间隔";
const DIR_ERROR: &str = "无法访问直播分片目录";

struct Streams {
    video: Probe,
    audio: Option<String>,
}

async fn terminate(child: &mut Child) {
    // Reap before the owner drops the private directory whenever possible.
    // kill_on_drop remains armed if the whole request is cancelled.
    let _ = timeout(Duration::from_secs(1), child.kill()).await;
}

/// framecrc headers identify the *input* codec via the copied stream. Only a
/// positive-size packet on the second, decoded stream proves a picture exists.
/// Never parse stderr (it can contain source names, credentials and metadata).
fn parse_streams(data: &str, decode: bool) -> Option<Streams> {
    let header = |key: &str| {
        data.lines()
            .find_map(|l| l.strip_prefix(key))
            .map(str::trim)
    };
    let codec = header("#codec_id 0:")?;
    if codec.is_empty()
        || !codec
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return None;
    }
    let (index, dimensions) = if decode {
        if header("#codec_id 1:")? != "rawvideo" {
            return None;
        }
        ("1", header("#dimensions 1:")?)
    } else {
        ("0", header("#dimensions 0:")?)
    };
    let (width, height) = dimensions.split_once('x')?;
    let width = width.parse().ok()?;
    let height = height.parse().ok()?;
    let packet = data.lines().any(|line| {
        let mut columns = line.split(',').map(str::trim);
        columns.next() == Some(index)
            && columns
                .nth(3)
                .and_then(|s| s.parse::<u64>().ok())
                .is_some_and(|n| n > 0)
    });
    (width > 0 && height > 0 && packet).then(|| Streams {
        video: Probe {
            codec: codec.to_owned(),
            width,
            height,
        },
        audio: if decode {
            None
        } else {
            header("#codec_id 1:").map(str::to_owned)
        },
    })
}

/// Copy modes only need the codec IDs to configure hvc1 and AAC bitstream
/// conversion. This avoids a dependency on a second executable (ffprobe).
async fn inspect(ffmpeg: &Path, input: &Input, decode: bool) -> Result<Streams, String> {
    let mut cmd = input.command(ffmpeg, None)?;
    cmd.args(["-map", "0:V:0", "-c:v:0", "copy"]);
    if decode {
        cmd.args([
            "-map",
            "0:V:0",
            "-c:v:1",
            "rawvideo",
            "-threads:v:1",
            "1",
            "-frames:v:1",
            "1",
        ]);
    } else {
        cmd.args(["-map", "0:a:0?", "-c:a", "copy", "-frames:v:0", "1"]);
    }
    let mut child = cmd
        .args(["-f", "framecrc", "pipe:1"])
        .stdout(Stdio::piped())
        .spawn()
        .and_then(MediaChild::new)
        .map_err(|_| START_FAILED)?;
    let result = timeout(PROBE_TIMEOUT, async {
        let mut data = Vec::new();
        child
            .stdout
            .take()?
            .take(MAX_PROBE_BYTES)
            .read_to_end(&mut data)
            .await
            .ok()?;
        if data.len() as u64 == MAX_PROBE_BYTES || !child.wait().await.ok()?.success() {
            return None;
        }
        parse_streams(std::str::from_utf8(&data).ok()?, decode)
    })
    .await;
    match result {
        Ok(Some(streams)) => Ok(streams),
        failure => {
            terminate(&mut child).await;
            Err(if failure.is_err() {
                "视频探测超时，请检查线路或切换频道源"
            } else {
                NO_VIDEO
            }
            .into())
        }
    }
}

pub(super) async fn probe(ffmpeg: &Path, input: &Input) -> Result<Probe, String> {
    Ok(inspect(ffmpeg, input, true).await?.video)
}

fn mapped(cmd: &mut Command) {
    // Uppercase V excludes album artwork, cover art and attached pictures.
    cmd.args([
        "-map",
        "0:V:0",
        "-map",
        "0:a:0?",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-avoid_negative_ts",
        "make_non_negative",
        "-max_interleave_delta",
        "2000000",
    ]);
}

fn aac(cmd: &mut Command) {
    cmd.args([
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-af",
        "aresample=async=1000",
    ]);
}

fn copy_video(cmd: &mut Command, streams: &Streams, encode_audio: bool) {
    cmd.args(["-c:v", "copy"]);
    if streams.video.codec == "hevc" {
        cmd.args(["-tag:v", "hvc1"]);
    }
    if encode_audio {
        aac(cmd);
    } else {
        cmd.args(["-c:a", "copy"]);
        if streams.audio.as_deref() == Some("aac") {
            // The nested fMP4 muxer does not always insert this automatically.
            cmd.args(["-bsf:a", "aac_adtstoasc"]);
        }
    }
}

pub(super) async fn record(
    ffmpeg: &Path,
    input: &Input,
    file: &Path,
    duration_secs: u64,
) -> Result<MediaChild, String> {
    if duration_secs == 0 || duration_secs > (i64::MAX / 1_000_000) as u64 {
        return Err("录制时长无效".into());
    }
    if fs::try_exists(file).await.map_err(|_| "无法访问录像目录")? {
        return Err("录像文件已存在".into());
    }
    let streams = inspect(ffmpeg, input, false).await?;
    let mut cmd = input.command(ffmpeg, None)?;
    mapped(&mut cmd);
    copy_video(
        &mut cmd,
        &streams,
        streams.audio.as_deref().is_some_and(|c| c != "aac"),
    );
    // Open exactly once, exclusively. FFmpeg sees a non-seekable stdout, never
    // a caller-supplied path/URL. Completed fragments survive cancellation.
    let sink = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file)
        .await
        .map_err(|_| "无法创建录像文件，请检查文件是否已存在和目录权限")?;
    let result = cmd
        .arg("-t")
        .arg(duration_secs.to_string())
        .args([
            "-movflags",
            "+frag_keyframe+empty_moov+delay_moov+default_base_moof",
            "-frag_duration",
            "2000000",
            "-flush_packets",
            "1",
            "-f",
            "mp4",
            "pipe:1",
        ])
        .stdout(Stdio::from(sink.into_std().await))
        .spawn()
        .and_then(MediaChild::new);
    match result {
        Ok(child) => Ok(child),
        Err(_) => {
            drop(cmd);
            let _ = fs::remove_file(file).await;
            Err(START_FAILED.into())
        }
    }
}

const HARDWARE: &[&str] = &[
    "h264_nvenc",
    "h264_qsv",
    "h264_amf",
    "h264_videotoolbox",
    "h264_vaapi",
];

fn encoders(output: &Output) -> Result<&'static [&'static str], String> {
    match output.mode.as_str() {
        "remux" | "timeshift" | "audio" => Ok(&["copy"]),
        "software" => Ok(&["libx264"]),
        "hardware" if output.encoder == "auto" => Ok(HARDWARE),
        "hardware" => HARDWARE
            .iter()
            .find(|&&name| {
                name == output.encoder || name.strip_prefix("h264_") == Some(&output.encoder)
            })
            .map(std::slice::from_ref)
            .ok_or_else(|| "不支持所选硬件编码器".into()),
        _ => Err("不支持此直播转换模式".into()),
    }
}

fn transcode(cmd: &mut Command, encoder: &str) {
    cmd.args([
        "-c:v",
        encoder,
        "-bf",
        "0",
        "-g",
        "120",
        "-force_key_frames",
        "expr:gte(t,n_forced*2)",
    ]);
    if encoder == "libx264" {
        cmd.args([
            "-preset",
            "veryfast",
            "-tune",
            "zerolatency",
            "-crf",
            "21",
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-pix_fmt",
            "yuv420p",
        ]);
    } else {
        cmd.args(["-b:v", "5M", "-maxrate", "7M", "-bufsize", "10M"]);
        // A Main 10 HEVC decoder can emit P010 even on a GPU whose AVC
        // encoder only accepts 8-bit surfaces. Keep the output TV-compatible.
        match encoder {
            "h264_nvenc" => {
                cmd.args(["-vf", "scale_cuda=format=nv12"]);
                cmd.args(["-preset", "p4", "-tune", "ll", "-forced-idr", "1"]);
            }
            "h264_qsv" => {
                cmd.args(["-vf", "scale_qsv=format=nv12", "-forced_idr", "1"]);
            }
            "h264_amf" => {
                // D3D11 texture conversion is driver-specific. Let FFmpeg
                // negotiate NV12 between the hardware decoder and AMF.
                cmd.args(["-pix_fmt", "nv12", "-forced_idr", "1"]);
            }
            "h264_videotoolbox" => {
                cmd.args(["-pix_fmt", "nv12", "-allow_sw", "0", "-realtime", "1"]);
            }
            "h264_vaapi" => {
                cmd.args(["-vf", "scale_vaapi=format=nv12"]);
            }
            _ => unreachable!(),
        }
    }
    aac(cmd);
}

fn window(output: &Output) -> u32 {
    let seconds = if output.mode == "timeshift" {
        output.window_secs.clamp(30, 180 * 60)
    } else {
        output.window_secs.clamp(6, 120)
    };
    seconds.div_ceil(SEGMENT_SECS)
}

fn hls(cmd: &mut Command, output: &Output) {
    // Relative, fixed names avoid interpreting '%' or URL-like components in
    // the data directory as an FFmpeg filename pattern or protocol.
    cmd.current_dir(&output.dir)
        .args([
            "-f",
            "hls",
            "-hls_segment_type",
            "fmp4",
            "-hls_fmp4_init_filename",
            "init.mp4",
            "-hls_segment_filename",
            "part%08d.m4s",
            "-hls_time",
        ])
        .arg(SEGMENT_SECS.to_string())
        .arg("-hls_list_size")
        .arg(window(output).to_string())
        .args([
            "-hls_delete_threshold",
            "2",
            "-hls_flags",
            "delete_segments+temp_file+discont_start+program_date_time",
            "index.m3u8",
        ]);
}

pub(super) fn segment(name: &str) -> bool {
    name.strip_prefix("part")
        .and_then(|s| s.strip_suffix(".m4s"))
        .is_some_and(|n| n.len() == 8 && n.bytes().all(|b| b.is_ascii_digit()))
}

async fn nonempty(path: PathBuf) -> bool {
    fs::symlink_metadata(path)
        .await
        .is_ok_and(|m| m.is_file() && m.len() > 0)
}

async fn playable_index(dir: &Path, file: &Path, finished: bool) -> bool {
    let Ok(index) = fs::read_to_string(file).await else {
        return false;
    };
    if finished && index.lines().next_back() != Some("#EXT-X-ENDLIST") {
        return false;
    }
    let mut lines = index.lines();
    if lines.next() != Some("#EXTM3U") || !lines.any(|s| s == "#EXT-X-MAP:URI=\"init.mp4\"") {
        return false;
    }
    let duration = lines
        .find_map(|s| s.strip_prefix("#EXTINF:"))
        .and_then(|s| s.split_once(','))
        .and_then(|(s, _)| s.parse::<f64>().ok());
    if !duration.is_some_and(|seconds| seconds.is_finite() && seconds > 0.0) {
        return false;
    }
    // A fast input may already have rolled past part00000000.
    let Some(first) = lines.find(|s| !s.is_empty() && !s.starts_with('#')) else {
        return false;
    };
    if !segment(first) || !nonempty(dir.join("init.mp4")).await || !nonempty(dir.join(first)).await
    {
        return false;
    }
    if finished {
        let mut last = first;
        for name in lines.filter(|s| !s.is_empty() && !s.starts_with('#')) {
            if !segment(name) {
                return false;
            }
            last = name;
        }
        if last != first && !nonempty(dir.join(last)).await {
            return false;
        }
    }
    true
}

async fn ready(dir: &Path) -> bool {
    playable_index(dir, &dir.join("index.m3u8"), false).await
}

/// Call only after FFmpeg exits successfully. On Windows a concurrent reader
/// can prevent the final atomic rename even when FFmpeg reports success.
/// Without ENDLIST the client would continue reloading the penultimate index.
pub(super) async fn finish(dir: &Path) {
    let pending = dir.join("index.m3u8.tmp");
    if !nonempty(pending.clone()).await || !playable_index(dir, &pending, true).await {
        return;
    }
    let published = dir.join("index.m3u8");
    for _ in 0..8 {
        if fs::rename(&pending, &published).await.is_ok() {
            break;
        }
        sleep(Duration::from_millis(40)).await;
    }
}

/// A failed GPU can leave files behind. Only remove our own fixed names
/// between attempts, and refuse pre-existing output on the first attempt.
async fn prepare(dir: &Path, retry: bool) -> Result<(), String> {
    let mut entries = fs::read_dir(dir).await.map_err(|_| DIR_ERROR)?;
    while let Some(entry) = entries.next_entry().await.map_err(|_| DIR_ERROR)? {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let name = name.strip_suffix(".tmp").unwrap_or(name);
        if matches!(name, "index.m3u8" | "init.mp4") || segment(name) {
            if !retry {
                return Err("直播目录中已有分片，请使用新的会话目录".into());
            }
            fs::remove_file(entry.path()).await.map_err(|_| DIR_ERROR)?;
        }
    }
    Ok(())
}

async fn published(child: &mut Child, dir: &Path) -> Result<bool, String> {
    loop {
        let available = ready(dir).await;
        // An unsuccessful muxer can leave a partial index on its way out. A
        // successful short stream may publish and exit between the two checks.
        if let Some(status) = child.try_wait().map_err(|_| "无法读取 FFmpeg 状态")? {
            if !status.success() {
                return Ok(false);
            }
            finish(dir).await;
            return Ok(ready(dir).await);
        }
        if available {
            return Ok(true);
        }
        sleep(Duration::from_millis(80)).await;
    }
}

pub(super) async fn launch(
    ffmpeg: &Path,
    input: &Input,
    output: &Output,
) -> Result<Running, String> {
    let deadline = Instant::now() + START_TIMEOUT;
    let candidates = encoders(output)?;
    for (attempt, &encoder) in candidates.iter().enumerate() {
        timeout_at(deadline, prepare(&output.dir, attempt != 0))
            .await
            .map_err(|_| START_EXPIRED)??;
        let mut cmd = input.command(ffmpeg, Some(encoder))?;
        mapped(&mut cmd);
        if encoder == "copy" {
            let streams = timeout_at(deadline, inspect(ffmpeg, input, false))
                .await
                .map_err(|_| START_EXPIRED)??;
            copy_video(&mut cmd, &streams, output.mode == "audio");
        } else {
            transcode(&mut cmd, encoder);
        }
        hls(&mut cmd, output);
        let mut child = cmd
            .spawn()
            .and_then(MediaChild::new)
            .map_err(|_| START_FAILED)?;
        match timeout_at(deadline, published(&mut child, &output.dir))
            .await
            .unwrap_or_else(|_| Err(START_EXPIRED.into()))
        {
            Ok(true) => {
                return Ok(Running {
                    encoder: encoder.into(),
                    child,
                });
            }
            Ok(false) => continue,
            Err(error) => {
                terminate(&mut child).await;
                return Err(error);
            }
        }
    }
    Err(match output.mode.as_str() {
        "hardware" => format!(
            "硬件转码未能生成视频分片，请检查显卡、驱动和 FFmpeg 编码器（{}）",
            candidates.join("、")
        ),
        "remux" | "timeshift" => "无法重封装为 fMP4，请检查视频源或尝试音频转码".into(),
        _ => "FFmpeg 未能生成视频分片，请检查视频源及编码器支持".into(),
    })
}

#[cfg(test)]
#[path = "engine/tests.rs"]
mod tests;
