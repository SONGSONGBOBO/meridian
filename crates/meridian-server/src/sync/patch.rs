//! Deltas refer to positions in a particular, verified JSON revision. A full
//! document is used for initial sync, missing history or a larger delta.
use super::{
    model::{digest, pack, MAX_BODY},
    Failure, Result,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) enum Transfer {
    Full(Value),
    Delta {
        base: String,
        digest: String,
        edits: Vec<Edit>,
    },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Edit {
    path: Vec<Value>,
    value: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    range: Option<(usize, usize)>,
}
const MAX_EDITS: usize = 2048;
fn compare(old: &Value, new: &Value, path: &mut Vec<Value>, out: &mut Vec<Edit>) {
    if old == new || out.len() > MAX_EDITS {
        return;
    }
    if path.len() < 16 {
        match (old, new) {
            (Value::Object(a), Value::Object(b))
                if a.len() == b.len() && a.keys().all(|k| b.contains_key(k)) =>
            {
                for (k, v) in a {
                    path.push(Value::String(k.clone()));
                    compare(v, &b[k], path, out);
                    path.pop();
                    if out.len() > MAX_EDITS {
                        return;
                    }
                }
                return;
            }
            (Value::Array(a), Value::Array(b)) if a.len() == b.len() => {
                for (i, (l, r)) in a.iter().zip(b.iter()).enumerate() {
                    if l != r {
                        path.push(Value::from(i));
                        compare(l, r, path, out);
                        path.pop();
                    }
                    if out.len() > MAX_EDITS {
                        return;
                    }
                }
                return;
            }
            (Value::Array(a), Value::Array(b)) => {
                let start = a.iter().zip(b).take_while(|(a, b)| a == b).count();
                let tail = a[start..]
                    .iter()
                    .rev()
                    .zip(b[start..].iter().rev())
                    .take_while(|(a, b)| a == b)
                    .count();
                out.push(Edit {
                    path: path.clone(),
                    value: Value::Array(b[start..b.len() - tail].to_vec()),
                    range: Some((start, a.len() - tail)),
                });
                return;
            }
            _ => {}
        }
    }
    out.push(Edit {
        path: path.clone(),
        value: new.clone(),
        range: None,
    });
}
impl Transfer {
    pub fn build(previous: Option<&str>, value: Value) -> Result<Self> {
        let raw = pack(&value)?;
        if let Some(prev) = previous.filter(|_| raw.len() > 256) {
            let mut edits = Vec::new();
            compare(
                &serde_json::from_str(prev)?,
                &value,
                &mut Vec::new(),
                &mut edits,
            );
            if edits.len() <= MAX_EDITS && serde_json::to_vec(&edits)?.len() + 192 < raw.len() {
                return Ok(Self::Delta {
                    base: digest(prev),
                    digest: digest(&raw),
                    edits,
                });
            }
        }
        Ok(Self::Full(value))
    }
    pub fn resolve(self, previous: Option<&str>) -> Result<Value> {
        match self {
            Self::Full(v) => {
                pack(&v)?;
                Ok(v)
            }
            Self::Delta {
                base,
                digest: want,
                edits,
            } => {
                if edits.len() > MAX_EDITS || serde_json::to_vec(&edits)?.len() > MAX_BODY {
                    return Err(Failure::stale());
                }
                let raw = previous
                    .filter(|s| digest(s) == base)
                    .ok_or_else(Failure::stale)?;
                let mut value: Value = serde_json::from_str(raw)?;
                for e in edits {
                    if e.path.len() > 16 {
                        return Err(Failure::stale());
                    }
                    let mut slot = &mut value;
                    for key in &e.path {
                        slot = match key {
                            Value::String(k) => slot.get_mut(k),
                            _ => key
                                .as_u64()
                                .and_then(|i| usize::try_from(i).ok())
                                .and_then(|i| slot.get_mut(i)),
                        }
                        .ok_or_else(Failure::stale)?;
                    }
                    if let Some((lo, hi)) = e.range {
                        let list = slot.as_array_mut().ok_or_else(Failure::stale)?;
                        let Value::Array(rows) = e.value else {
                            return Err(Failure::stale());
                        };
                        if lo > hi
                            || hi > list.len()
                            || list.len() - (hi - lo) + rows.len() > 200_000
                        {
                            return Err(Failure::stale());
                        }
                        list.splice(lo..hi, rows);
                    } else {
                        *slot = e.value;
                    }
                }
                if digest(&pack(&value)?) != want {
                    return Err(Failure::stale());
                }
                Ok(value)
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn sparse_updates_include_only_edited_rows_and_reject_wrong_base() {
        let mut v = json!({"channels":(0..1000).map(|i|json!({"name":format!("台{i}"),"priority":i})).collect::<Vec<_>>()});
        let raw = v.to_string();
        for i in [2usize, 503, 901] {
            v["channels"][i]["priority"] = json!(12);
        }
        let patch = Transfer::build(Some(&raw), v.clone()).unwrap();
        assert!(serde_json::to_vec(&patch).unwrap().len() < 512);
        assert!(patch.clone().resolve(Some("[]")).is_err());
        assert_eq!(patch.resolve(Some(&raw)).unwrap(), v);
        v["channels"]
            .as_array_mut()
            .unwrap()
            .insert(999, json!({"name":"新增"}));
        assert_eq!(
            Transfer::build(Some(&raw), v.clone())
                .unwrap()
                .resolve(Some(&raw))
                .unwrap(),
            v
        );
    }
}
