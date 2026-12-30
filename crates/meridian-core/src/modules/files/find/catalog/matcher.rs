//! Allocation-light filename and relative-path matching.

use super::index::{name_bytes_for, FoldedChars};
use super::{Catalog, FLAG_ALL_ASCII, FLAG_ASCII_LOWER, ROOT};

#[derive(Clone, Copy)]
pub(super) enum KindFilter {
    Any,
    Folder,
    File,
    Media(u8),
}

pub(super) struct SearchQuery {
    raw: String,
    folded: String,
    raw_is_ascii: bool,
    folded_is_ascii: bool,
    ascii_special_possible: bool,
    required_ascii_mask: u128,
    has_slash: bool,
    case_stable: bool,
    prefix: Vec<usize>,
}

impl SearchQuery {
    pub(super) fn new(raw: &str) -> Self {
        let folded = raw.to_lowercase();
        let folded_is_ascii = folded.is_ascii();
        let required_ascii_mask = if folded_is_ascii {
            0
        } else {
            folded
                .bytes()
                .filter(|&byte| byte.is_ascii() && !matches!(byte, b'i' | b'k'))
                .fold(0u128, |mask, byte| {
                    mask | (1u128 << byte.to_ascii_lowercase())
                })
        };
        let has_slash = raw.as_bytes().contains(&b'/');
        let case_stable = is_case_stable(raw);
        let prefix = if has_slash || !case_stable {
            let needle = if case_stable {
                raw.as_bytes()
            } else {
                folded.as_bytes()
            };
            kmp_prefix(needle)
        } else {
            Vec::new()
        };
        Self {
            raw: raw.to_string(),
            raw_is_ascii: raw.is_ascii(),
            folded_is_ascii,
            ascii_special_possible: folded_is_ascii
                && folded.bytes().any(|byte| matches!(byte, b'i' | b'k')),
            required_ascii_mask,
            folded,
            has_slash,
            case_stable,
            prefix,
        }
    }

    #[inline]
    pub(super) fn has_slash(&self) -> bool {
        self.has_slash
    }

    #[inline]
    pub(super) fn matches_name(&self, name: &[u8], entry_flags: u8) -> bool {
        if self.case_stable {
            if entry_flags & FLAG_ALL_ASCII != 0 && !self.raw_is_ascii {
                return false;
            }
            return bytes_contains(name, self.raw.as_bytes());
        }
        if self.folded_is_ascii {
            if entry_flags & FLAG_ALL_ASCII != 0 {
                if entry_flags & FLAG_ASCII_LOWER != 0 {
                    return bytes_contains(name, self.folded.as_bytes());
                }
                return ascii_contains_folded(name, self.folded.as_bytes());
            }
            if !self.ascii_special_possible || !contains_ascii_fold_special(name) {
                return ascii_contains_folded(name, self.folded.as_bytes());
            }
        } else if entry_flags & FLAG_ALL_ASCII != 0
            || (self.required_ascii_mask != 0
                && !contains_required_ascii_mask(name, self.required_ascii_mask))
        {
            return false;
        }
        let mut state = KmpState {
            needle: self.folded.as_bytes(),
            prefix: &self.prefix,
            matched: 0,
        };
        for character in FoldedChars::new(name) {
            let mut encoded = [0u8; 4];
            for &byte in character.encode_utf8(&mut encoded).as_bytes() {
                if state.feed(byte) {
                    return true;
                }
            }
        }
        false
    }

    pub(super) fn matches_path(&self, catalog: &Catalog, id: u32, stack: &mut Vec<u32>) -> bool {
        stack.clear();
        let mut current = id;
        let mut path_all_ascii = true;
        while current != ROOT {
            stack.push(current);
            let entry = catalog.entries[current as usize];
            path_all_ascii &= entry.flags & FLAG_ALL_ASCII != 0;
            current = entry.parent;
        }
        let needle_is_ascii = if self.case_stable {
            self.raw_is_ascii
        } else {
            self.folded_is_ascii
        };
        if path_all_ascii && !needle_is_ascii {
            return false;
        }
        let needle = if self.case_stable {
            self.raw.as_bytes()
        } else {
            self.folded.as_bytes()
        };
        let mut state = KmpState {
            needle,
            prefix: &self.prefix,
            matched: 0,
        };
        for (position, &entry_id) in stack.iter().rev().enumerate() {
            if position != 0 && state.feed(b'/') {
                return true;
            }
            let entry = catalog.entries[entry_id as usize];
            let name = name_bytes_for(&catalog.entries, &catalog.name_pool, entry_id);
            if self.case_stable {
                for &byte in name {
                    if state.feed(byte) {
                        return true;
                    }
                }
            } else if self.folded_is_ascii
                && (entry.flags & FLAG_ALL_ASCII != 0
                    || !self.ascii_special_possible
                    || !contains_ascii_fold_special(name))
            {
                for &byte in name {
                    if state.feed(byte.to_ascii_lowercase()) {
                        return true;
                    }
                }
            } else {
                for folded_char in FoldedChars::new(name) {
                    let mut encoded = [0u8; 4];
                    for &byte in folded_char.encode_utf8(&mut encoded).as_bytes() {
                        if state.feed(byte) {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }
}

#[inline]
fn contains_ascii_fold_special(bytes: &[u8]) -> bool {
    let mut index = 0usize;
    while index + 1 < bytes.len() {
        if bytes[index] == 0xc4 && bytes[index + 1] == 0xb0 {
            return true;
        }
        if bytes[index] == 0xe2
            && index + 2 < bytes.len()
            && bytes[index + 1] == 0x84
            && bytes[index + 2] == 0xaa
        {
            return true;
        }
        index += 1;
    }
    false
}

#[inline]
fn contains_required_ascii_mask(bytes: &[u8], required: u128) -> bool {
    let mut found = 0u128;
    for &byte in bytes {
        if byte.is_ascii() {
            found |= 1u128 << byte.to_ascii_lowercase();
            if found & required == required {
                return true;
            }
        }
    }
    found & required == required
}

#[inline]
fn bytes_contains(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle.len() > haystack.len() {
        return false;
    }
    let first = needle[0];
    let limit = haystack.len() - needle.len();
    let mut start = 0usize;
    while start <= limit {
        if haystack[start] == first && &haystack[start..start + needle.len()] == needle {
            return true;
        }
        start += 1;
    }
    false
}

struct KmpState<'a> {
    needle: &'a [u8],
    prefix: &'a [usize],
    matched: usize,
}

impl KmpState<'_> {
    #[inline]
    fn feed(&mut self, byte: u8) -> bool {
        if self.matched == self.needle.len() {
            return true;
        }
        while self.matched > 0 && self.needle[self.matched] != byte {
            self.matched = self.prefix[self.matched - 1];
        }
        if self.needle[self.matched] == byte {
            self.matched += 1;
        }
        self.matched == self.needle.len()
    }
}

fn is_case_stable(query: &str) -> bool {
    query.chars().all(|character| {
        !character.is_lowercase()
            && !character.is_uppercase()
            && character.to_lowercase().eq(std::iter::once(character))
    })
}

#[inline]
fn ascii_contains_folded(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle.len() > haystack.len() {
        return false;
    }
    let first = needle[0];
    let limit = haystack.len() - needle.len();
    let mut start = 0usize;
    while start <= limit {
        if haystack[start].to_ascii_lowercase() == first
            && haystack[start..start + needle.len()].eq_ignore_ascii_case(needle)
        {
            return true;
        }
        start += 1;
    }
    false
}

fn kmp_prefix(needle: &[u8]) -> Vec<usize> {
    let mut prefix = vec![0usize; needle.len()];
    let mut matched = 0usize;
    for index in 1..needle.len() {
        while matched > 0 && needle[index] != needle[matched] {
            matched = prefix[matched - 1];
        }
        if needle[index] == needle[matched] {
            matched += 1;
        }
        prefix[index] = matched;
    }
    prefix
}
