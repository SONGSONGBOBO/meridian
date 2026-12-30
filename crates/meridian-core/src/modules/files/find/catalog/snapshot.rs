//! Versioned compact snapshot encoding and validation.

use super::index::{insert_table_entry, table_capacity};
use super::{
    ascii_flags, check_estimated_memory, encoded_media_kind, reserve_entry_slots,
    reserve_pool_bytes, validate_component, Catalog, Entry, FLAG_ALIVE, FLAG_ALL_ASCII,
    FLAG_ASCII_LOWER, KNOWN_FLAGS, MAX_DEPTH, MAX_ENTRIES, MAX_NAME_BYTES, MAX_NAME_POOL_BYTES,
    MEDIA_OTHER, ROOT,
};
use std::cmp::min;
use std::io::{self, BufWriter, Read, Write};
use std::mem;
use std::str;

pub(super) const SNAPSHOT_MAGIC: [u8; 8] = *b"MRDFCAT1";
pub(super) const SNAPSHOT_VERSION: u32 = 1;
pub(super) const HEADER_BYTES: usize = 48;
pub(super) const ENTRY_DISK_BYTES: usize = 12;

const SAVE_BATCH_ENTRIES: usize = 512;
const LOAD_ENTRY_BATCH: usize = 512;
const POOL_IO_CHUNK: usize = 16 * 1024;

impl Catalog {
    pub(crate) fn save(&self, output: &mut impl Write) -> io::Result<()> {
        let mut live_entries = 0usize;
        let mut live_files = 0u64;
        let mut live_dirs = 0u64;
        let mut live_pool_bytes = 0u64;

        for (index, entry) in self.entries.iter().enumerate() {
            if !entry.is_alive() {
                continue;
            }
            if entry.parent != ROOT {
                if entry.parent as usize >= index {
                    return Err(invalid_snapshot("parent id is not before child"));
                }
                let parent = self.entries[entry.parent as usize];
                if !parent.is_alive() || !parent.is_dir() {
                    return Err(invalid_snapshot("entry parent is not a live directory"));
                }
            }
            let end = (entry.name_offset as usize)
                .checked_add(entry.name_len as usize)
                .ok_or_else(|| invalid_snapshot("name range overflow"))?;
            if end > self.name_pool.len() {
                return Err(invalid_snapshot("name range is outside name pool"));
            }
            live_entries += 1;
            if entry.is_dir() {
                live_dirs += 1;
            } else {
                live_files += 1;
            }
            live_pool_bytes = live_pool_bytes
                .checked_add(u64::from(entry.name_len))
                .ok_or_else(|| invalid_snapshot("name pool length overflow"))?;
        }

        if live_entries > MAX_ENTRIES {
            return Err(invalid_snapshot("entry count exceeds limit"));
        }
        if live_pool_bytes > MAX_NAME_POOL_BYTES as u64 {
            return Err(invalid_snapshot("name pool exceeds limit"));
        }
        if live_files != self.files || live_dirs != self.dirs {
            return Err(invalid_snapshot("stored counts do not match entries"));
        }

        let payload_bytes = (live_entries as u64)
            .checked_mul(ENTRY_DISK_BYTES as u64)
            .and_then(|bytes| bytes.checked_add(live_pool_bytes))
            .ok_or_else(|| invalid_snapshot("payload length overflow"))?;
        let pool_len = u32::try_from(live_pool_bytes)
            .map_err(|_| invalid_snapshot("name pool does not fit snapshot"))?;
        let entries_len = u32::try_from(live_entries)
            .map_err(|_| invalid_snapshot("entry count does not fit snapshot"))?;

        let id_map = if self.dead_entries == 0 {
            None
        } else {
            let mut map = Vec::new();
            try_reserve_exact_io(&mut map, self.entries.len())?;
            map.resize(self.entries.len(), ROOT);
            let mut next = 0u32;
            for (index, entry) in self.entries.iter().enumerate() {
                if entry.is_alive() {
                    map[index] = next;
                    next += 1;
                }
            }
            Some(map)
        };

        let mut header = [0u8; HEADER_BYTES];
        header[0..8].copy_from_slice(&SNAPSHOT_MAGIC);
        put_u32(&mut header, 8, SNAPSHOT_VERSION);
        put_u32(&mut header, 12, entries_len);
        put_u32(&mut header, 16, pool_len);
        put_u32(&mut header, 20, 0);
        put_u64(&mut header, 24, live_files);
        put_u64(&mut header, 32, live_dirs);
        put_u64(&mut header, 40, payload_bytes);

        let mut writer = BufWriter::with_capacity(64 * 1024, output);
        writer.write_all(&header)?;

        let mut batch = [0u8; ENTRY_DISK_BYTES * SAVE_BATCH_ENTRIES];
        let mut batch_len = 0usize;
        let mut new_offset = 0u32;
        for entry in &self.entries {
            if !entry.is_alive() {
                continue;
            }
            let parent = if entry.parent == ROOT {
                ROOT
            } else if let Some(map) = &id_map {
                let mapped = map[entry.parent as usize];
                if mapped == ROOT {
                    return Err(invalid_snapshot("live entry has a dead parent"));
                }
                mapped
            } else {
                entry.parent
            };
            encode_entry(
                &mut batch[batch_len..batch_len + ENTRY_DISK_BYTES],
                parent,
                new_offset,
                entry.name_len,
                entry.flags,
            );
            batch_len += ENTRY_DISK_BYTES;
            new_offset = new_offset
                .checked_add(u32::from(entry.name_len))
                .ok_or_else(|| invalid_snapshot("compacted name offset overflow"))?;
            if batch_len == batch.len() {
                writer.write_all(&batch)?;
                batch_len = 0;
            }
        }
        if batch_len != 0 {
            writer.write_all(&batch[..batch_len])?;
        }
        if new_offset != pool_len {
            return Err(invalid_snapshot("compacted name pool length mismatch"));
        }

        for entry in &self.entries {
            if !entry.is_alive() {
                continue;
            }
            let bytes = &self.name_pool[entry.name_offset as usize
                ..(entry.name_offset as usize + entry.name_len as usize)];
            writer.write_all(bytes)?;
        }
        writer.flush()
    }

    pub(crate) fn load(input: &mut impl Read) -> io::Result<Self> {
        let mut header = [0u8; HEADER_BYTES];
        input.read_exact(&mut header)?;
        if header[0..8] != SNAPSHOT_MAGIC {
            return Err(invalid_snapshot("bad snapshot magic"));
        }
        let version = get_u32(&header, 8);
        if version != SNAPSHOT_VERSION {
            return Err(invalid_snapshot("unsupported snapshot version"));
        }
        let entry_count = get_u32(&header, 12) as usize;
        let pool_len = get_u32(&header, 16) as usize;
        let flags = get_u32(&header, 20);
        let file_count = get_u64(&header, 24);
        let dir_count = get_u64(&header, 32);
        let payload_bytes = get_u64(&header, 40);

        if flags != 0 {
            return Err(invalid_snapshot("nonzero snapshot flags"));
        }
        if entry_count > MAX_ENTRIES {
            return Err(invalid_snapshot("snapshot entry count exceeds limit"));
        }
        if pool_len > MAX_NAME_POOL_BYTES {
            return Err(invalid_snapshot("snapshot name pool exceeds limit"));
        }
        if file_count
            .checked_add(dir_count)
            .is_none_or(|total| total != entry_count as u64)
        {
            return Err(invalid_snapshot(
                "snapshot file and directory counts mismatch",
            ));
        }
        let expected_payload = (entry_count as u64)
            .checked_mul(ENTRY_DISK_BYTES as u64)
            .and_then(|bytes| bytes.checked_add(pool_len as u64))
            .ok_or_else(|| invalid_snapshot("snapshot payload length overflow"))?;
        if payload_bytes != expected_payload {
            return Err(invalid_snapshot("snapshot payload length mismatch"));
        }

        let index_capacity = table_capacity(entry_count)
            .map_err(|_| invalid_snapshot("snapshot index too large"))?;
        check_estimated_memory(
            entry_count,
            pool_len,
            index_capacity,
            mem::size_of::<Self>(),
        )
        .map_err(|_| invalid_snapshot("snapshot memory estimate exceeds limit"))?;

        let mut entries: Vec<Entry> = Vec::new();
        let mut depths: Vec<u16> = Vec::new();
        let mut entry_buf = [0u8; ENTRY_DISK_BYTES * LOAD_ENTRY_BATCH];
        let mut remaining_entries = entry_count;
        let mut expected_offset = 0u64;

        while remaining_entries > 0 {
            let take = min(remaining_entries, LOAD_ENTRY_BATCH);
            let byte_len = take * ENTRY_DISK_BYTES;
            input.read_exact(&mut entry_buf[..byte_len])?;
            reserve_entry_slots(&mut entries, take, entry_count)
                .map_err(|message| io::Error::new(io::ErrorKind::OutOfMemory, message))?;
            reserve_entry_slots(&mut depths, take, entry_count)
                .map_err(|message| io::Error::new(io::ErrorKind::OutOfMemory, message))?;

            for chunk in entry_buf[..byte_len].as_chunks::<ENTRY_DISK_BYTES>().0 {
                let id = entries.len();
                let parent = get_u32(chunk, 0);
                let name_offset = get_u32(chunk, 4);
                let name_len = get_u16(chunk, 8);
                let entry_flags = chunk[10];
                let reserved = chunk[11];

                if reserved != 0 {
                    return Err(invalid_snapshot("nonzero entry reserved byte"));
                }
                if entry_flags & !KNOWN_FLAGS != 0 || entry_flags & FLAG_ALIVE == 0 {
                    return Err(invalid_snapshot("invalid entry flags"));
                }
                if name_len == 0 || name_len as usize > MAX_NAME_BYTES {
                    return Err(invalid_snapshot("invalid entry name length"));
                }
                if u64::from(name_offset) != expected_offset {
                    return Err(invalid_snapshot("entry names are not contiguous"));
                }
                let next_offset = u64::from(name_offset)
                    .checked_add(u64::from(name_len))
                    .ok_or_else(|| invalid_snapshot("entry name offset overflow"))?;
                if next_offset > pool_len as u64 {
                    return Err(invalid_snapshot("entry name exceeds name pool"));
                }
                expected_offset = next_offset;

                let depth = if parent == ROOT {
                    1u16
                } else {
                    if parent as usize >= id {
                        return Err(invalid_snapshot("entry parent does not precede child"));
                    }
                    let parent_entry = entries[parent as usize];
                    if !parent_entry.is_alive() || !parent_entry.is_dir() {
                        return Err(invalid_snapshot("entry parent is not a directory"));
                    }
                    let parent_depth = depths[parent as usize];
                    parent_depth
                        .checked_add(1)
                        .ok_or_else(|| invalid_snapshot("entry depth overflow"))?
                };
                if depth as usize > MAX_DEPTH {
                    return Err(invalid_snapshot("entry hierarchy is too deep"));
                }

                entries.push(Entry {
                    parent,
                    name_offset,
                    name_len,
                    flags: entry_flags,
                    media_kind: MEDIA_OTHER,
                });
                depths.push(depth);
            }
            remaining_entries -= take;
        }
        if expected_offset != pool_len as u64 {
            return Err(invalid_snapshot("name pool length does not match entries"));
        }

        let mut pool = Vec::new();
        let mut pool_buf = [0u8; POOL_IO_CHUNK];
        let mut remaining_pool = pool_len;
        while remaining_pool > 0 {
            let take = min(remaining_pool, pool_buf.len());
            input.read_exact(&mut pool_buf[..take])?;
            reserve_pool_bytes(&mut pool, take, pool_len)
                .map_err(|message| io::Error::new(io::ErrorKind::OutOfMemory, message))?;
            pool.extend_from_slice(&pool_buf[..take]);
            remaining_pool -= take;
        }
        if pool.len() != pool_len {
            return Err(invalid_snapshot("snapshot name pool is truncated"));
        }
        str::from_utf8(&pool).map_err(|_| invalid_snapshot("name pool is not valid UTF-8"))?;

        let mut actual_files = 0u64;
        let mut actual_dirs = 0u64;
        for entry in &mut entries {
            let start = entry.name_offset as usize;
            let end = start + entry.name_len as usize;
            let name = str::from_utf8(&pool[start..end])
                .map_err(|_| invalid_snapshot("entry name is not valid UTF-8"))?;
            validate_component(name).map_err(|_| invalid_snapshot("invalid entry name"))?;
            let expected_ascii = ascii_flags(name);
            if entry.flags & (FLAG_ALL_ASCII | FLAG_ASCII_LOWER) != expected_ascii {
                return Err(invalid_snapshot("entry ASCII cache flags are inconsistent"));
            }
            if entry.is_dir() {
                actual_dirs += 1;
                entry.media_kind = MEDIA_OTHER;
            } else {
                actual_files += 1;
                entry.media_kind = encoded_media_kind(name);
            }
        }
        if actual_files != file_count || actual_dirs != dir_count {
            return Err(invalid_snapshot("snapshot counts do not match entries"));
        }

        ensure_eof(input)?;

        let mut child_index = Vec::new();
        try_reserve_exact_io(&mut child_index, index_capacity)?;
        child_index.resize(index_capacity, 0);
        for id in 0..entries.len() {
            insert_table_entry(&entries, &pool, &mut child_index, id)
                .map_err(|_| invalid_snapshot("duplicate sibling in snapshot"))?;
        }

        Ok(Self {
            entries,
            name_pool: pool,
            child_index,
            files: actual_files,
            dirs: actual_dirs,
            index_deleted: 0,
            dead_entries: 0,
            #[cfg(any(feature = "library", test))]
            dead_name_bytes: 0,
            reusable_tombstones: Vec::new(),
        })
    }
}

fn encode_entry(destination: &mut [u8], parent: u32, offset: u32, name_len: u16, flags: u8) {
    destination[0..4].copy_from_slice(&parent.to_le_bytes());
    destination[4..8].copy_from_slice(&offset.to_le_bytes());
    destination[8..10].copy_from_slice(&name_len.to_le_bytes());
    destination[10] = flags;
    destination[11] = 0;
}

fn get_u16(source: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([source[offset], source[offset + 1]])
}

fn get_u32(source: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        source[offset],
        source[offset + 1],
        source[offset + 2],
        source[offset + 3],
    ])
}

fn get_u64(source: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes([
        source[offset],
        source[offset + 1],
        source[offset + 2],
        source[offset + 3],
        source[offset + 4],
        source[offset + 5],
        source[offset + 6],
        source[offset + 7],
    ])
}

fn put_u32(destination: &mut [u8], offset: usize, value: u32) {
    destination[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

fn put_u64(destination: &mut [u8], offset: usize, value: u64) {
    destination[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

fn try_reserve_exact_io<T>(vector: &mut Vec<T>, additional: usize) -> io::Result<()> {
    vector
        .try_reserve_exact(additional)
        .map_err(|error| io::Error::new(io::ErrorKind::OutOfMemory, error))
}

fn invalid_snapshot(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn ensure_eof(input: &mut impl Read) -> io::Result<()> {
    let mut trailing = [0u8; 1];
    loop {
        match input.read(&mut trailing) {
            Ok(0) => return Ok(()),
            Ok(_) => return Err(invalid_snapshot("snapshot has trailing bytes")),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
}
