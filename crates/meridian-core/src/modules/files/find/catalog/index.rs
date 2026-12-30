//! Open-addressed parent/name index and Unicode-aware folding helpers.

use super::{Catalog, Entry};
use std::char;
use std::str;

const MIN_INDEX_CAPACITY: usize = 16;

impl Catalog {
    pub(super) fn ensure_index_capacity(&mut self, live_after: usize) -> Result<(), String> {
        let needs_rebuild = if self.child_index.is_empty() {
            true
        } else {
            let occupied = live_after.saturating_add(self.index_deleted);
            occupied.saturating_mul(10) > self.child_index.len().saturating_mul(7)
        };
        if !needs_rebuild {
            return Ok(());
        }
        let capacity = table_capacity(live_after)?;
        let mut table = Vec::new();
        table
            .try_reserve_exact(capacity)
            .map_err(|error| format!("catalog index allocation failed: {error}"))?;
        table.resize(capacity, 0);
        for (id, entry) in self.entries.iter().enumerate() {
            if entry.is_alive() {
                insert_table_entry(&self.entries, &self.name_pool, &mut table, id)?;
            }
        }
        self.child_index = table;
        self.index_deleted = 0;
        Ok(())
    }

    pub(super) fn lookup_exact(&self, parent: u32, name: &str) -> Option<(u32, usize)> {
        probe_exact(
            &self.entries,
            &self.name_pool,
            &self.child_index,
            parent,
            name,
        )
    }

    pub(super) fn lookup_folded(&self, parent: u32, name: &str) -> Option<u32> {
        probe_folded(
            &self.entries,
            &self.name_pool,
            &self.child_index,
            parent,
            name,
        )
    }

    pub(super) fn lookup_child_or_folded(&self, parent: u32, name: &str) -> Option<u32> {
        if let Some((id, _)) = self.lookup_exact(parent, name) {
            return Some(id);
        }
        self.lookup_folded(parent, name)
    }
}

pub(super) fn table_capacity(live_entries: usize) -> Result<usize, String> {
    let desired = live_entries
        .checked_mul(10)
        .and_then(|value| value.checked_add(6))
        .map(|value| value / 7)
        .ok_or_else(|| "catalog index size overflow".to_string())?;
    desired
        .max(MIN_INDEX_CAPACITY)
        .checked_next_power_of_two()
        .ok_or_else(|| "catalog index size overflow".to_string())
}

pub(super) fn probe_exact(
    entries: &[Entry],
    pool: &[u8],
    table: &[u32],
    parent: u32,
    name: &str,
) -> Option<(u32, usize)> {
    if table.is_empty() {
        return None;
    }
    let mask = table.len() - 1;
    let mut slot = (hash_folded(parent, name) as usize) & mask;
    for _ in 0..table.len() {
        let value = table[slot];
        if value == 0 {
            return None;
        }
        if value != u32::MAX {
            let id = value - 1;
            let entry = entries[id as usize];
            if entry.is_alive()
                && entry.parent == parent
                && name_bytes_for(entries, pool, id) == name.as_bytes()
            {
                return Some((id, slot));
            }
        }
        slot = (slot + 1) & mask;
    }
    None
}

pub(super) fn probe_folded(
    entries: &[Entry],
    pool: &[u8],
    table: &[u32],
    parent: u32,
    name: &str,
) -> Option<u32> {
    if table.is_empty() {
        return None;
    }
    let mask = table.len() - 1;
    let mut slot = (hash_folded(parent, name) as usize) & mask;
    for _ in 0..table.len() {
        let value = table[slot];
        if value == 0 {
            return None;
        }
        if value != u32::MAX {
            let id = value - 1;
            let entry = entries[id as usize];
            if entry.is_alive() && entry.parent == parent {
                let candidate = name_str_for(entries, pool, id);
                if folded_eq(candidate, name) {
                    return Some(id);
                }
            }
        }
        slot = (slot + 1) & mask;
    }
    None
}

pub(super) fn find_insert_slot(
    entries: &[Entry],
    pool: &[u8],
    table: &[u32],
    parent: u32,
    name: &str,
) -> Result<usize, String> {
    if table.is_empty() {
        return Err("catalog index is empty".to_string());
    }
    let mask = table.len() - 1;
    let mut slot = (hash_folded(parent, name) as usize) & mask;
    let mut first_deleted = None;
    for _ in 0..table.len() {
        let value = table[slot];
        if value == 0 {
            return Ok(first_deleted.unwrap_or(slot));
        }
        if value == u32::MAX {
            if first_deleted.is_none() {
                first_deleted = Some(slot);
            }
        } else {
            let id = value - 1;
            let entry = entries[id as usize];
            if entry.is_alive()
                && entry.parent == parent
                && name_bytes_for(entries, pool, id) == name.as_bytes()
            {
                return Err("duplicate catalog entry".to_string());
            }
        }
        slot = (slot + 1) & mask;
    }
    Err("catalog child index is full".to_string())
}

pub(super) fn insert_table_entry(
    entries: &[Entry],
    pool: &[u8],
    table: &mut [u32],
    id: usize,
) -> Result<(), String> {
    let entry = entries[id];
    let slot = find_insert_slot(
        entries,
        pool,
        table,
        entry.parent,
        name_str_for(entries, pool, id as u32),
    )?;
    table[slot] = id as u32 + 1;
    Ok(())
}

#[inline]
pub(super) fn name_bytes_for<'a>(entries: &[Entry], pool: &'a [u8], id: u32) -> &'a [u8] {
    let entry = entries[id as usize];
    let start = entry.name_offset as usize;
    let end = start + entry.name_len as usize;
    &pool[start..end]
}

pub(super) fn name_str_for<'a>(entries: &[Entry], pool: &'a [u8], id: u32) -> &'a str {
    str::from_utf8(name_bytes_for(entries, pool, id)).expect("catalog names are valid UTF-8")
}

pub(super) fn hash_folded(parent: u32, name: &str) -> u64 {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

    let mut hash = FNV_OFFSET;
    for byte in parent.to_le_bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    if name.is_ascii() {
        for &byte in name.as_bytes() {
            hash ^= u64::from(byte.to_ascii_lowercase());
            hash = hash.wrapping_mul(FNV_PRIME);
        }
    } else {
        for character in name.chars() {
            for folded in character.to_lowercase() {
                let mut encoded = [0u8; 4];
                for &byte in folded.encode_utf8(&mut encoded).as_bytes() {
                    hash ^= u64::from(byte);
                    hash = hash.wrapping_mul(FNV_PRIME);
                }
            }
        }
    }
    hash ^= hash >> 33;
    hash = hash.wrapping_mul(0xff51_afd7_ed55_8ccd);
    hash ^= hash >> 33;
    hash = hash.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    hash ^ (hash >> 33)
}

pub(super) fn folded_eq(left: &str, right: &str) -> bool {
    if left.eq_ignore_ascii_case(right) {
        return true;
    }
    if left.is_ascii() && right.is_ascii() {
        return false;
    }
    FoldedChars::new(left.as_bytes()).eq(FoldedChars::new(right.as_bytes()))
}

pub(super) struct FoldedChars<'a> {
    bytes: &'a [u8],
    current: Option<char::ToLowercase>,
}

impl<'a> FoldedChars<'a> {
    #[inline]
    pub(super) fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            current: None,
        }
    }

    #[inline]
    fn next_char(&mut self) -> Option<char> {
        let first = *self.bytes.first()?;
        if first < 0x80 {
            self.bytes = &self.bytes[1..];
            return char::from_u32(u32::from(first));
        }
        let (width, mut code) = if first & 0xe0 == 0xc0 {
            (2usize, u32::from(first & 0x1f))
        } else if first & 0xf0 == 0xe0 {
            (3usize, u32::from(first & 0x0f))
        } else if first & 0xf8 == 0xf0 {
            (4usize, u32::from(first & 0x07))
        } else {
            return None;
        };
        if self.bytes.len() < width {
            return None;
        }
        for &byte in &self.bytes[1..width] {
            if byte & 0xc0 != 0x80 {
                return None;
            }
            code = (code << 6) | u32::from(byte & 0x3f);
        }
        self.bytes = &self.bytes[width..];
        char::from_u32(code)
    }
}

impl Iterator for FoldedChars<'_> {
    type Item = char;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(current) = self.current.as_mut() {
                if let Some(character) = current.next() {
                    return Some(character);
                }
                self.current = None;
            }
            let character = self.next_char()?;
            self.current = Some(character.to_lowercase());
        }
    }
}
