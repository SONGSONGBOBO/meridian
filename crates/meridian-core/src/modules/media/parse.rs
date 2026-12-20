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
    as_f64(v).and_then(|n| if n.is_finite() && n >= 0.0 { Some(n as u64) } else { None })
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
            .then_with(|| b.fps.unwrap_or(0.0).partial_cmp(&a.fps.unwrap_or(0.0)).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| b.has_audio.cmp(&a.has_audio))
            .then_with(|| b.tbr.partial_cmp(&a.tbr).unwrap_or(std::cmp::Ordering::Equal))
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
        raw.get("thumbnails").and_then(Value::as_array).and_then(|list| {
            list.iter()
                .rev()
                .find_map(|t| as_string(t.get("url")))
        })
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
    })
}

pub fn choose_format<'a>(info: &'a ParsedInfo, key: Option<&str>) -> Result<&'a FormatOption, CoreError> {
    let wanted = key.filter(|k| !k.trim().is_empty()).unwrap_or(FORMAT_BEST_MP4);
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
}
