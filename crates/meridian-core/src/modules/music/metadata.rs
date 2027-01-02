use super::{error, Result, Song};
use image::{ImageFormat, ImageReader, Limits};
use lofty::{
    config::{ParseOptions, ParsingMode},
    file::{AudioFile, TaggedFile, TaggedFileExt},
    probe::Probe,
    tag::{Accessor, ItemKey},
};
use std::{
    io::{Cursor, Read},
    path::{Path, PathBuf},
};

fn tags(path: &Path, art: bool) -> Option<TaggedFile> {
    let opts = ParseOptions::new()
        .read_cover_art(art)
        .parsing_mode(ParsingMode::Relaxed);
    std::panic::catch_unwind(|| Probe::open(path).ok()?.options(opts).read().ok())
        .ok()
        .flatten()
}

fn clean(value: &str) -> String {
    value
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(256)
        .collect()
}

pub(super) fn read(path: &Path) -> Song {
    let name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("未命名");
    let (artist, title) = name.split_once(" - ").unwrap_or(("", name));
    let folder = path
        .parent()
        .and_then(Path::file_name)
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let mut song = Song {
        title: clean(title),
        artist: clean(artist),
        album: clean(folder),
        quality: path
            .extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_uppercase(),
        ..Default::default()
    };
    if let Some(file) = tags(path, false) {
        let props = file.properties();
        song.duration = props.duration().as_secs_f64();
        if let Some(rate) = props.audio_bitrate().filter(|v| *v > 0) {
            song.quality.push_str(&format!(" · {rate} kbps"));
        }
        if let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) {
            if let Some(v) = tag.title().filter(|v| !v.trim().is_empty()) {
                song.title = clean(&v);
            }
            if let Some(v) = tag.artist().filter(|v| !v.trim().is_empty()) {
                song.artist = clean(&v);
            }
            if let Some(v) = tag.album().filter(|v| !v.trim().is_empty()) {
                song.album = clean(&v);
            }
            song.album_artist = clean(tag.get_string(ItemKey::AlbumArtist).unwrap_or(""));
            song.disc = tag.disk().unwrap_or(0);
            song.number = tag.track().unwrap_or(0);
            song.recording = clean(tag.get_string(ItemKey::Isrc).unwrap_or(""));
        }
    }
    if song.album_artist.is_empty() {
        song.album_artist.clone_from(&song.artist);
    }
    song
}

// Sidecars must be regular sibling files. Never follow a symlink outside the album.
fn sibling(audio: &Path, path: &Path) -> Option<PathBuf> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return None;
    }
    let resolved = path.canonicalize().ok()?;
    (resolved.parent() == audio.parent()).then_some(resolved)
}

fn bounded(path: &Path, max: u64) -> Option<Vec<u8>> {
    let f = std::fs::File::open(path).ok()?;
    if f.metadata().ok()?.len() > max {
        return None;
    }
    let mut buf = Vec::new();
    f.take(max + 1).read_to_end(&mut buf).ok()?;
    (buf.len() as u64 <= max).then_some(buf)
}

pub(super) fn lyrics(audio: &Path) -> Option<String> {
    const MAX: u64 = 512 * 1024;
    for ext in ["lrc", "LRC"] {
        if let Some(raw) = sibling(audio, &audio.with_extension(ext)).and_then(|p| bounded(&p, MAX))
        {
            if let Ok(text) = String::from_utf8(raw) {
                return Some(text.trim_start_matches('\u{feff}').to_string());
            }
        }
    }
    let file = tags(audio, false)?;
    for tag in file.tags() {
        if let Some(t) = tag
            .get_string(ItemKey::Lyrics)
            .or_else(|| tag.get_string(ItemKey::UnsyncLyrics))
            .filter(|s| s.len() <= MAX as usize)
        {
            return Some(t.to_owned());
        }
    }
    None
}

pub(super) fn cover(audio: &Path, size: u32) -> Option<Vec<u8>> {
    const MAX: u64 = 10 * 1024 * 1024;
    let picture = [
        "cover.jpg",
        "cover.png",
        "folder.jpg",
        "front.jpg",
        "Cover.jpg",
    ]
    .iter()
    .find_map(|name| {
        let p = sibling(audio, &audio.with_file_name(name))?;
        bounded(&p, MAX)
    })
    .or_else(|| {
        let file = tags(audio, true)?;
        let picture = file
            .tags()
            .iter()
            .flat_map(|t| t.pictures())
            .find(|p| p.data().len() as u64 <= MAX)?;
        Some(picture.data().to_vec())
    })?;
    thumbnail(&picture, size).ok()
}

pub fn thumbnail(bytes: &[u8], size: u32) -> Result<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(48 * 1024 * 1024);
    limits.max_image_width = Some(5000);
    limits.max_image_height = Some(5000);
    reader.limits(limits);
    let image = reader
        .decode()
        .map_err(|_| error("封面不是受支持的 JPEG 或 PNG，或尺寸过大"))?;
    let width = size.clamp(48, 720);
    let mut out = Cursor::new(Vec::new());
    image
        .thumbnail(width, width)
        .to_rgb8()
        .write_to(&mut out, ImageFormat::Jpeg)
        .map_err(|_| error("无法转换封面"))?;
    Ok(out.into_inner())
}

pub fn verify_audio(path: &Path) -> bool {
    audio_extension(path).is_some()
}

pub fn audio_extension(path: &Path) -> Option<&'static str> {
    use lofty::file::FileType;
    // Determine the actual container from bytes, not the extension supplied by a source.
    std::panic::catch_unwind(|| {
        let file = std::io::BufReader::new(std::fs::File::open(path).ok()?);
        let probe = Probe::new(file)
            .options(ParseOptions::new().read_cover_art(false).read_tags(false))
            .guess_file_type()
            .ok()?;
        let parsed = probe.read().ok()?;
        if parsed.properties().duration().is_zero() {
            return None;
        }
        Some(match parsed.file_type() {
            FileType::Aac => "aac",
            FileType::Aiff => "aiff",
            FileType::Flac => "flac",
            FileType::Mpeg => "mp3",
            FileType::Mp4 => "m4a",
            FileType::Opus => "opus",
            FileType::Vorbis => "ogg",
            FileType::Wav => "wav",
            _ => return None,
        })
    })
    .ok()
    .flatten()
}
