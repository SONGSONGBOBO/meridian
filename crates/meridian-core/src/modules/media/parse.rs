//! yt-dlp metadata parsing, format selection and output filename helpers.

use crate::error::CoreError;
use crate::models::{FormatOption, ParsedInfo};
use serde_json::Value;

pub const FORMAT_BEST_MP4: &str = "best-mp4";
pub const FORMAT_BEST: &str = "best";
pub const FORMAT_AUDIO: &str = "best-audio";

const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "heic", "heif", "tiff", "tif", "svg",
];
const AUDIO_EXTS: &[&str] = &[
    "mp3", "m4a", "aac", "opus", "ogg", "oga", "wav", "flac", "wma", "alac", "mka",
];

/// Classify a yt-dlp metadata JSON blob into a library media category.
/// Existing video-only archives without formats remain `video` for backwards
/// compatibility, while image posts / audio-only entries are separated.
pub fn classify_media_kind(raw: &Value) -> &'static str {
    if raw.get("_type").and_then(Value::as_str) == Some("image") {
        return "image";
    }
    let formats = raw.get("formats").and_then(Value::as_array);
    let mut has_video = false;
    let mut has_audio = false;
    let mut saw_image = false;
    let mut saw_audio = false;
    if let Some(list) = formats {
        for format in list {
            let vcodec = as_string(format.get("vcodec"))
                .unwrap_or_default()
                .to_lowercase();
            let acodec = as_string(format.get("acodec"))
                .unwrap_or_default()
                .to_lowercase();
            let format_has_video = !vcodec.is_empty() && vcodec != "none";
            let format_has_audio = !acodec.is_empty() && acodec != "none";
            if format_has_video {
                has_video = true;
            }
            if format_has_audio {
                has_audio = true;
            }
            let ext = as_string(format.get("ext"))
                .or_else(|| as_string(format.get("video_ext")))
                .unwrap_or_default()
                .to_lowercase();
            if IMAGE_EXTS.contains(&ext.as_str()) {
                saw_image = true;
            }
            if AUDIO_EXTS.contains(&ext.as_str()) {
                saw_audio = true;
            }
        }
    }
    if has_video {
        return "video";
    }
    let top_ext = as_string(raw.get("ext")).unwrap_or_default().to_lowercase();
    if IMAGE_EXTS.contains(&top_ext.as_str()) || (saw_image && !has_audio) {
        return "image";
    }
    if AUDIO_EXTS.contains(&top_ext.as_str())
        || (saw_audio && !has_video && !saw_image)
        || (raw.get("acodec").is_some()
            && raw
                .get("vcodec")
                .and_then(Value::as_str)
                .map(|v| v == "none")
                .unwrap_or(false))
    {
        return "audio";
    }
    if !has_video && has_audio && saw_audio {
        return "audio";
    }
    if let Some(formats) = formats {
        if !formats.is_empty() && !has_video && !has_audio && !saw_image && !saw_audio {
            return "other";
        }
    }
    "video"
}

/// The subset of a format selection needed to create a queued download.
#[derive(Clone, Debug)]
pub struct SelectedFormat {
    pub key: String,
    pub label: String,
    pub selector: String,
    pub merge_ext: Option<String>,
}

fn as_string(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

fn as_f64(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn as_u64(v: Option<&Value>) -> Option<u64> {
    as_f64(v).and_then(|n| {
        if n.is_finite() && n >= 0.0 {
            Some(n as u64)
        } else {
            None
        }
    })
}

fn as_bool(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        Some(Value::String(s)) => s == "true",
        _ => false,
    }
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    let mut out: String = input.chars().take(max_chars).collect();
    out.push('…');
    out
}

fn friendly_codec(codec: &str, video: bool) -> String {
    let lower = codec.to_lowercase();
    let short = lower.split('.').next().unwrap_or(&lower);
    let name = if video {
        match short {
            "avc1" | "avc3" | "h264" => "H.264",
            "hev1" | "hvc1" | "hevc" | "h265" => "H.265",
            "vp9" | "vp09" => "VP9",
            "av01" => "AV1",
            "vp8" => "VP8",
            _ => return short.to_uppercase(),
        }
    } else {
        match short {
            "mp4a" | "aac" => "AAC",
            "opus" => "Opus",
            "vorbis" => "Vorbis",
            "mp3" => "MP3",
            "flac" => "FLAC",
            "ec-3" | "ac-3" => "Dolby",
            _ => return short.to_uppercase(),
        }
    };
    name.to_string()
}

pub fn human_size(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.1} GB", b / GB)
    } else if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{:.0} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

fn push_candidate_formats(raw: &Value, formats: &mut Vec<FormatOption>) {
    let Some(list) = raw.get("formats").and_then(Value::as_array) else {
        return;
    };
    struct Candidate {
        format_id: String,
        height: u32,
        fps: Option<f64>,
        ext: String,
        vcodec: String,
        acodec: Option<String>,
        has_audio: bool,
        filesize: Option<u64>,
        tbr: f64,
        note: Option<String>,
        has_video: bool,
    }
    let mut candidates: Vec<Candidate> = Vec::new();
    for f in list {
        let Some(format_id) = as_string(f.get("format_id")) else {
            continue;
        };
        if format_id.is_empty()
            || !format_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            continue;
        }
        let vcodec = as_string(f.get("vcodec")).unwrap_or_else(|| "none".to_string());
        let acodec = as_string(f.get("acodec")).unwrap_or_else(|| "none".to_string());
        let has_video = vcodec.to_lowercase() != "none";
        let has_audio = acodec.to_lowercase() != "none";
        let height = as_u64(f.get("height")).unwrap_or(0) as u32;
        let filesize = as_u64(f.get("filesize")).or_else(|| as_u64(f.get("filesize_approx")));
        let ext = as_string(f.get("ext"))
            .or_else(|| as_string(f.get("video_ext")))
            .unwrap_or_else(|| "bin".to_string())
            .to_lowercase();
        if ext == "none" || ext.is_empty() {
            continue;
        }
        // Only keep actual video formats; the "best audio" preset covers audio-only.
        if !has_video {
            continue;
        }
        if height == 0 && filesize.is_none() {
            continue;
        }
        let quality = height as f64 * 1000.0 + as_f64(f.get("fps")).unwrap_or(0.0);
        if quality <= 0.0 && filesize.is_none() {
            continue;
        }
        candidates.push(Candidate {
            format_id,
            height,
            fps: as_f64(f.get("fps")),
            ext,
            vcodec: vcodec.clone(),
            acodec: if has_audio { Some(acodec) } else { None },
            has_audio,
            filesize,
            tbr: as_f64(f.get("tbr")).unwrap_or(0.0),
            note: as_string(f.get("format_note")),
            has_video,
        });
    }
    candidates.sort_by(|a, b| {
        b.height
            .cmp(&a.height)
            .then_with(|| {
                b.fps
                    .unwrap_or(0.0)
                    .partial_cmp(&a.fps.unwrap_or(0.0))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| b.has_audio.cmp(&a.has_audio))
            .then_with(|| {
                b.tbr
                    .partial_cmp(&a.tbr)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| b.filesize.unwrap_or(0).cmp(&a.filesize.unwrap_or(0)))
    });
    let mut seen = std::collections::HashSet::new();
    let mut added = 0usize;
    for c in candidates {
        if !c.has_video {
            continue;
        }
        let fps_key = c.fps.unwrap_or(0.0).round() as i64;
        // Keep the best variant for a resolution/container/audio combination.
        let dedupe = (c.height, fps_key, c.ext.clone(), c.has_audio);
        if !seen.insert(dedupe) {
            continue;
        }
        let height_label = if c.height > 0 {
            let mut s = format!("{}p", c.height);
            if let Some(fps) = c.fps {
                if fps >= 45.0 {
                    s.push_str(&format!("{:.0}", fps));
                }
            }
            s
        } else if let Some(note) = &c.note {
            truncate_chars(note, 18)
        } else {
            "原始画质".to_string()
        };
        let mut detail_parts = Vec::new();
        let vcodec_label = friendly_codec(&c.vcodec, true);
        if c.has_audio {
            detail_parts.push(format!(
                "{} + {}",
                vcodec_label,
                friendly_codec(c.acodec.as_deref().unwrap_or("audio"), false)
            ));
        } else {
            detail_parts.push(format!("{vcodec_label} · 仅视频，自动配音频"));
        }
        if let Some(size) = c.filesize {
            detail_parts.push(format!("约 {}", human_size(size)));
        }
        let selector = if c.has_audio {
            c.format_id.clone()
        } else {
            format!("{}+ba/b", c.format_id)
        };
        formats.push(FormatOption {
            key: format!("format-{}", formats.len()),
            label: format!("{height_label} · {}", c.ext.to_uppercase()),
            detail: detail_parts.join(" · "),
            selector,
            merge_ext: None,
            ext: Some(c.ext.clone()),
            kind: "video".to_string(),
            height: if c.height > 0 { Some(c.height) } else { None },
            fps: c.fps,
            filesize: c.filesize,
            needs_merge: !c.has_audio,
        });
        added += 1;
        if added >= 4 {
            break;
        }
    }
}

fn collapse_whitespace(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut space = false;
    for ch in input.chars() {
        if ch.is_whitespace() {
            space = true;
        } else {
            if space && !out.is_empty() {
                out.push(' ');
            }
            space = false;
            out.push(ch);
        }
    }
    out
}

fn truncate_utf8(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut out = String::new();
    for ch in input.chars() {
        if out.len() + ch.len_utf8() + 3 > max_bytes {
            break;
        }
        out.push(ch);
    }
    out.push('…');
    out
}

/// Make a single filename component safe on Windows, macOS and Linux.
pub fn clean_component(input: &str, max_bytes: usize) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    let cleaned = collapse_whitespace(&out);
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']);
    truncate_utf8(cleaned, max_bytes)
        .trim_end_matches(['.', ' '])
        .to_string()
}

/// `Author - Title [source-id]` (author prefix is omitted when absent).
pub fn build_output_stem(uploader: Option<&str>, title: &str, source_id: &str) -> String {
    let author = uploader
        .map(|u| clean_component(u, 48))
        .filter(|u| !u.is_empty());
    let mut title_clean = clean_component(title, 120);
    if title_clean.is_empty() {
        title_clean = "未命名视频".to_string();
    }
    let id_clean = clean_component(source_id, 64);
    let id_clean = if id_clean.is_empty() {
        "video".to_string()
    } else {
        id_clean
    };
    match author {
        Some(author) => format!("{author} - {title_clean} [{id_clean}]"),
        None => format!("{title_clean} [{id_clean}]"),
    }
}

/// Escape `%` so a literal filename stem can be used in yt-dlp's `-o` template.
pub fn escape_output_template(stem: &str) -> String {
    stem.replace('%', "%%")
}

/// Turn the full yt-dlp metadata JSON into the compact structure used by queues.
pub fn parse_info_from_raw(raw: &Value, fallback_url: &str) -> Result<ParsedInfo, String> {
    if raw.get("_type").and_then(Value::as_str) == Some("playlist") {
        return Err("暂不支持播放列表，请粘贴单个视频链接".to_string());
    }
    let source_id = as_string(raw.get("id")).ok_or_else(|| "解析结果缺少来源 ID".to_string())?;
    let title = as_string(raw.get("title")).unwrap_or_else(|| "未命名视频".to_string());
    let extractor = as_string(raw.get("extractor_key"))
        .or_else(|| as_string(raw.get("extractor")))
        .or_else(|| {
            url::Url::parse(fallback_url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string))
        })
        .unwrap_or_else(|| "generic".to_string())
        .to_lowercase();
    let webpage_url = as_string(raw.get("webpage_url")).unwrap_or_else(|| fallback_url.to_string());
    let uploader = as_string(raw.get("uploader"))
        .or_else(|| as_string(raw.get("channel")))
        .or_else(|| as_string(raw.get("creator")));
    let duration = as_f64(raw.get("duration")).filter(|d| d.is_finite() && *d > 0.0);
    let upload_date = as_string(raw.get("upload_date"));
    let view_count = as_u64(raw.get("view_count"));
    let description = as_string(raw.get("description")).map(|d| truncate_chars(&d, 1400));
    let thumbnail_url = as_string(raw.get("thumbnail")).or_else(|| {
        raw.get("thumbnails")
            .and_then(Value::as_array)
            .and_then(|list| list.iter().rev().find_map(|t| as_string(t.get("url"))))
    });
    let is_live = as_bool(raw.get("is_live"))
        || matches!(
            raw.get("live_status").and_then(Value::as_str),
            Some("is_live") | Some("is_upcoming")
        );
    let suggested_stem = build_output_stem(uploader.as_deref(), &title, &source_id);
    let mut formats = vec![
        FormatOption {
            key: FORMAT_BEST_MP4.to_string(),
            label: "最佳画质 · 优先 MP4".to_string(),
            detail: "自动匹配最佳视频与音频并合并".to_string(),
            selector: "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b".to_string(),
            merge_ext: Some("mp4".to_string()),
            ext: Some("mp4".to_string()),
            kind: "video".to_string(),
            height: None,
            fps: None,
            filesize: None,
            needs_merge: true,
        },
        FormatOption {
            key: FORMAT_BEST.to_string(),
            label: "最佳画质 · 原始封装".to_string(),
            detail: "不限定封装，保留源站最佳组合".to_string(),
            selector: "bv*+ba/b".to_string(),
            merge_ext: None,
            ext: None,
            kind: "video".to_string(),
            height: None,
            fps: None,
            filesize: None,
            needs_merge: true,
        },
        FormatOption {
            key: FORMAT_AUDIO.to_string(),
            label: "仅音频 · 最佳".to_string(),
            detail: "只保存音频流，不进行转码".to_string(),
            selector: "ba[ext=m4a]/ba/b".to_string(),
            merge_ext: None,
            ext: None,
            kind: "audio".to_string(),
            height: None,
            fps: None,
            filesize: None,
            needs_merge: false,
        },
    ];
    push_candidate_formats(raw, &mut formats);
    Ok(ParsedInfo {
        title,
        uploader,
        extractor,
        source_id,
        thumbnail_url,
        duration_secs: duration,
        upload_date,
        view_count,
        description,
        is_live,
        webpage_url,
        formats,
        suggested_stem,
        engine: "yt-dlp".to_string(),
    })
}

fn host_from_url(raw_url: &str) -> String {
    url::Url::parse(raw_url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_string))
        .unwrap_or_else(|| "web".to_string())
}

fn text_looks_like_id(segment: &str) -> bool {
    let len = segment.chars().count();
    (4..=64).contains(&len)
        && (segment.starts_with("BV")
            || (len >= 8
                && segment
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')))
}

/// Deterministic source id for engines that do not provide one (Lux / You-Get).
pub fn derive_source_id(raw_url: &str) -> String {
    if let Ok(parsed) = url::Url::parse(raw_url) {
        for key in [
            "v", "id", "bvid", "aid", "aweme_id", "modal_id", "vid", "item_id", "video_id",
            "vid_id",
        ] {
            if let Some((_, value)) = parsed
                .query_pairs()
                .find(|(name, _)| name.eq_ignore_ascii_case(key))
            {
                let value = value.trim();
                if !value.is_empty() && value.chars().count() <= 80 {
                    return value.chars().take(64).collect();
                }
            }
        }
        if let Some(mut segments) = parsed.path_segments() {
            if let Some(last) = segments.rfind(|part| !part.is_empty()) {
                let stem = last.split('.').next().unwrap_or(last);
                if text_looks_like_id(stem) {
                    return stem.chars().take(64).collect();
                }
            }
        }
    }
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in raw_url.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("url-{hash:016x}")
}

fn parse_height_from_text(text: &str) -> Option<u32> {
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if !chars[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let start = index;
        while index < chars.len() && chars[index].is_ascii_digit() {
            index += 1;
        }
        let number: String = chars[start..index].iter().collect();
        let mut probe = index;
        while probe < chars.len() && chars[probe].is_whitespace() {
            probe += 1;
        }
        if probe < chars.len() && matches!(chars[probe], 'p' | 'P') {
            if let Ok(height) = number.parse::<u32>() {
                if (144..=8640).contains(&height) {
                    return Some(height);
                }
            }
        }
    }
    None
}

fn normalize_ext(raw: Option<String>, fallback: &str) -> String {
    let mut ext = raw
        .unwrap_or_default()
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if let Some(last) = ext.rsplit('/').next() {
        ext = last.to_string();
    }
    ext.retain(|ch| ch.is_ascii_alphanumeric());
    if ext.is_empty() || ext.len() > 8 {
        fallback.to_string()
    } else {
        ext
    }
}

fn safe_format_key(id: &str, index: usize) -> String {
    let cleaned: String = id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .take(24)
        .collect();
    if cleaned.is_empty() {
        format!("stream-{index}")
    } else {
        cleaned
    }
}

struct ExtractedStream {
    id: String,
    label: String,
    ext: String,
    kind: String,
    height: Option<u32>,
    filesize: Option<u64>,
    selector: String,
    needs_merge: bool,
}

fn build_engine_formats(
    prefix: &str,
    engine_label: &str,
    mut streams: Vec<ExtractedStream>,
) -> Vec<FormatOption> {
    streams.sort_by(|a, b| {
        b.height
            .unwrap_or(0)
            .cmp(&a.height.unwrap_or(0))
            .then_with(|| b.filesize.unwrap_or(0).cmp(&a.filesize.unwrap_or(0)))
            .then_with(|| a.label.cmp(&b.label))
    });
    let mut formats = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for stream in streams {
        let dedupe = (
            stream.height,
            stream.ext.clone(),
            stream.kind.clone(),
            stream.label.to_lowercase(),
        );
        if !seen.insert(dedupe) {
            continue;
        }
        let suffix = if stream.id.is_empty() {
            "default".to_string()
        } else {
            safe_format_key(&stream.id, formats.len())
        };
        let key = format!("{prefix}-{suffix}");
        if formats.iter().any(|f: &FormatOption| f.key == key) {
            continue;
        }
        let label_mid = stream.label.trim();
        let label = if label_mid.is_empty() {
            format!("{} · {}", engine_label, stream.ext.to_uppercase())
        } else if label_mid
            .to_lowercase()
            .contains(&stream.ext.to_lowercase())
        {
            label_mid.to_string()
        } else {
            format!("{} · {}", label_mid, stream.ext.to_uppercase())
        };
        let mut detail = vec![format!("{engine_label} 引擎")];
        if stream.needs_merge {
            detail.push("多段自动合并".to_string());
        }
        if let Some(size) = stream.filesize {
            detail.push(format!("约 {}", human_size(size)));
        }
        let ext = Some(stream.ext.clone());
        formats.push(FormatOption {
            key,
            label,
            detail: detail.join(" · "),
            selector: stream.selector,
            merge_ext: ext.clone(),
            ext,
            kind: stream.kind,
            height: stream.height,
            fps: None,
            filesize: stream.filesize,
            needs_merge: stream.needs_merge,
        });
        if formats.len() >= 8 {
            break;
        }
    }
    formats
}

/// Normalize Lux's `-j` JSON output (streams -> parts/urls).
pub fn parse_lux_info(raw: &Value, fallback_url: &str) -> Result<ParsedInfo, String> {
    let raw_type = as_string(raw.get("type"))
        .unwrap_or_else(|| "video".to_string())
        .to_lowercase();
    if raw_type == "image" {
        return Err("Lux 图片/图集链接暂不支持进入单文件下载队列".to_string());
    }
    let title = as_string(raw.get("title")).unwrap_or_else(|| "未命名视频".to_string());
    let webpage_url = as_string(raw.get("url")).unwrap_or_else(|| fallback_url.to_string());
    let source_id = derive_source_id(&webpage_url);
    let host = host_from_url(fallback_url);
    let mut streams = Vec::new();
    if let Some(map) = raw.get("streams").and_then(Value::as_object) {
        for (map_id, stream) in map {
            if !stream.is_object() {
                continue;
            }
            let id = as_string(stream.get("id"))
                .or_else(|| (!map_id.trim().is_empty()).then(|| map_id.clone()))
                .unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            let quality = as_string(stream.get("quality")).unwrap_or_else(|| id.clone());
            let parts = stream
                .get("parts")
                .or_else(|| stream.get("urls"))
                .and_then(Value::as_array);
            let parts_len = parts.map(Vec::len).unwrap_or(0);
            let mut size = as_u64(stream.get("size"));
            let mut part_size_sum = 0u64;
            let mut part_ext = None;
            let mut has_size = false;
            if let Some(parts) = parts {
                for part in parts {
                    if let Some(part_ext_value) = as_string(part.get("ext")) {
                        if part_ext.is_none() {
                            part_ext = Some(part_ext_value);
                        }
                    }
                    if let Some(part_size) = as_u64(part.get("size")) {
                        part_size_sum = part_size_sum.saturating_add(part_size);
                        has_size = true;
                    }
                }
            }
            if size.is_none() && has_size {
                size = Some(part_size_sum);
            }
            let ext = normalize_ext(
                as_string(stream.get("ext")).or(part_ext),
                if raw_type == "audio" { "m4a" } else { "mp4" },
            );
            if IMAGE_EXTS.contains(&ext.as_str()) {
                continue;
            }
            let kind = if raw_type == "audio" || AUDIO_EXTS.contains(&ext.as_str()) {
                "audio".to_string()
            } else {
                "video".to_string()
            };
            let height = parse_height_from_text(&quality);
            let needs_merge =
                parts_len > 1 || as_bool(stream.get("need_mux")) || as_bool(stream.get("NeedMux"));
            streams.push(ExtractedStream {
                id: id.clone(),
                label: quality,
                ext,
                kind,
                height,
                filesize: size,
                selector: id,
                needs_merge,
            });
        }
    }
    let formats = build_engine_formats("lux", "Lux", streams);
    if formats.is_empty() {
        return Err("Lux 未返回可用的视频/音频流".to_string());
    }
    let thumbnail_url = as_string(raw.get("thumbnail")).or_else(|| {
        raw.get("thumbnails")
            .and_then(Value::as_array)
            .and_then(|list| list.last())
            .and_then(|item| as_string(item.get("url")))
    });
    let duration = as_f64(raw.get("duration")).filter(|d| d.is_finite() && *d > 0.0);
    Ok(ParsedInfo {
        title: title.clone(),
        uploader: as_string(raw.get("uploader")),
        extractor: format!("lux:{host}"),
        source_id: source_id.clone(),
        thumbnail_url,
        duration_secs: duration,
        upload_date: as_string(raw.get("upload_date")),
        view_count: as_u64(raw.get("view_count")),
        description: as_string(raw.get("description")).map(|text| truncate_chars(&text, 1400)),
        is_live: false,
        webpage_url,
        formats,
        suggested_stem: build_output_stem(None, &title, &source_id),
        engine: "lux".to_string(),
    })
}

/// Normalize You-Get's `--json` output (streams map/array with src/container/size).
pub fn parse_youget_info(raw: &Value, fallback_url: &str) -> Result<ParsedInfo, String> {
    let title = as_string(raw.get("title")).unwrap_or_else(|| "未命名视频".to_string());
    let webpage_url = as_string(raw.get("url")).unwrap_or_else(|| fallback_url.to_string());
    let source_id = derive_source_id(&webpage_url);
    let host = host_from_url(fallback_url);
    let mut streams = Vec::new();
    let mut push_stream = |id_hint: &str, stream: &Value| {
        if !stream.is_object() {
            return;
        }
        let ext = normalize_ext(
            as_string(stream.get("container")).or_else(|| as_string(stream.get("ext"))),
            "mp4",
        );
        if IMAGE_EXTS.contains(&ext.as_str()) || ext == "m3u8" || ext == "mpd" {
            return;
        }
        let quality = as_string(stream.get("quality"))
            .or_else(|| as_string(stream.get("video_profile")))
            .filter(|value| !value.trim().is_empty() && !value.starts_with("__"))
            .unwrap_or_else(|| "最佳画质".to_string());
        let mut needs_merge = false;
        let src = stream.get("src").or_else(|| stream.get("urls"));
        if let Some(Value::Array(parts)) = src {
            if parts.iter().any(|part| part.is_array()) {
                needs_merge = true;
            }
        }
        let kind = if AUDIO_EXTS.contains(&ext.as_str()) {
            "audio".to_string()
        } else {
            "video".to_string()
        };
        let id = id_hint.trim();
        let is_default = id.is_empty() || id == "__default__";
        let selector = if is_default {
            String::new()
        } else {
            id.to_string()
        };
        streams.push(ExtractedStream {
            id: if is_default {
                "default".to_string()
            } else {
                id.to_string()
            },
            label: quality.clone(),
            ext,
            kind,
            height: parse_height_from_text(&quality),
            filesize: as_u64(stream.get("size")),
            selector,
            needs_merge,
        });
    };
    match raw.get("streams") {
        Some(Value::Object(map)) => {
            for (id, stream) in map {
                push_stream(id, stream);
            }
        }
        Some(Value::Array(list)) => {
            for (index, stream) in list.iter().enumerate() {
                let id = as_string(stream.get("id"))
                    .or_else(|| as_string(stream.get("format_id")))
                    .unwrap_or_else(|| index.to_string());
                push_stream(&id, stream);
            }
        }
        _ => {}
    }
    let formats = build_engine_formats("you-get", "You-Get", streams);
    if formats.is_empty() {
        return Err("You-Get 未返回可用的视频/音频流".to_string());
    }
    Ok(ParsedInfo {
        title: title.clone(),
        uploader: None,
        extractor: format!("you-get:{host}"),
        source_id: source_id.clone(),
        thumbnail_url: as_string(raw.get("thumbnail")),
        duration_secs: as_f64(raw.get("duration")).filter(|d| d.is_finite() && *d > 0.0),
        upload_date: None,
        view_count: None,
        description: None,
        is_live: false,
        webpage_url,
        formats,
        suggested_stem: build_output_stem(None, &title, &source_id),
        engine: "you-get".to_string(),
    })
}

/// Media category for fallback-engine results (which use non-yt-dlp JSON).
pub fn classify_fallback_kind(engine: &str, raw: &Value, info: &ParsedInfo) -> &'static str {
    if engine == "lux" {
        return match as_string(raw.get("type")).as_deref() {
            Some("image") => "image",
            Some("audio") => "audio",
            _ => "video",
        };
    }
    if !info.formats.is_empty() && info.formats.iter().all(|format| format.kind == "audio") {
        "audio"
    } else {
        "video"
    }
}

pub fn choose_format<'a>(
    info: &'a ParsedInfo,
    key: Option<&str>,
) -> Result<&'a FormatOption, CoreError> {
    let wanted = key
        .filter(|k| !k.trim().is_empty())
        .unwrap_or(FORMAT_BEST_MP4);
    info.formats
        .iter()
        .find(|f| f.key == wanted)
        .ok_or_else(|| CoreError::bad_request("所选下载格式不存在或已失效，请刷新后重试"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn author_prefix_and_sanitization_follow_the_rules() {
        assert_eq!(
            build_output_stem(Some("作者 小明"), "Hello: World?", "abc123"),
            "作者 小明 - Hello World [abc123]"
        );
        assert_eq!(build_output_stem(None, "Alpha", "alpha"), "Alpha [alpha]");
        assert_eq!(
            build_output_stem(Some("100% Real"), "50% Off", "id"),
            "100% Real - 50% Off [id]"
        );
        assert_eq!(escape_output_template("100% Real"), "100%% Real");
        // UTF-8 byte limits, not character limits.
        assert!(clean_component(&"作".repeat(40), 48).len() <= 48);
        assert!(clean_component(&"作".repeat(40), 48).ends_with('…'));
        assert_eq!(clean_component("  name...  ", 120), "name");
    }

    #[test]
    fn raw_metadata_builds_presets_and_candidate_formats() {
        let raw = json!({
            "id": "abc123",
            "title": "Demo Clip",
            "uploader": "Author",
            "extractor_key": "Youtube",
            "duration": 125.5,
            "view_count": 42,
            "webpage_url": "https://example.com/watch?v=abc123",
            "thumbnail": "https://example.com/thumb.jpg",
            "formats": [
                {"format_id": "137", "ext": "mp4", "height": 1080, "width": 1920, "fps": 30, "vcodec": "avc1.640028", "acodec": "none", "filesize": 104857600, "tbr": 900},
                {"format_id": "22", "ext": "mp4", "height": 720, "width": 1280, "fps": 30, "vcodec": "avc1.64001F", "acodec": "mp4a.40.2", "filesize": 52428800, "tbr": 600},
                {"format_id": "18", "ext": "mp4", "height": 360, "width": 640, "vcodec": "avc1", "acodec": "mp4a", "filesize": 12000000},
                {"format_id": "140", "ext": "m4a", "vcodec": "none", "acodec": "mp4a", "filesize": 2000000}
            ]
        });
        let info = parse_info_from_raw(&raw, "https://example.com/watch?v=abc123").unwrap();
        assert_eq!(info.extractor, "youtube");
        assert_eq!(info.suggested_stem, "Author - Demo Clip [abc123]");
        assert_eq!(info.formats[0].key, FORMAT_BEST_MP4);
        assert_eq!(info.formats.len(), 6); // 3 presets + 3 video candidates
        let f = choose_format(&info, Some("format-3")).unwrap();
        assert_eq!(f.selector, "137+ba/b");
        assert!(f.needs_merge);
        assert!(choose_format(&info, Some("nope")).is_err());
        assert_eq!(info.duration_secs, Some(125.5));
    }

    #[test]
    fn playlist_json_is_rejected() {
        let raw = json!({"_type": "playlist", "id": "pl", "entries": []});
        assert!(parse_info_from_raw(&raw, "https://example.com/list").is_err());
    }

    #[test]
    fn classifies_video_image_audio_and_other_metadata() {
        let video = json!({
            "formats": [
                {"ext": "mp4", "vcodec": "avc1", "acodec": "mp4a"},
                {"ext": "m4a", "vcodec": "none", "acodec": "mp4a"}
            ]
        });
        assert_eq!(classify_media_kind(&video), "video");
        let image = json!({
            "formats": [{"ext": "jpg", "vcodec": "none", "acodec": "none"}]
        });
        assert_eq!(classify_media_kind(&image), "image");
        let image_top = json!({"ext": "webp", "url": "https://example.com/a.webp"});
        assert_eq!(classify_media_kind(&image_top), "image");
        let audio = json!({
            "formats": [{"ext": "mp3", "vcodec": "none", "acodec": "mp3"}]
        });
        assert_eq!(classify_media_kind(&audio), "audio");
        let other = json!({
            "formats": [{"ext": "bin", "vcodec": "none", "acodec": "none"}]
        });
        assert_eq!(classify_media_kind(&other), "other");
        assert_eq!(classify_media_kind(&json!({})), "video");
    }

    #[test]
    fn lux_json_builds_engine_formats_and_kind() {
        let raw = json!({
            "url": "https://www.bilibili.com/video/BV1demo1234",
            "site": "哔哩哔哩 bilibili.com",
            "title": "Lux Demo",
            "type": "video",
            "streams": {
                "64": {
                    "id": "64",
                    "quality": "高清 720P",
                    "size": 800000,
                    "ext": "mp4",
                    "parts": [{"url": "https://example.invalid/720.mp4", "size": 800000, "ext": "mp4"}]
                },
                "80": {
                    "id": "80",
                    "quality": "高清 1080P",
                    "ext": "mp4",
                    "parts": [
                        {"url": "https://example.invalid/1080-1.mp4", "size": 600000, "ext": "mp4"},
                        {"url": "https://example.invalid/1080-2.mp4", "size": 600000, "ext": "mp4"}
                    ]
                }
            }
        });
        let info = parse_lux_info(&raw, "https://www.bilibili.com/video/BV1demo1234").unwrap();
        assert_eq!(info.engine, "lux");
        assert_eq!(info.source_id, "BV1demo1234");
        assert_eq!(info.extractor, "lux:www.bilibili.com");
        assert_eq!(info.formats.len(), 2);
        assert_eq!(info.formats[0].selector, "80");
        assert_eq!(info.formats[0].height, Some(1080));
        assert_eq!(info.formats[0].filesize, Some(1200000));
        assert!(info.formats[0].needs_merge);
        assert_eq!(classify_fallback_kind("lux", &raw, &info), "video");
        assert_eq!(
            classify_fallback_kind("lux", &json!({"type": "audio"}), &info),
            "audio"
        );
        assert!(parse_lux_info(
            &json!({"type": "image", "title": "pics", "streams": {}}),
            "https://example.com/photos"
        )
        .is_err());
    }

    #[test]
    fn youget_json_builds_engine_formats_with_default_and_stream_ids() {
        let raw = json!({
            "url": "https://v.qq.com/x/page/demo123456.html",
            "title": "YouGet Demo",
            "site": "腾讯视频",
            "streams": {
                "__default__": {
                    "container": "mp4",
                    "size": 600000,
                    "src": ["https://example.invalid/default.mp4"],
                    "video_profile": "__default__"
                },
                "1080": {
                    "container": "mp4",
                    "size": 900000,
                    "quality": "1080P",
                    "src": ["https://example.invalid/1080.mp4"]
                }
            }
        });
        let info = parse_youget_info(&raw, "https://v.qq.com/x/page/demo123456.html").unwrap();
        assert_eq!(info.engine, "you-get");
        assert_eq!(info.formats.len(), 2);
        assert_eq!(info.formats[0].selector, "1080");
        assert_eq!(info.formats[0].height, Some(1080));
        let default = info
            .formats
            .iter()
            .find(|format| format.key == "you-get-default")
            .unwrap();
        assert_eq!(default.selector, "");
        assert_eq!(classify_fallback_kind("you-get", &raw, &info), "video");
        let audio_only = json!({
            "title": "Audio",
            "streams": {"__default__": {"container": "mp3", "src": "https://example.invalid/a.mp3"}}
        });
        let audio_info = parse_youget_info(&audio_only, "https://example.com/a").unwrap();
        assert_eq!(
            classify_fallback_kind("you-get", &audio_only, &audio_info),
            "audio"
        );
    }

    #[test]
    fn derives_stable_source_ids_for_fallback_engines() {
        assert_eq!(
            derive_source_id("https://www.youtube.com/watch?v=abc123XYZ_-"),
            "abc123XYZ_-"
        );
        assert_eq!(
            derive_source_id("https://www.bilibili.com/video/BV1xx411c7mD"),
            "BV1xx411c7mD"
        );
        let first = derive_source_id("https://example.com/share/xyz");
        let second = derive_source_id("https://example.com/share/xyz");
        assert_eq!(first, second);
        assert!(first.starts_with("url-"));
    }
}
