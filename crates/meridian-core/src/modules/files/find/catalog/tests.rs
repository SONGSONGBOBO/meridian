use super::index::name_bytes_for;
use super::snapshot::{ENTRY_DISK_BYTES, HEADER_BYTES, SNAPSHOT_MAGIC, SNAPSHOT_VERSION};
use super::*;
use std::io::{self, Cursor, Write};
use std::time::Instant;

fn sample_catalog() -> Catalog {
    let mut catalog = Catalog::new();
    let docs = catalog.push(ROOT, "Docs", true).unwrap();
    let media = catalog.push(docs, "Media", true).unwrap();
    let chinese = catalog.push(ROOT, "中文目录", true).unwrap();
    catalog.push(media, "Holiday.MP4", false).unwrap();
    catalog.push(media, "Song.MP3", false).unwrap();
    catalog.push(media, "Photo.JPG", false).unwrap();
    catalog.push(media, "Show.MP4", true).unwrap();
    catalog.push(docs, "Final_Report.pdf", false).unwrap();
    catalog.push(chinese, "年度报告.txt", false).unwrap();
    catalog.push(chinese, "Été_Notes.txt", false).unwrap();
    assert_eq!(catalog.counts(), (6, 4));
    catalog
}

fn snapshot_bytes(catalog: &Catalog) -> Vec<u8> {
    let mut output = Vec::new();
    catalog.save(&mut output).unwrap();
    output
}

fn load_bytes(bytes: &[u8]) -> io::Result<Catalog> {
    Catalog::load(&mut Cursor::new(bytes))
}

fn patch_u16(bytes: &mut [u8], offset: usize, value: u16) {
    bytes[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
}

fn patch_u32(bytes: &mut [u8], offset: usize, value: u32) {
    bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

fn patch_u64(bytes: &mut [u8], offset: usize, value: u64) {
    bytes[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

fn get_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn get_u64(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7],
    ])
}

fn raw_snapshot(entries: &[(u32, &[u8], u8, u8)]) -> Vec<u8> {
    let mut pool = Vec::new();
    let mut header = [0u8; HEADER_BYTES];
    header[0..8].copy_from_slice(&SNAPSHOT_MAGIC);
    patch_u32(&mut header, 8, SNAPSHOT_VERSION);
    patch_u32(&mut header, 12, entries.len() as u32);
    let mut files = 0u64;
    let mut dirs = 0u64;
    let mut body = Vec::with_capacity(entries.len() * ENTRY_DISK_BYTES);
    for &(parent, name, flags, reserved) in entries {
        let mut encoded = [0u8; ENTRY_DISK_BYTES];
        patch_u32(&mut encoded, 0, parent);
        patch_u32(&mut encoded, 4, pool.len() as u32);
        patch_u16(&mut encoded, 8, name.len() as u16);
        encoded[10] = flags;
        encoded[11] = reserved;
        body.extend_from_slice(&encoded);
        pool.extend_from_slice(name);
        if flags & FLAG_DIR != 0 {
            dirs += 1;
        } else {
            files += 1;
        }
    }
    patch_u32(&mut header, 16, pool.len() as u32);
    patch_u64(&mut header, 24, files);
    patch_u64(&mut header, 32, dirs);
    patch_u64(&mut header, 40, (body.len() + pool.len()) as u64);
    let mut output = Vec::with_capacity(HEADER_BYTES + body.len() + pool.len());
    output.extend_from_slice(&header);
    output.extend_from_slice(&body);
    output.extend_from_slice(&pool);
    output
}

#[test]
fn push_counts_scan_order_and_invalid_components() {
    let catalog = sample_catalog();
    assert_eq!(ROOT, u32::MAX);
    assert_eq!(catalog.counts(), (6, 4));
    let (paths, truncated) = catalog.search("", "", "", 100);
    assert!(!truncated);
    assert_eq!(
        paths,
        vec![
            "Docs",
            "Docs/Media",
            "中文目录",
            "Docs/Media/Holiday.MP4",
            "Docs/Media/Song.MP3",
            "Docs/Media/Photo.JPG",
            "Docs/Media/Show.MP4",
            "Docs/Final_Report.pdf",
            "中文目录/年度报告.txt",
            "中文目录/Été_Notes.txt",
        ]
    );

    let mut catalog = Catalog::new();
    let directory = catalog.push(ROOT, "dir", true).unwrap();
    let file = catalog.push(directory, "file.txt", false).unwrap();
    assert_ne!(directory, file);
    assert!(catalog.push(ROOT, "dir", true).is_err());
    assert!(catalog.push(directory, "file.txt", false).is_err());
    assert!(catalog.push(ROOT, "", false).is_err());
    assert!(catalog.push(ROOT, ".", false).is_err());
    assert!(catalog.push(ROOT, "..", true).is_err());
    assert!(catalog.push(ROOT, "a/b", false).is_err());
    assert!(catalog.push(ROOT, "a\\b", false).is_err());
    assert!(catalog.push(ROOT, "a:b", false).is_err());
    assert!(catalog.push(ROOT, "a\0b", false).is_err());
    assert!(catalog.push(ROOT, "line\nbreak", false).is_err());
    assert!(catalog
        .push(ROOT, &"x".repeat(MAX_NAME_CHARS + 1), false)
        .is_err());
    assert!(catalog.push(9999, "orphan", false).is_err());
    assert!(catalog.push(file, "child", false).is_err());
}

#[test]
fn search_handles_case_paths_chinese_and_non_ascii_folding() {
    let catalog = sample_catalog();
    assert_eq!(
        catalog.search("REPORT", "", "", 20).0,
        vec!["Docs/Final_Report.pdf"]
    );
    assert_eq!(
        catalog.search("年度", "", "", 20).0,
        vec!["中文目录/年度报告.txt"]
    );
    assert_eq!(
        catalog.search("été", "", "", 20).0,
        vec!["中文目录/Été_Notes.txt"]
    );
    assert_eq!(
        catalog.search("ÉTÉ", "", "", 20).0,
        vec!["中文目录/Été_Notes.txt"]
    );
    assert!(catalog
        .search("definitely-missing", "", "", 20)
        .0
        .is_empty());
    assert_eq!(
        catalog.search("docs/med", "", "", 20).0,
        vec![
            "Docs/Media",
            "Docs/Media/Holiday.MP4",
            "Docs/Media/Song.MP3",
            "Docs/Media/Photo.JPG",
            "Docs/Media/Show.MP4",
        ]
    );
    assert_eq!(
        catalog.search("MEDIA/holiday", "", "", 20).0,
        vec!["Docs/Media/Holiday.MP4"]
    );
    assert_eq!(
        catalog.search("中文目录/ÉTÉ", "", "", 20).0,
        vec!["中文目录/Été_Notes.txt"]
    );
}

#[test]
fn ascii_fast_path_preserves_unicode_special_lowerings() {
    let mut catalog = Catalog::new();
    catalog.push(ROOT, "İstanbul.txt", false).unwrap();
    catalog.push(ROOT, "Kelvin.txt", false).unwrap();
    catalog.push(ROOT, "中文abc.txt", false).unwrap();
    let directory = catalog.push(ROOT, "dir", true).unwrap();
    catalog.push(directory, "K", false).unwrap();

    let with_i = vec!["İstanbul.txt", "Kelvin.txt", "dir"];
    assert_eq!(catalog.search("i", "", "", 20).0, with_i);
    assert_eq!(catalog.search("I", "", "", 20).0, with_i);
    assert_eq!(
        catalog.search("i\u{307}stanbul", "", "", 20).0,
        vec!["İstanbul.txt"]
    );
    assert!(catalog.search("istanbul", "", "", 20).0.is_empty());
    assert_eq!(
        catalog.search("stanbul", "", "", 20).0,
        vec!["İstanbul.txt"]
    );
    assert_eq!(
        catalog.search("k", "", "", 20).0,
        vec!["Kelvin.txt", "dir/K"]
    );
    assert_eq!(catalog.search("kelvin", "", "", 20).0, vec!["Kelvin.txt"]);
    assert_eq!(catalog.search("abc", "", "", 20).0, vec!["中文abc.txt"]);
    assert_eq!(catalog.search("dir/k", "", "", 20).0, vec!["dir/K"]);
}

#[test]
fn within_limits_to_strict_descendants() {
    let catalog = sample_catalog();
    assert_eq!(
        catalog.search("", "Docs/Media", "", 20).0,
        vec![
            "Docs/Media/Holiday.MP4",
            "Docs/Media/Song.MP3",
            "Docs/Media/Photo.JPG",
            "Docs/Media/Show.MP4",
        ]
    );
    assert_eq!(
        catalog.search("", "docs/media", "", 20).0,
        vec![
            "Docs/Media/Holiday.MP4",
            "Docs/Media/Song.MP3",
            "Docs/Media/Photo.JPG",
            "Docs/Media/Show.MP4",
        ]
    );
    assert_eq!(
        catalog.search("", "中文目录", "", 20).0,
        vec!["中文目录/年度报告.txt", "中文目录/Été_Notes.txt"]
    );
    assert_eq!(
        catalog.search("media/holiday", "Docs", "", 20).0,
        vec!["Docs/Media/Holiday.MP4"]
    );
    assert!(catalog
        .search("", "Docs/Final_Report.pdf", "", 20)
        .0
        .is_empty());
    assert!(catalog.search("", "missing", "", 20).0.is_empty());
    assert!(catalog.search("", "Doc", "", 20).0.is_empty());
    assert_eq!(catalog.search("", "/Docs/Media/", "", 20).0.len(), 4);
}

#[test]
fn kind_filters_use_cached_types_and_exclude_directories() {
    let catalog = sample_catalog();
    assert_eq!(
        catalog.search("", "", "video", 20).0,
        vec!["Docs/Media/Holiday.MP4"]
    );
    assert_eq!(
        catalog.search("", "", "audio", 20).0,
        vec!["Docs/Media/Song.MP3"]
    );
    assert_eq!(
        catalog.search("", "", "image", 20).0,
        vec!["Docs/Media/Photo.JPG"]
    );
    assert_eq!(
        catalog.search("", "", "folder", 20).0,
        vec!["Docs", "Docs/Media", "中文目录", "Docs/Media/Show.MP4",]
    );
    assert_eq!(
        catalog.search("", "", "file", 20).0,
        vec![
            "Docs/Media/Holiday.MP4",
            "Docs/Media/Song.MP3",
            "Docs/Media/Photo.JPG",
            "Docs/Final_Report.pdf",
            "中文目录/年度报告.txt",
            "中文目录/Été_Notes.txt",
        ]
    );
    assert!(catalog.search("", "", "archive", 20).0.is_empty());
    assert!(catalog.search("Show.MP4", "", "video", 20).0.is_empty());
    assert_eq!(
        catalog.search("show", "", "folder", 20).0,
        vec!["Docs/Media/Show.MP4"]
    );
}

#[test]
fn limit_and_truncation_follow_contract() {
    let catalog = sample_catalog();
    let (paths, truncated) = catalog.search("", "", "folder", 2);
    assert_eq!(paths, vec!["Docs", "Docs/Media"]);
    assert!(truncated);

    let (paths, truncated) = catalog.search("", "", "folder", 4);
    assert_eq!(paths.len(), 4);
    assert!(!truncated);

    let (paths, truncated) = catalog.search("", "", "", 0);
    assert!(paths.is_empty());
    assert!(truncated);

    let (paths, truncated) = catalog.search("not-there", "", "", 0);
    assert!(paths.is_empty());
    assert!(!truncated);
}

#[test]
fn apply_change_creates_updates_removes_and_rejects_ambiguity() {
    let mut catalog = Catalog::new();
    let docs = catalog.push(ROOT, "Docs", true).unwrap();
    catalog.push(docs, "Old.txt", false).unwrap();

    assert!(catalog.apply_change("Docs/New.MP4", true));
    assert_eq!(catalog.counts(), (2, 1));
    assert_eq!(catalog.search("New", "", "", 20).0, vec!["Docs/New.MP4"]);
    assert_eq!(catalog.search("", "", "video", 20).0, vec!["Docs/New.MP4"]);

    assert!(catalog.apply_change("Docs/New.MP4", true));
    assert_eq!(catalog.counts(), (2, 1));

    assert!(catalog.apply_change("Docs/New.MP4", false));
    assert_eq!(catalog.counts(), (1, 1));
    assert!(catalog.search("New", "", "", 20).0.is_empty());

    assert!(!catalog.apply_change("Docs/New.MP4", false));
    assert!(!catalog.apply_change("Docs", true));
    assert!(!catalog.apply_change("Docs", false));
    assert!(!catalog.apply_change("Missing/file.txt", true));
    assert!(!catalog.apply_change("Docs/Old.txt/child.txt", true));
    assert!(catalog.apply_change("RootFile.txt", true));
    assert_eq!(
        catalog.search("RootFile", "", "", 20).0,
        vec!["RootFile.txt"]
    );
    assert!(catalog.apply_change("RootFile.txt", false));

    for invalid in [
        "",
        "/Root.txt",
        "Docs//x.txt",
        "Docs/../x.txt",
        "Docs/./x.txt",
        "Docs\\x.txt",
        "Docs/\0x.txt",
    ] {
        assert!(!catalog.apply_change(invalid, true), "{invalid:?}");
    }

    assert!(catalog.apply_change("Docs/Case.txt", true));
    assert!(!catalog.apply_change("Docs/case.txt", true));
    assert!(!catalog.apply_change("Docs/case.txt", false));
    assert_eq!(catalog.counts(), (2, 1));
}

#[test]
fn apply_change_reuses_tombstones_and_enforces_sparse_bounds() {
    let mut catalog = Catalog::new();
    catalog.push(ROOT, "Cycle.txt", false).unwrap();
    let entries_after_initial = catalog.entries.len();
    for _ in 0..32 {
        assert!(catalog.apply_change("Cycle.txt", false));
        assert_eq!(catalog.counts(), (0, 0));
        assert!(catalog.apply_change("Cycle.txt", true));
        assert_eq!(catalog.counts(), (1, 0));
        assert_eq!(catalog.entries.len(), entries_after_initial);
    }

    let mut bounded = Catalog::new();
    let total = MAX_PENDING_REMOVALS + 2;
    for index in 0..total {
        bounded
            .push(ROOT, &format!("remove_{index:04}.txt"), false)
            .unwrap();
    }
    for index in 0..MAX_PENDING_REMOVALS {
        assert!(bounded.apply_change(&format!("remove_{index:04}.txt"), false));
    }
    assert!(!bounded.apply_change(&format!("remove_{MAX_PENDING_REMOVALS:04}.txt"), false));
    assert_eq!(bounded.counts(), (2, 0));
}

#[test]
fn snapshot_roundtrip_and_sparse_compaction() {
    let mut catalog = sample_catalog();
    let original_bytes = snapshot_bytes(&catalog);
    assert_eq!(original_bytes, snapshot_bytes(&catalog));
    let loaded = load_bytes(&original_bytes).unwrap();
    assert_eq!(loaded.counts(), catalog.counts());
    assert!(loaded.memory_bytes() >= original_bytes.len() as u64);
    for (query, within, kind, limit) in [
        ("", "", "", 100),
        ("report", "", "", 20),
        ("été", "", "", 20),
        ("media/holiday", "", "", 20),
        ("", "Docs/Media", "", 20),
        ("", "", "video", 20),
        ("", "", "file", 20),
    ] {
        assert_eq!(
            loaded.search(query, within, kind, limit),
            catalog.search(query, within, kind, limit)
        );
    }

    assert!(catalog.apply_change("Docs/Media/Holiday.MP4", false));
    assert!(catalog.apply_change("中文目录/Été_Notes.txt", false));
    assert!(catalog.apply_change("Docs/Media/Added.MP3", true));
    let compacted = snapshot_bytes(&catalog);
    assert!(compacted.len() < original_bytes.len());
    let mut loaded = load_bytes(&compacted).unwrap();
    assert_eq!(loaded.counts(), (5, 4));
    assert!(loaded.search("Holiday", "", "", 20).0.is_empty());
    assert_eq!(
        loaded.search("Added", "", "", 20).0,
        vec!["Docs/Media/Added.MP3"]
    );
    assert_eq!(loaded.search("été", "", "", 20).0, Vec::<String>::new());
    assert_eq!(snapshot_bytes(&loaded), compacted);

    let docs_id = loaded
        .entries
        .iter()
        .enumerate()
        .find_map(|(id, _)| {
            if name_bytes_for(&loaded.entries, &loaded.name_pool, id as u32) == b"Docs" {
                Some(id as u32)
            } else {
                None
            }
        })
        .unwrap();
    loaded.push(docs_id, "AfterLoad.txt", false).unwrap();
    assert_eq!(
        loaded.search("AfterLoad", "", "", 20).0,
        vec!["Docs/AfterLoad.txt"]
    );
}

#[test]
fn snapshot_rejects_truncation_and_header_corruption() {
    let bytes = snapshot_bytes(&sample_catalog());
    for length in [
        0,
        1,
        7,
        HEADER_BYTES - 1,
        HEADER_BYTES,
        49,
        100,
        bytes.len() - 1,
    ] {
        assert!(load_bytes(&bytes[..length]).is_err(), "length {length}");
    }

    let mut trailing = bytes.clone();
    trailing.push(0);
    assert!(load_bytes(&trailing).is_err());

    let mut wrong_magic = bytes.clone();
    wrong_magic[0] ^= 0xff;
    assert!(load_bytes(&wrong_magic).is_err());

    let mut wrong_version = bytes.clone();
    patch_u32(&mut wrong_version, 8, SNAPSHOT_VERSION + 1);
    assert!(load_bytes(&wrong_version).is_err());

    let mut nonzero_flags = bytes.clone();
    patch_u32(&mut nonzero_flags, 20, 1);
    assert!(load_bytes(&nonzero_flags).is_err());

    let mut bad_count = bytes.clone();
    patch_u64(&mut bad_count, 24, get_u64(&bytes, 24) + 1);
    assert!(load_bytes(&bad_count).is_err());

    let mut bad_payload = bytes.clone();
    patch_u64(&mut bad_payload, 40, get_u64(&bytes, 40) + 1);
    assert!(load_bytes(&bad_payload).is_err());

    let mut bad_pool_len = bytes.clone();
    patch_u32(&mut bad_pool_len, 16, get_u32(&bytes, 16) + 1);
    assert!(load_bytes(&bad_pool_len).is_err());

    let mut too_many_entries = bytes.clone();
    patch_u32(&mut too_many_entries, 12, (MAX_ENTRIES + 1) as u32);
    patch_u64(&mut too_many_entries, 24, (MAX_ENTRIES + 1) as u64);
    patch_u64(&mut too_many_entries, 32, 0);
    assert!(load_bytes(&too_many_entries).is_err());

    let mut too_large_pool = bytes.clone();
    patch_u32(&mut too_large_pool, 16, (MAX_NAME_POOL_BYTES + 1) as u32);
    assert!(load_bytes(&too_large_pool).is_err());

    let mut huge_truncated = bytes[..HEADER_BYTES].to_vec();
    patch_u32(&mut huge_truncated, 12, MAX_ENTRIES as u32);
    patch_u32(&mut huge_truncated, 16, 0);
    patch_u64(&mut huge_truncated, 24, MAX_ENTRIES as u64);
    patch_u64(&mut huge_truncated, 32, 0);
    patch_u64(
        &mut huge_truncated,
        40,
        (MAX_ENTRIES as u64) * ENTRY_DISK_BYTES as u64,
    );
    let started = Instant::now();
    assert!(load_bytes(&huge_truncated).is_err());
    assert!(started.elapsed().as_secs() < 5);
}

#[test]
fn snapshot_rejects_invalid_entries_names_and_hierarchy() {
    let entry_flags = FLAG_ALIVE | FLAG_DIR | FLAG_ALL_ASCII | FLAG_ASCII_LOWER;
    let file_flags = FLAG_ALIVE | FLAG_ALL_ASCII | FLAG_ASCII_LOWER;

    let base = raw_snapshot(&[(ROOT, b"ab", entry_flags, 0)]);
    assert!(load_bytes(&base).is_ok());

    let mut reserved = base.clone();
    reserved[HEADER_BYTES + 11] = 1;
    assert!(load_bytes(&reserved).is_err());

    let mut bad_flags = base.clone();
    bad_flags[HEADER_BYTES + 10] |= 1 << 7;
    assert!(load_bytes(&bad_flags).is_err());

    let mut dead_entry = base.clone();
    dead_entry[HEADER_BYTES + 10] &= !FLAG_ALIVE;
    assert!(load_bytes(&dead_entry).is_err());

    let mut lying_ascii = base.clone();
    lying_ascii[HEADER_BYTES + 10] &= !FLAG_ALL_ASCII;
    assert!(load_bytes(&lying_ascii).is_err());

    let mut zero_length = base.clone();
    patch_u16(&mut zero_length, HEADER_BYTES + 8, 0);
    assert!(load_bytes(&zero_length).is_err());

    let mut huge_name = base.clone();
    patch_u16(
        &mut huge_name,
        HEADER_BYTES + 8,
        (MAX_NAME_BYTES + 1) as u16,
    );
    assert!(load_bytes(&huge_name).is_err());

    let mut bad_offset = base.clone();
    patch_u32(&mut bad_offset, HEADER_BYTES + 4, 1);
    assert!(load_bytes(&bad_offset).is_err());

    let mut invalid_utf8 = base.clone();
    let pool_start = HEADER_BYTES + ENTRY_DISK_BYTES;
    invalid_utf8[pool_start] = 0xff;
    assert!(load_bytes(&invalid_utf8).is_err());

    for bad_component in [b"/b".as_slice(), b"\\b", b":b", b".\0", b"\nb"] {
        let mut bytes = base.clone();
        bytes[pool_start..pool_start + 2].copy_from_slice(bad_component);
        assert!(load_bytes(&bytes).is_err());
    }

    let mut dotdot = raw_snapshot(&[(ROOT, b"ok", entry_flags, 0)]);
    let dotdot_pool = HEADER_BYTES + ENTRY_DISK_BYTES;
    dotdot[dotdot_pool..dotdot_pool + 2].copy_from_slice(b"..");
    assert!(load_bytes(&dotdot).is_err());

    let duplicate_parent = raw_snapshot(&[
        (ROOT, b"P", entry_flags, 0),
        (0, b"A", entry_flags, 0),
        (ROOT, b"Q", entry_flags, 0),
        (2, b"A", entry_flags, 0),
    ]);
    let mut duplicate = duplicate_parent.clone();
    patch_u32(&mut duplicate, HEADER_BYTES + ENTRY_DISK_BYTES, ROOT);
    patch_u32(&mut duplicate, HEADER_BYTES + 3 * ENTRY_DISK_BYTES, ROOT);
    assert!(load_bytes(&duplicate).is_err());

    let hierarchy = raw_snapshot(&[
        (ROOT, b"P", entry_flags, 0),
        (0, b"D", entry_flags, 0),
        (1, b"F", file_flags, 0),
    ]);
    let mut parent_after_child = hierarchy.clone();
    patch_u32(&mut parent_after_child, HEADER_BYTES + ENTRY_DISK_BYTES, 2);
    assert!(load_bytes(&parent_after_child).is_err());

    let parent_is_file = raw_snapshot(&[
        (ROOT, b"P", entry_flags, 0),
        (0, b"F", file_flags, 0),
        (1, b"X", file_flags, 0),
    ]);
    assert!(load_bytes(&parent_is_file).is_err());
}

#[test]
fn snapshot_rejects_depth_before_recursion() {
    let mut entries = Vec::new();
    let mut pool = Vec::new();
    for depth in 0..=MAX_DEPTH {
        entries.push(Entry {
            parent: if depth == 0 { ROOT } else { (depth - 1) as u32 },
            name_offset: depth as u32,
            name_len: 1,
            flags: FLAG_ALIVE | FLAG_DIR | FLAG_ALL_ASCII | FLAG_ASCII_LOWER,
            media_kind: MEDIA_OTHER,
        });
        pool.push(b'a');
    }
    let invalid = Catalog {
        entries,
        name_pool: pool,
        child_index: Vec::new(),
        files: 0,
        dirs: (MAX_DEPTH + 1) as u64,
        index_deleted: 0,
        dead_entries: 0,
        dead_name_bytes: 0,
        reusable_tombstones: Vec::new(),
    };
    let bytes = snapshot_bytes(&invalid);
    assert!(load_bytes(&bytes).is_err());
}

#[test]
fn compact_layout_caches_ascii_and_media_kind() {
    assert_eq!(mem::size_of::<Entry>(), 12);
    let mut catalog = Catalog::new();
    let upper = catalog.push(ROOT, "Readme.TXT", false).unwrap();
    let lower = catalog.push(ROOT, "readme.txt", false).unwrap();
    let chinese = catalog.push(ROOT, "中文.MP4", false).unwrap();
    let video = catalog.push(ROOT, "Clip.MP4", false).unwrap();
    let audio = catalog.push(ROOT, "Song.MP3", false).unwrap();
    let image = catalog.push(ROOT, "Photo.JPEG", false).unwrap();
    let folder = catalog.push(ROOT, "Folder.MP4", true).unwrap();

    assert_ne!(catalog.entries[upper as usize].flags & FLAG_ALL_ASCII, 0);
    assert_eq!(catalog.entries[upper as usize].flags & FLAG_ASCII_LOWER, 0);
    assert_ne!(catalog.entries[lower as usize].flags & FLAG_ALL_ASCII, 0);
    assert_ne!(catalog.entries[lower as usize].flags & FLAG_ASCII_LOWER, 0);
    assert_eq!(catalog.entries[chinese as usize].flags & FLAG_ALL_ASCII, 0);
    assert_eq!(catalog.entries[video as usize].media_kind, MEDIA_VIDEO);
    assert_eq!(catalog.entries[audio as usize].media_kind, MEDIA_AUDIO);
    assert_eq!(catalog.entries[image as usize].media_kind, MEDIA_IMAGE);
    assert_eq!(catalog.entries[folder as usize].media_kind, MEDIA_OTHER);

    let mut compact = Catalog::new();
    for index in 0..2000 {
        compact
            .push(ROOT, &format!("file_{index:05}.txt"), false)
            .unwrap();
    }
    assert!(compact.memory_bytes() / 2000 < 64);
    let bytes = snapshot_bytes(&compact);
    let pool_bytes: usize = compact
        .entries
        .iter()
        .map(|entry| entry.name_len as usize)
        .sum();
    assert_eq!(
        bytes.len(),
        HEADER_BYTES + 2000 * ENTRY_DISK_BYTES + pool_bytes
    );
}

#[test]
fn capacity_growth_is_bounded_and_compact_capacity_shrinks_excess() {
    let mut catalog = Catalog::new();
    for index in 0..5000 {
        catalog
            .push(ROOT, &format!("file_{index:05}.txt"), false)
            .unwrap();
    }
    let entries_len = catalog.entries.len();
    let pool_len = catalog.name_pool.len();
    assert!(catalog.entries.capacity() <= entries_len + entries_len / 8 + ENTRY_GROW_MIN);
    assert!(catalog.name_pool.capacity() <= pool_len + pool_len / 8 + POOL_GROW_MIN);

    catalog.entries.reserve_exact(50_000);
    catalog.name_pool.reserve_exact(500_000);
    let before = catalog.memory_bytes();
    catalog.compact_capacity();
    assert!(catalog.memory_bytes() < before);
    assert!(catalog.entries.capacity() < entries_len + 10_000);
    assert!(catalog.name_pool.capacity() < pool_len + 100_000);
    assert_eq!(catalog.counts(), (5000, 0));
    assert_eq!(
        catalog.search("file_04999", "", "", 10).0,
        vec!["file_04999.txt"]
    );

    for index in 0..2500 {
        assert!(catalog.apply_change(&format!("file_{index:05}.txt"), false));
    }
    let index_before = catalog.child_index.capacity();
    catalog.compact_capacity();
    assert!(catalog.child_index.capacity() < index_before);
    assert_eq!(catalog.index_deleted, 0);
    assert_eq!(catalog.counts(), (2500, 0));
}

#[test]
fn kmp_path_matching_handles_overlaps_and_folded_unicode() {
    let mut catalog = Catalog::new();
    let a = catalog.push(ROOT, "aa", true).unwrap();
    let b = catalog.push(a, "aa", true).unwrap();
    catalog.push(b, "a.txt", false).unwrap();
    let c = catalog.push(ROOT, "目录", true).unwrap();
    catalog.push(c, "ÉTÉ_2026.txt", false).unwrap();
    assert_eq!(catalog.search("a/aa/a", "", "", 20).0, vec!["aa/aa/a.txt"]);
    assert_eq!(catalog.search("AA/AA/A", "", "", 20).0, vec!["aa/aa/a.txt"]);
    assert_eq!(
        catalog.search("目录/été_2026", "", "", 20).0,
        vec!["目录/ÉTÉ_2026.txt"]
    );
}

#[derive(Default)]
struct CountingWriter {
    bytes: u64,
}

impl Write for CountingWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.bytes += buffer.len() as u64;
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(|left, right| left.total_cmp(right));
    values[values.len() / 2]
}

fn synthetic_catalog(target: usize) -> (Catalog, String) {
    let target = target.clamp(2, MAX_ENTRIES);
    let (top_count, sub_count) = if target >= 5_000_000 {
        (64usize, 64usize)
    } else if target >= 10_000 {
        (32usize, 32usize)
    } else if target >= 64 {
        (4usize, 2usize)
    } else {
        (0usize, 0usize)
    };
    let mut catalog = Catalog::new();
    let mut leaves = Vec::new();
    for top in 0..top_count {
        let top_id = catalog.push(ROOT, &format!("top_{top:02}"), true).unwrap();
        if sub_count == 0 {
            leaves.push(top_id);
        }
        for sub in 0..sub_count {
            let sub_id = catalog
                .push(top_id, &format!("shard_{sub:02}"), true)
                .unwrap();
            leaves.push(sub_id);
        }
    }
    let dir_count = catalog.counts().1 as usize;
    let file_count = target.saturating_sub(dir_count).max(1);
    let tail_token = format!("benchmark_tail_{target}_zq9");
    for index in 0..file_count {
        let parent = if leaves.is_empty() {
            ROOT
        } else {
            leaves[index % leaves.len()]
        };
        let name = if index + 1 == file_count {
            format!("{tail_token}.MP4")
        } else {
            match index % 8 {
                0 => format!("report_{index:08}_final.MP4"),
                1 => format!("audio_{index:08}.mp3"),
                2 => format!("photo_{index:08}.JPG"),
                3 => format!("年度报告_{index:08}_ÉTÉ.pdf"),
                4 => format!("notes_{index:08}_final.txt"),
                5 => format!("clip_{index:08}.webm"),
                6 => format!("数据_{index:08}_摘要.json"),
                _ => format!("misc_{index:08}.bin"),
            }
        };
        catalog.push(parent, &name, false).unwrap();
    }
    (catalog, tail_token)
}

fn run_benchmark_query(
    catalog: &Catalog,
    label: &str,
    query: &str,
    within: &str,
    kind: &str,
    limit: usize,
    runs: usize,
) {
    let (hits, _) = catalog.search(query, within, kind, limit);
    let mut hit_count = hits.len();
    let mut truncated = false;
    let mut samples = Vec::with_capacity(runs);
    for _ in 0..runs {
        let started = Instant::now();
        let (hits, was_truncated) = catalog.search(query, within, kind, limit);
        samples.push(started.elapsed().as_secs_f64() * 1000.0);
        hit_count = hits.len();
        truncated = was_truncated;
    }
    let middle = median(&mut samples);
    println!(
        "{label}: median_ms={middle:.3} runs_ms={samples:.3?} hits={hit_count} truncated={truncated}"
    );
}

#[test]
#[ignore = "synthetic benchmark; set MERIDIAN_CATALOG_BENCH_ENTRIES=10000000 for 10M"]
fn benchmark_synthetic_catalog() {
    let target = std::env::var("MERIDIAN_CATALOG_BENCH_ENTRIES")
        .ok()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .filter(|&value| value > 0)
        .unwrap_or(1_000_000)
        .min(MAX_ENTRIES);
    let started = Instant::now();
    let (mut catalog, tail_token) = synthetic_catalog(target);
    let build_ms = started.elapsed().as_secs_f64() * 1000.0;
    let (files, dirs) = catalog.counts();
    let entries = files + dirs;
    let pre_compact_memory = catalog.memory_bytes();
    catalog.compact_capacity();
    let memory = catalog.memory_bytes();
    println!(
        "synthetic_catalog files={files} dirs={dirs} entries={entries} build_ms={build_ms:.1}"
    );
    println!(
        "pre_compact_memory={pre_compact_memory} memory_bytes={memory} bytes_per_entry={:.2} mib={:.2}",
        memory as f64 / entries as f64,
        memory as f64 / (1024.0 * 1024.0)
    );
    println!(
        "repro: MERIDIAN_CATALOG_BENCH_ENTRIES={target} cargo test -p meridian-core benchmark_synthetic_catalog -- --ignored --nocapture"
    );

    let runs = 5;
    run_benchmark_query(
        &catalog,
        "ascii_no_match",
        "definitely_not_present_7f3a9c2e",
        "",
        "",
        50,
        runs,
    );
    run_benchmark_query(&catalog, "tail_match", &tail_token, "", "", 50, runs);
    run_benchmark_query(&catalog, "common_limited", "report_", "", "", 50, runs);
    run_benchmark_query(&catalog, "kind_video_browse", "", "", "video", 50, runs);
    run_benchmark_query(
        &catalog,
        "kind_video_scan_no_match",
        "definitely_not_present_7f3a9c2e",
        "",
        "video",
        50,
        runs,
    );
    run_benchmark_query(&catalog, "chinese_limited", "年度报告", "", "", 50, runs);
    run_benchmark_query(
        &catalog,
        "chinese_no_match",
        "完全不存在的中文词语_7f3a",
        "",
        "",
        50,
        runs,
    );

    let mut writer = CountingWriter::default();
    let save_started = Instant::now();
    catalog.save(&mut writer).unwrap();
    let save_ms = save_started.elapsed().as_secs_f64() * 1000.0;
    println!("snapshot_bytes={} save_ms={save_ms:.1}", writer.bytes);
}
