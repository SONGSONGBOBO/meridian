//! Compact in-memory catalog and versioned snapshot for fast relative-path search.

use crate::modules::files::paths::file_kind_from_name;
use index::{find_insert_slot, insert_table_entry, name_str_for, table_capacity};
#[cfg(any(feature = "library", test))]
use index::{name_bytes_for, probe_exact};
use matcher::{KindFilter, SearchQuery};
use std::cmp::min;
use std::mem;

mod index;
mod matcher;
mod snapshot;
#[cfg(test)]
mod tests;

pub(crate) const ROOT: u32 = u32::MAX;

const MAX_ENTRIES: usize = 20_000_000;
const MAX_NAME_CHARS: usize = 255;
const MAX_NAME_BYTES: usize = 1024;
const MAX_NAME_POOL_BYTES: usize = 1 << 30;
const MAX_DEPTH: usize = 512;
const MAX_ESTIMATED_BYTES: u64 = 2 * (1u64 << 30);

#[cfg(any(feature = "library", test))]
const MAX_PENDING_REMOVALS: usize = 4096;
#[cfg(any(feature = "library", test))]
const MAX_PENDING_REMOVED_BYTES: usize = 512 * 1024;

const ENTRY_GROW_MIN: usize = 256;
const ENTRY_GROW_MAX: usize = 1_048_576;
const POOL_GROW_MIN: usize = 4 * 1024;
const POOL_GROW_MAX: usize = 16 * 1024 * 1024;

const FLAG_DIR: u8 = 1 << 0;
const FLAG_ALIVE: u8 = 1 << 1;
const FLAG_ALL_ASCII: u8 = 1 << 2;
const FLAG_ASCII_LOWER: u8 = 1 << 3;
const KNOWN_FLAGS: u8 = FLAG_DIR | FLAG_ALIVE | FLAG_ALL_ASCII | FLAG_ASCII_LOWER;

const MEDIA_OTHER: u8 = 0;
const MEDIA_VIDEO: u8 = 1;
const MEDIA_AUDIO: u8 = 2;
const MEDIA_IMAGE: u8 = 3;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Entry {
    parent: u32,
    name_offset: u32,
    name_len: u16,
    flags: u8,
    media_kind: u8,
}

const _: () = assert!(mem::size_of::<Entry>() == 12);

impl Entry {
    #[inline]
    fn is_dir(&self) -> bool {
        self.flags & FLAG_DIR != 0
    }

    #[inline]
    fn is_alive(&self) -> bool {
        self.flags & FLAG_ALIVE != 0
    }
}

#[derive(Debug)]
pub(crate) struct Catalog {
    entries: Vec<Entry>,
    name_pool: Vec<u8>,
    child_index: Vec<u32>,
    files: u64,
    dirs: u64,
    index_deleted: usize,
    dead_entries: usize,
    #[cfg(any(feature = "library", test))]
    dead_name_bytes: usize,
    reusable_tombstones: Vec<u32>,
}

impl Default for Catalog {
    fn default() -> Self {
        Self::new()
    }
}

impl Catalog {
    pub(crate) fn new() -> Self {
        Self {
            entries: Vec::new(),
            name_pool: Vec::new(),
            child_index: Vec::new(),
            files: 0,
            dirs: 0,
            index_deleted: 0,
            dead_entries: 0,
            #[cfg(any(feature = "library", test))]
            dead_name_bytes: 0,
            reusable_tombstones: Vec::new(),
        }
    }

    pub(crate) fn push(&mut self, parent: u32, name: &str, is_dir: bool) -> Result<u32, String> {
        validate_component(name)?;
        let parent_depth = self.parent_depth(parent)?;
        if parent_depth >= MAX_DEPTH {
            return Err("catalog path is too deep".to_string());
        }
        if self.lookup_exact(parent, name).is_some() {
            return Err(format!("duplicate catalog entry: {name}"));
        }
        let next_entries = self
            .entries
            .len()
            .checked_add(1)
            .ok_or_else(|| "catalog entry count overflow".to_string())?;
        if next_entries > MAX_ENTRIES {
            return Err("catalog entry limit exceeded".to_string());
        }
        let next_pool = self
            .name_pool
            .len()
            .checked_add(name.len())
            .ok_or_else(|| "catalog name pool overflow".to_string())?;
        if next_pool > MAX_NAME_POOL_BYTES {
            return Err("catalog name pool limit exceeded".to_string());
        }

        let next_live = self.live_count() + 1;
        let next_index_capacity = table_capacity(next_live)?;
        self.check_estimated_memory(next_entries, next_pool, next_index_capacity)?;
        self.ensure_index_capacity(next_live)?;
        let slot = find_insert_slot(
            &self.entries,
            &self.name_pool,
            &self.child_index,
            parent,
            name,
        )?;
        reserve_entry_slots(&mut self.entries, 1, MAX_ENTRIES)?;
        reserve_pool_bytes(&mut self.name_pool, name.len(), MAX_NAME_POOL_BYTES)?;
        let reused_deleted = self.child_index[slot] == u32::MAX;
        let offset = u32::try_from(self.name_pool.len())
            .map_err(|_| "catalog name offset overflow".to_string())?;

        let mut flags = FLAG_ALIVE | ascii_flags(name);
        if is_dir {
            flags |= FLAG_DIR;
        }
        let media_kind = if is_dir {
            MEDIA_OTHER
        } else {
            encoded_media_kind(name)
        };

        self.name_pool.extend_from_slice(name.as_bytes());
        let id = u32::try_from(self.entries.len())
            .map_err(|_| "catalog entry id overflow".to_string())?;
        self.entries.push(Entry {
            parent,
            name_offset: offset,
            name_len: u16::try_from(name.len())
                .map_err(|_| "catalog name length overflow".to_string())?,
            flags,
            media_kind,
        });
        self.child_index[slot] = id + 1;
        if reused_deleted {
            self.index_deleted = self.index_deleted.saturating_sub(1);
        }
        if is_dir {
            self.dirs += 1;
        } else {
            self.files += 1;
        }
        Ok(id)
    }

    pub(crate) fn counts(&self) -> (u64, u64) {
        (self.files, self.dirs)
    }

    pub(crate) fn memory_bytes(&self) -> u64 {
        let mut total = mem::size_of::<Self>() as u64;
        total = total.saturating_add(
            (self.entries.capacity() as u64).saturating_mul(mem::size_of::<Entry>() as u64),
        );
        total = total.saturating_add(self.name_pool.capacity() as u64);
        total = total.saturating_add(
            (self.child_index.capacity() as u64).saturating_mul(mem::size_of::<u32>() as u64),
        );
        total = total.saturating_add(
            (self.reusable_tombstones.capacity() as u64)
                .saturating_mul(mem::size_of::<u32>() as u64),
        );
        total
    }

    pub(crate) fn compact_capacity(&mut self) {
        shrink_excess(&mut self.entries);
        shrink_excess(&mut self.name_pool);
        shrink_excess(&mut self.reusable_tombstones);
        self.shrink_index_if_needed();
    }

    pub(crate) fn search(
        &self,
        query: &str,
        within: &str,
        kind: &str,
        limit: usize,
    ) -> (Vec<String>, bool) {
        let kind_filter = match kind {
            "" => KindFilter::Any,
            "video" => KindFilter::Media(MEDIA_VIDEO),
            "audio" => KindFilter::Media(MEDIA_AUDIO),
            "image" => KindFilter::Media(MEDIA_IMAGE),
            "folder" => KindFilter::Folder,
            "file" => KindFilter::File,
            _ => return (Vec::new(), false),
        };
        let within_id = match self.resolve_within(within) {
            Some(id) => id,
            None => return (Vec::new(), false),
        };
        let matcher = if query.is_empty() {
            None
        } else {
            Some(SearchQuery::new(query))
        };

        let mut hits = Vec::with_capacity(min(limit, 1024));
        let mut truncated = false;
        let mut path_stack = Vec::new();
        let mut hit_stack = Vec::new();

        for (index, entry) in self.entries.iter().enumerate() {
            if !entry.is_alive() {
                continue;
            }
            let id = index as u32;
            if within_id != ROOT && id <= within_id {
                continue;
            }
            if !self.matches_kind(entry, kind_filter) {
                continue;
            }
            let matched = match &matcher {
                None => true,
                Some(query) if query.has_slash() => query.matches_path(self, id, &mut path_stack),
                Some(query) => {
                    let start = entry.name_offset as usize;
                    let end = start + entry.name_len as usize;
                    let name = &self.name_pool[start..end];
                    query.matches_name(name, entry.flags)
                }
            };
            if !matched {
                continue;
            }
            if within_id != ROOT && !self.is_strict_descendant(id, within_id) {
                continue;
            }
            if hits.len() >= limit {
                truncated = true;
                break;
            }
            hits.push(self.build_path(id, &mut hit_stack));
        }

        (hits, truncated)
    }

    #[cfg(feature = "library")]
    pub(super) fn indexed_file_name(&self, relative: &str) -> Option<&str> {
        let (parent, name) = match relative.rsplit_once('/') {
            Some((dir, name)) => (self.resolve_exact_dir(dir)?, name),
            None => (ROOT, relative),
        };
        let id = self.lookup_child_or_folded(parent, name)?;
        (!self.entries[id as usize].is_dir())
            .then(|| name_str_for(&self.entries, &self.name_pool, id))
    }

    #[cfg(any(feature = "library", test))]
    pub(crate) fn apply_change(&mut self, relative: &str, exists: bool) -> bool {
        if relative.is_empty() {
            return false;
        }
        let (parent_path, name) = match relative.rsplit_once('/') {
            Some((parent, name)) => {
                if parent.is_empty() || name.is_empty() {
                    return false;
                }
                (parent, name)
            }
            None => ("", relative),
        };
        if validate_component(name).is_err() {
            return false;
        }
        let depth = if parent_path.is_empty() {
            1
        } else {
            parent_path.split('/').count() + 1
        };
        if depth > MAX_DEPTH {
            return false;
        }
        let parent = if parent_path.is_empty() {
            ROOT
        } else {
            match self.resolve_exact_dir(parent_path) {
                Some(id) => id,
                None => return false,
            }
        };

        if let Some((id, slot)) = probe_exact(
            &self.entries,
            &self.name_pool,
            &self.child_index,
            parent,
            name,
        ) {
            let entry = self.entries[id as usize];
            if entry.is_dir() {
                return false;
            }
            if exists {
                return true;
            }
            let name_len = entry.name_len as usize;
            if self.dead_entries >= MAX_PENDING_REMOVALS
                || self
                    .dead_name_bytes
                    .checked_add(name_len)
                    .is_none_or(|bytes| bytes > MAX_PENDING_REMOVED_BYTES)
            {
                return false;
            }
            if self.reusable_tombstones.try_reserve(1).is_err() {
                return false;
            }
            self.entries[id as usize].flags &= !FLAG_ALIVE;
            self.child_index[slot] = u32::MAX;
            self.index_deleted += 1;
            self.files -= 1;
            self.dead_entries += 1;
            self.dead_name_bytes += name_len;
            self.reusable_tombstones.push(id);
            return true;
        }

        if !exists {
            return false;
        }
        // A different exact spelling that folds to the same name is ambiguous
        // for watcher events (case-only rename or case-sensitive siblings).
        if self.lookup_folded(parent, name).is_some() {
            return false;
        }

        let reuse_pos = self.reusable_tombstones.iter().position(|&id| {
            let entry = self.entries[id as usize];
            entry.parent == parent
                && name_bytes_for(&self.entries, &self.name_pool, id) == name.as_bytes()
        });

        if reuse_pos.is_none() {
            let next_entries = match self.entries.len().checked_add(1) {
                Some(next) if next <= MAX_ENTRIES => next,
                _ => return false,
            };
            let next_pool = match self.name_pool.len().checked_add(name.len()) {
                Some(next) if next <= MAX_NAME_POOL_BYTES => next,
                _ => return false,
            };
            let next_live = self.live_count() + 1;
            let capacity = match table_capacity(next_live) {
                Ok(capacity) => capacity,
                Err(_) => return false,
            };
            if self
                .check_estimated_memory(next_entries, next_pool, capacity)
                .is_err()
            {
                return false;
            }
        }

        let next_live = self.live_count() + 1;
        if self.ensure_index_capacity(next_live).is_err() {
            return false;
        }
        let slot = match find_insert_slot(
            &self.entries,
            &self.name_pool,
            &self.child_index,
            parent,
            name,
        ) {
            Ok(slot) => slot,
            Err(_) => return false,
        };
        let reused_deleted = self.child_index[slot] == u32::MAX;

        if let Some(position) = reuse_pos {
            let id = self.reusable_tombstones.swap_remove(position);
            let name_len = self.entries[id as usize].name_len as usize;
            self.entries[id as usize].flags = FLAG_ALIVE | ascii_flags(name);
            self.entries[id as usize].media_kind = encoded_media_kind(name);
            self.child_index[slot] = id + 1;
            if reused_deleted {
                self.index_deleted = self.index_deleted.saturating_sub(1);
            }
            self.files += 1;
            self.dead_entries -= 1;
            self.dead_name_bytes -= name_len;
            return true;
        }

        if reserve_entry_slots(&mut self.entries, 1, MAX_ENTRIES).is_err()
            || reserve_pool_bytes(&mut self.name_pool, name.len(), MAX_NAME_POOL_BYTES).is_err()
        {
            return false;
        }
        let offset = match u32::try_from(self.name_pool.len()) {
            Ok(offset) => offset,
            Err(_) => return false,
        };
        let name_len = match u16::try_from(name.len()) {
            Ok(len) => len,
            Err(_) => return false,
        };
        self.name_pool.extend_from_slice(name.as_bytes());
        let id = self.entries.len() as u32;
        self.entries.push(Entry {
            parent,
            name_offset: offset,
            name_len,
            flags: FLAG_ALIVE | ascii_flags(name),
            media_kind: encoded_media_kind(name),
        });
        self.child_index[slot] = id + 1;
        if reused_deleted {
            self.index_deleted = self.index_deleted.saturating_sub(1);
        }
        self.files += 1;
        true
    }

    fn live_count(&self) -> usize {
        (self.files + self.dirs) as usize
    }

    fn parent_depth(&self, parent: u32) -> Result<usize, String> {
        if parent == ROOT {
            return Ok(0);
        }
        let entry = self
            .entries
            .get(parent as usize)
            .ok_or_else(|| "catalog parent does not exist".to_string())?;
        if !entry.is_alive() || !entry.is_dir() {
            return Err("catalog parent is not a live directory".to_string());
        }
        let mut depth = 1usize;
        let mut current = entry.parent;
        while current != ROOT {
            let ancestor = self
                .entries
                .get(current as usize)
                .ok_or_else(|| "catalog hierarchy is corrupt".to_string())?;
            if !ancestor.is_alive() || !ancestor.is_dir() {
                return Err("catalog hierarchy is corrupt".to_string());
            }
            depth += 1;
            if depth > MAX_DEPTH {
                return Err("catalog path is too deep".to_string());
            }
            current = ancestor.parent;
        }
        Ok(depth)
    }

    fn check_estimated_memory(
        &self,
        entries: usize,
        pool_bytes: usize,
        index_capacity: usize,
    ) -> Result<(), String> {
        check_estimated_memory(entries, pool_bytes, index_capacity, mem::size_of::<Self>())
    }

    fn shrink_index_if_needed(&mut self) {
        let live = self.live_count();
        if live == 0 {
            if !self.child_index.is_empty() {
                self.child_index = Vec::new();
                self.index_deleted = 0;
            }
            return;
        }
        let Ok(needed) = table_capacity(live) else {
            return;
        };
        let deleted_floor = (self.child_index.len() / 16).max(64);
        if needed >= self.child_index.len() && self.index_deleted < deleted_floor {
            return;
        }
        let mut table = Vec::new();
        if table.try_reserve_exact(needed).is_err() {
            return;
        }
        table.resize(needed, 0);
        for (id, entry) in self.entries.iter().enumerate() {
            if entry.is_alive()
                && insert_table_entry(&self.entries, &self.name_pool, &mut table, id).is_err()
            {
                return;
            }
        }
        self.child_index = table;
        self.index_deleted = 0;
    }

    fn resolve_within(&self, within: &str) -> Option<u32> {
        let trimmed = within.trim_matches('/');
        if trimmed.is_empty() {
            return Some(ROOT);
        }
        let mut current = ROOT;
        for component in trimmed.split('/') {
            if validate_component(component).is_err() {
                return None;
            }
            let id = self.lookup_child_or_folded(current, component)?;
            let entry = self.entries[id as usize];
            if !entry.is_alive() || !entry.is_dir() {
                return None;
            }
            current = id;
        }
        Some(current)
    }

    #[cfg(any(feature = "library", test))]
    fn resolve_exact_dir(&self, path: &str) -> Option<u32> {
        let mut current = ROOT;
        for component in path.split('/') {
            if validate_component(component).is_err() {
                return None;
            }
            let (id, _) = self.lookup_exact(current, component)?;
            let entry = self.entries[id as usize];
            if !entry.is_alive() || !entry.is_dir() {
                return None;
            }
            current = id;
        }
        Some(current)
    }

    fn is_strict_descendant(&self, id: u32, ancestor: u32) -> bool {
        let mut current = id;
        while current != ROOT {
            if current == ancestor {
                return true;
            }
            if current < ancestor {
                return false;
            }
            current = self.entries[current as usize].parent;
        }
        false
    }

    #[inline]
    fn matches_kind(&self, entry: &Entry, filter: KindFilter) -> bool {
        match filter {
            KindFilter::Any => true,
            KindFilter::Folder => entry.is_dir(),
            KindFilter::File => !entry.is_dir(),
            KindFilter::Media(kind) => !entry.is_dir() && entry.media_kind == kind,
        }
    }

    fn build_path(&self, id: u32, stack: &mut Vec<u32>) -> String {
        stack.clear();
        let mut current = id;
        let mut capacity = 0usize;
        while current != ROOT {
            let entry = self.entries[current as usize];
            stack.push(current);
            capacity = capacity.saturating_add(entry.name_len as usize + 1);
            current = entry.parent;
        }
        let mut path = String::with_capacity(capacity.saturating_sub(1));
        for (position, &entry_id) in stack.iter().rev().enumerate() {
            if position != 0 {
                path.push('/');
            }
            path.push_str(name_str_for(&self.entries, &self.name_pool, entry_id));
        }
        path
    }
}

fn validate_component(name: &str) -> Result<(), String> {
    if name.is_empty() || name == "." || name == ".." {
        return Err("catalog component is empty or relative".to_string());
    }
    if name.len() > MAX_NAME_BYTES {
        return Err("catalog component is too long".to_string());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err("catalog component has too many characters".to_string());
    }
    if name.contains('/')
        || name.contains('\\')
        || name.contains(':')
        || name.chars().any(char::is_control)
    {
        return Err("catalog component contains an invalid character".to_string());
    }
    Ok(())
}

fn ascii_flags(name: &str) -> u8 {
    if !name.is_ascii() {
        return 0;
    }
    let mut flags = FLAG_ALL_ASCII;
    if !name.bytes().any(|byte| byte.is_ascii_uppercase()) {
        flags |= FLAG_ASCII_LOWER;
    }
    flags
}

fn encoded_media_kind(name: &str) -> u8 {
    match file_kind_from_name(name).as_str() {
        "video" => MEDIA_VIDEO,
        "audio" => MEDIA_AUDIO,
        "image" => MEDIA_IMAGE,
        _ => MEDIA_OTHER,
    }
}

fn check_estimated_memory(
    entries: usize,
    pool_bytes: usize,
    index_capacity: usize,
    catalog_bytes: usize,
) -> Result<(), String> {
    let entry_bytes = (entries as u64)
        .checked_mul(mem::size_of::<Entry>() as u64)
        .ok_or_else(|| "catalog memory estimate overflow".to_string())?;
    let index_bytes = (index_capacity as u64)
        .checked_mul(mem::size_of::<u32>() as u64)
        .ok_or_else(|| "catalog memory estimate overflow".to_string())?;
    let total = (catalog_bytes as u64)
        .checked_add(entry_bytes)
        .and_then(|value| value.checked_add(pool_bytes as u64))
        .and_then(|value| value.checked_add(index_bytes))
        .ok_or_else(|| "catalog memory estimate overflow".to_string())?;
    if total > MAX_ESTIMATED_BYTES {
        return Err("catalog memory estimate exceeds limit".to_string());
    }
    Ok(())
}

fn shrink_excess<T>(vector: &mut Vec<T>) {
    let len = vector.len();
    let allowance = (len / 16).max(64);
    if vector.capacity() > len.saturating_add(allowance) {
        vector.shrink_to(len);
    }
}

fn reserve_exact_growth<T>(
    vector: &mut Vec<T>,
    additional: usize,
    limit: usize,
    min_step: usize,
    max_step: usize,
) -> Result<(), String> {
    let required = vector
        .len()
        .checked_add(additional)
        .ok_or_else(|| "catalog capacity overflow".to_string())?;
    if required > limit {
        return Err("catalog capacity limit exceeded".to_string());
    }
    if vector.capacity().saturating_sub(vector.len()) >= additional {
        return Ok(());
    }
    let current = vector.capacity();
    let step = (current / 8).clamp(min_step, max_step);
    let target = current
        .saturating_add(step)
        .max(required)
        .min(limit)
        .max(required);
    vector
        .try_reserve_exact(target - vector.len())
        .map_err(|error| format!("catalog allocation failed: {error}"))
}

pub(super) fn reserve_entry_slots<T>(
    vector: &mut Vec<T>,
    additional: usize,
    limit: usize,
) -> Result<(), String> {
    reserve_exact_growth(vector, additional, limit, ENTRY_GROW_MIN, ENTRY_GROW_MAX)
}

pub(super) fn reserve_pool_bytes(
    vector: &mut Vec<u8>,
    additional: usize,
    limit: usize,
) -> Result<(), String> {
    reserve_exact_growth(vector, additional, limit, POOL_GROW_MIN, POOL_GROW_MAX)
}
