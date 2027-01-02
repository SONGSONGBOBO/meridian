//! Shared groups exchange one public rule, never a book, profile, login,
//! enable switch or compiled adapter. Local source ids stay on their owner.
use super::adapters::Item;
use meridian_core::{
    modules::books::online::{validate_sync_book_rule, SyncBookSource},
    AppService, CoreError,
};
use serde_json::{json, Value};

const INVALID: &str = "书源同步内容格式不正确";

fn error(error: CoreError) -> String {
    match error {
        CoreError::BadRequest(message) | CoreError::Conflict(message) => message,
        _ => "无法读写本机书源，请刷新后重试".into(),
    }
}

fn item(source: SyncBookSource) -> Item {
    let eligible = source.blocked.is_none();
    let proxy = source.enabled && eligible && uuid::Uuid::parse_str(&source.id).is_ok();
    Item {
        kind: "book".into(),
        id: source.id,
        name: source.name,
        version: source.revision.to_string(),
        count: 1,
        enabled: source.enabled,
        // Public operations still require the ordinary device, workspace and
        // source checks. A hidden or ineligible rule has no proxy shortcut.
        proxy,
        blocked: source.blocked,
        health: (eligible && source.search_errors > 0).then(|| "最近搜索失败".into()),
    }
}

pub(crate) async fn list(svc: &AppService) -> Result<Vec<Item>, String> {
    Ok(svc
        .sync_book_sources()
        .await
        .map_err(error)?
        .into_iter()
        .map(item)
        .collect())
}

// The top-level name is the only copy, so renames and rollback cannot
// create conflicting registry and business names.
fn definition(payload: &Value) -> Result<Value, String> {
    if payload.as_object().is_none_or(|object| object.len() != 3)
        || payload["kind"] != "book"
        || !payload["name"].is_string()
        || !payload["rule"].is_object()
        || payload["rule"].get("bookSourceName").is_some()
    {
        return Err(INVALID.into());
    }
    let mut rule = payload["rule"].clone();
    rule["bookSourceName"] = payload["name"].clone();
    Ok(rule)
}

pub(crate) fn validate(payload: &Value) -> Result<(), String> {
    validate_sync_book_rule(&definition(payload)?)
}

pub(crate) async fn export(svc: &AppService, id: &str) -> Result<Value, String> {
    let mut rule = svc.export_sync_book_rule(id).await.map_err(error)?;
    let name = rule
        .as_object_mut()
        .and_then(|o| o.remove("bookSourceName"))
        .ok_or(INVALID)?;
    let payload = json!({"kind":"book", "name":name, "rule":rule});
    validate(&payload)?;
    Ok(payload)
}

pub(crate) async fn apply(
    svc: &AppService,
    id: Option<&str>,
    expected: Option<&str>,
    payload: Value,
) -> Result<Item, String> {
    validate(&payload)?;
    let revision = match (id, expected) {
        (None, None) => None,
        (Some(_), Some(version)) => Some(
            version
                .parse::<i64>()
                .ok()
                .filter(|n| *n > 0 && n.to_string() == version)
                .ok_or("本机书源版本无效，请刷新")?,
        ),
        _ => return Err("请先核对本机书源版本".into()),
    };
    svc.apply_sync_book_rule(id, revision, definition(&payload)?)
        .await
        .map(item)
        .map_err(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use meridian_core::CoreConfig;

    async fn service(tmp: &tempfile::TempDir, name: &str) -> AppService {
        let mut config = CoreConfig::new(tmp.path().join(name), tmp.path().join("data"));
        config.discover_tools = false;
        AppService::new(config).await.unwrap()
    }

    fn example() -> Value {
        serde_json::from_str(include_str!(
            "../../../meridian-book-source/examples/wikisource.json"
        ))
        .unwrap()
    }

    #[tokio::test]
    async fn book_transfer_is_inert_until_local_review_and_preserves_version_guards() {
        let tmp = tempfile::tempdir().unwrap();
        let a = service(&tmp, "from").await;
        let b = service(&tmp, "to").await;
        let mut raw = example();
        raw["enabled"] = json!(true);
        raw["bookSourceComment"] = json!("private account notes");
        a.import_sources(serde_json::to_vec(&raw).unwrap(), true)
            .await
            .unwrap();
        let src = list(&a).await.unwrap().remove(0);
        assert!(!src.proxy && !src.enabled && src.blocked.is_none());
        a.switch_source(&src.id, true, 1).await.unwrap();
        a.prioritize_source(&src.id, 1, 60).await.unwrap();
        sqlx::query(
            "INSERT INTO book_source_health VALUES(?,'search',0,0,1,'private upstream details')",
        )
        .bind(&src.id)
        .execute(a.pool())
        .await
        .unwrap();
        let active = list(&a).await.unwrap().remove(0);
        assert!(active.proxy && active.enabled);
        assert_eq!(active.version, src.version);
        assert_eq!(active.health.as_deref(), Some("最近搜索失败"));
        let payload = export(&a, &active.id).await.unwrap();
        assert_eq!(payload["kind"], "book");
        assert_eq!(payload["name"], active.name);
        assert_eq!(definition(&payload).unwrap(), example());
        assert!(!payload.to_string().contains("private"));
        let copy = apply(&b, None, None, payload.clone()).await.unwrap();
        assert_ne!(copy.id, active.id);
        assert!(!copy.enabled && !copy.proxy && copy.blocked.is_none());
        assert_eq!(b.book_sources(true).await.unwrap()[0].priority, 0);
        assert_eq!(export(&b, &copy.id).await.unwrap(), payload);
        assert!(apply(&b, None, None, payload.clone()).await.is_err());
        let mut changed = payload.clone();
        changed["name"] = json!("公开文库");
        for expected in [None, Some("0"), Some("01"), Some("stale")] {
            assert!(apply(&b, Some(&copy.id), expected, changed.clone())
                .await
                .is_err());
        }
        let update = apply(&b, Some(&copy.id), Some(&copy.version), changed.clone())
            .await
            .unwrap();
        assert_ne!(update.version, copy.version);
        assert_eq!(update.id, copy.id);
        assert_eq!(update.name, "公开文库");
        assert!(
            apply(&b, Some(&copy.id), Some(&copy.version), payload.clone())
                .await
                .is_err()
        );
        assert_eq!(export(&b, &copy.id).await.unwrap(), changed);
        assert_eq!(export(&a, &active.id).await.unwrap(), payload);
        // The live access check outranks the cached decision and an older
        // feature snapshot, even when the rule revision has not changed.
        sqlx::query("UPDATE book_source_profiles SET private=1 WHERE source_id=?")
            .bind(&active.id)
            .execute(a.pool())
            .await
            .unwrap();
        assert!(a.check_book_source_access(&active.id, false).await.is_err());
        let hidden = list(&a).await.unwrap().remove(0);
        assert!(!hidden.proxy && hidden.blocked.is_some());
        assert!(export(&a, &active.id).await.is_err());
    }

    #[tokio::test]
    async fn book_sync_rejects_forged_envelopes_and_never_exposes_private_metadata() {
        let tmp = tempfile::tempdir().unwrap();
        let svc = service(&tmp, "host").await;
        let mut raw = example();
        raw["bookSourceName"] = json!("https://account.example.com/?token=private");
        raw["meridian"] = json!({"private":true});
        svc.import_sources(serde_json::to_vec(&raw).unwrap(), true)
            .await
            .unwrap();
        let src = list(&svc).await.unwrap().remove(0);
        svc.switch_source(&src.id, true, 1).await.unwrap();
        let restricted = list(&svc).await.unwrap().remove(0);
        assert!(restricted.enabled && !restricted.proxy && restricted.blocked.is_some());
        let serialized = serde_json::to_string(&restricted).unwrap();
        assert!(!serialized.contains("private") && !serialized.contains("https"));
        assert!(export(&svc, &src.id).await.is_err());
        let mut rule = example();
        let name = rule
            .as_object_mut()
            .unwrap()
            .remove("bookSourceName")
            .unwrap();
        let payload = json!({"kind":"book","name":name,"rule":rule});
        validate(&payload).unwrap();
        for (field, value) in [
            ("kind", json!("music")),
            ("name", json!("key https://example.org")),
            ("enabled", json!(true)),
            ("acl", json!({"all":true})),
            ("cookie", json!("private")),
            ("rule", example()),
            ("rule", Value::Null),
        ] {
            let mut forged = payload.clone();
            forged[field] = value;
            assert!(validate(&forged).is_err(), "{field}");
            assert!(apply(&svc, None, None, forged).await.is_err());
        }
        assert!(apply(&svc, Some(&src.id), Some(&src.version), payload)
            .await
            .is_err());
        assert_eq!(svc.source_json(&src.id, false).await.unwrap(), raw);
    }
}
