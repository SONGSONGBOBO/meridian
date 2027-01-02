//! The wire format only admits public media fingerprints and small numeric
//! positions or switches. Never forward an arbitrary business object or text.
use super::{Fault, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const PAGE: usize = 200;
const MAX_SAFE: i64 = 9_007_199_254_740_991;

pub(super) fn hex_id(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub(super) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.trim() == name
        && name.chars().count() <= 24
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || " ·_-（）()".contains(c))
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Management {
    Create {
        name: String,
    },
    Rename {
        profile_id: String,
        expected_name: String,
        name: String,
    },
    Remove {
        profile_id: String,
        expected_name: String,
        revision: i64,
    },
    Bind {
        device_id: String,
        profile_id: String,
        expected: Option<String>,
    },
    Unbind {
        device_id: String,
        expected: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Change {
    pub kind: String,
    pub key: String,
    pub base: i64,
    pub value: Value, // required, explicit null means delete
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Pull {
    pub binding_id: String,
    pub after: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Push {
    pub binding_id: String,
    pub changes: Vec<Change>,
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "action",
    content = "request",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Action {
    Current,
    Pull(Pull),
    Push(Push),
}

impl Action {
    pub fn check(&self) -> Result<()> {
        let valid = match self {
            Self::Current => true,
            Self::Pull(p) => hex_id(&p.binding_id, 32) && (0..=MAX_SAFE).contains(&p.after),
            Self::Push(p) => {
                let mut seen = HashSet::new();
                hex_id(&p.binding_id, 32)
                    && (1..=100).contains(&p.changes.len())
                    && p.changes.iter().all(|c| {
                        (0..=MAX_SAFE).contains(&c.base)
                            && valid_item(&c.kind, &c.key, &c.value)
                            && seen.insert((&c.kind, &c.key))
                    })
            }
        };
        valid.then_some(()).ok_or(Fault::Invalid)
    }

    pub fn check_reply(&self, reply: &Reply) -> Result<()> {
        let valid = match (self, reply) {
            (Self::Current, Reply::Identity(me)) => {
                [&me.space_id, &me.profile_id, &me.binding_id]
                    .iter()
                    .all(|id| hex_id(id, 32))
                    && valid_name(&me.name)
                    && (0..=MAX_SAFE).contains(&me.revision)
            }
            (
                Self::Pull(p),
                Reply::Page {
                    items,
                    cursor,
                    more,
                },
            ) => {
                let mut last = p.after;
                items.len() <= PAGE
                    && (!*more || items.len() == PAGE)
                    && items.iter().all(|i| {
                        let newer = i.revision > last;
                        last = i.revision;
                        newer && i.valid()
                    })
                    && last == *cursor
            }
            (Self::Push(p), Reply::Saved { applied, conflicts }) => {
                let mut seen = HashSet::new();
                applied.len() + conflicts.len() == p.changes.len()
                    && applied.iter().chain(conflicts).all(|i| {
                        i.valid()
                            && seen.insert((&i.kind, &i.key))
                            && p.changes.iter().any(|c| c.kind == i.kind && c.key == i.key)
                    })
                    && applied.iter().all(|i| i.revision > 0)
            }
            _ => false,
        };
        valid.then_some(()).ok_or(Fault::Unavailable)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Identity {
    pub profile_id: String,
    pub binding_id: String,
    pub name: String,
    pub space_id: String,
    pub revision: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Item {
    pub kind: String,
    pub key: String,
    pub value: Value,
    pub revision: i64,
    pub updated_at: i64,
}

impl Item {
    fn valid(&self) -> bool {
        (0..=MAX_SAFE).contains(&self.revision)
            && (0..=MAX_SAFE).contains(&self.updated_at)
            && (self.revision > 0 || self.value.is_null())
            && valid_item(&self.kind, &self.key, &self.value)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Reply {
    Identity(Identity),
    Page {
        items: Vec<Item>,
        cursor: i64,
        more: bool,
    },
    Saved {
        applied: Vec<Item>,
        conflicts: Vec<Item>,
    },
}

fn integer(v: &Value, max: u64) -> bool {
    v.as_u64().is_some_and(|n| n <= max)
}

fn between(v: &Value, min: f64, max: f64) -> bool {
    v.as_f64().is_some_and(|n| (min..=max).contains(&n))
}

fn valid_item(kind: &str, key: &str, value: &Value) -> bool {
    // SHA-256("preference\n" + category). Keep the base server independent
    // of optional media features, and reject a valid shape under another key.
    const VIDEO: &str = "463ee5ee7e3bf7588d0c977a727e375d578838c36c09d95a5e2a2a664d050f08";
    const READER: &str = "ab97ec4ccc272da98df6f1aa4c6f75a678146999b29708a2008dad31af92dff3";
    const MUSIC: &str = "5a6e7fa48148916f5ddfe9927678082e079abc3ed1b8dd9743314fe41bf6d04c";
    if !hex_id(key, 64)
        || !matches!(
            kind,
            "reading"
                | "bookmark"
                | "playback"
                | "episode"
                | "history"
                | "favorite"
                | "follow"
                | "watched"
                | "preference"
        )
    {
        return false;
    }
    if value.is_null() {
        return true;
    }
    let Some(obj) = value.as_object() else {
        return false;
    };
    // Each shape tests every required property and the complete property count.
    let count = obj.len();
    let media = value["media"].as_str();
    let position = || {
        between(&value["duration"], 0.001, 604_800.0)
            && between(
                &value["seconds"],
                0.,
                value["duration"].as_f64().unwrap_or_default() + 1.,
            )
    };
    let reading = || {
        integer(&value["sections"], 10_000_000)
            && integer(&value["section"], 9_999_999)
            && value["section"].as_u64() < value["sections"].as_u64()
            && between(&value["fraction"], 0., 1.)
    };
    match kind {
        "reading" => count == 3 && reading(),
        "bookmark" => {
            count == 4 && reading() && value["book"].as_str().is_some_and(|s| hex_id(s, 64))
        }
        "playback" => count == 2 && position(),
        "episode" => {
            count == 4
                && position()
                && integer(&value["index"], 1999)
                && value["finished"].is_boolean()
        }
        "watched" => {
            count == 2
                && integer(&value["index"], 1999)
                && value["series"].as_str().is_some_and(|s| hex_id(s, 64))
        }
        "follow" => count == 1 && media == Some("vod"),
        "history" | "favorite" => {
            count == 1 && matches!(media, Some("video" | "book" | "live" | "vod" | "music"))
        }
        "preference" => match count {
            2 if key == VIDEO => between(&value["rate"], 0.5, 2.) && value["autoNext"].is_boolean(),
            3 if key == MUSIC => {
                between(&value["rate"], 0.5, 2.)
                    && value["shuffle"].is_boolean()
                    && matches!(value["repeat"].as_str(), Some("off" | "one" | "all"))
            }
            8 if key == READER => {
                matches!(
                    value["theme"].as_str(),
                    Some("white" | "paper" | "mint" | "night")
                ) && between(&value["size"], 14., 36.)
                    && between(&value["line"], 1.35, 2.75)
                    && between(&value["width"], 500., 980.)
                    && value["serif"].is_boolean()
                    && value["indent"].is_boolean()
                    && between(&value["zoom"], 0.5, 3.)
                    && between(&value["paperZoom"], 0.75, 2.5)
            }
            _ => false,
        },
        _ => false,
    }
}
