//! First-run presets go into the private workspace as inert templates.
//! They are never publications. The normal module importer creates the live
//! business row after review, independently of later preset updates.
use meridian_core::AppService;
use serde_json::Value;
use sqlx::SqliteConnection;

#[cfg(feature = "books")]
const BOOKS: &[(&str, &str)] = &[
    (
        "wiki",
        include_str!("../../../meridian-book-source/examples/wikisource.json"),
    ),
    (
        "fan",
        include_str!("../../../meridian-book-source/examples/fanqie.json"),
    ),
    (
        "qimao",
        include_str!("../../../meridian-book-source/examples/qimao.json"),
    ),
    (
        "openLibrary",
        include_str!("../../../meridian-book-source/examples/openlibrary.json"),
    ),
    (
        "chun",
        include_str!("../../../meridian-book-source/examples/chun18.json"),
    ),
    (
        "aozora",
        include_str!("../../../meridian-book-source/examples/aozora.json"),
    ),
    (
        "rust",
        include_str!("../../../meridian-book-source/examples/rust-book-zh.json"),
    ),
];

pub(super) async fn seed(db: &mut SqliteConnection, root: &str) -> Result<(), sqlx::Error> {
    #[cfg(feature = "books")]
    for (position, (id, rule)) in BOOKS.iter().enumerate() {
        seed_one(db, root, "book", id, position, rule).await?;
    }
    #[cfg(feature = "videos")]
    for (position, v) in crate::routes::vod::collection::suggestions()
        .into_iter()
        .enumerate()
    {
        if let Some(id) = v["id"].as_str() {
            seed_one(db, root, "vod", id, position, &v.to_string()).await?;
        }
    }
    Ok(())
}
async fn seed_one(
    db: &mut SqliteConnection,
    root: &str,
    kind: &str,
    id: &str,
    position: usize,
    content: &str,
) -> Result<(), sqlx::Error> {
    let stamp = super::model::digest(content);
    sqlx::query("INSERT INTO source_templates(root,kind,id,position,stamp,content) VALUES(?,?,?,?,?,?)
        ON CONFLICT(root,kind,id) DO UPDATE SET position=excluded.position,stamp=excluded.stamp,content=excluded.content
        WHERE stamp<>excluded.stamp OR position<>excluded.position")
        .bind(root).bind(kind).bind(id).bind(position as i64).bind(stamp).bind(content).execute(db).await?;
    Ok(())
}
async fn rows(
    svc: &AppService,
    kind: &str,
) -> Result<Vec<(String, String)>, meridian_core::CoreError> {
    let key = super::root(svc)
        .await
        .map_err(|_| meridian_core::CoreError::conflict("本机来源模板暂时不可用"))?;
    Ok(sqlx::query_as(
        "SELECT id,content FROM source_templates WHERE root=? AND kind=? ORDER BY position",
    )
    .bind(key)
    .bind(kind)
    .fetch_all(svc.pool())
    .await?)
}
#[cfg(feature = "videos")]
pub(crate) async fn video(svc: &AppService) -> Result<Vec<Value>, meridian_core::CoreError> {
    rows(svc, "vod")
        .await?
        .into_iter()
        .map(|(_, raw)| Ok(serde_json::from_str(&raw)?))
        .collect()
}
#[cfg(feature = "books")]
pub(crate) async fn books(
    svc: &AppService,
    admin: bool,
) -> Result<Vec<Value>, meridian_core::CoreError> {
    let mut items = vec![];
    for (id, text) in rows(svc, "book").await? {
        let definition: Value = serde_json::from_str(&text)?;
        let private = definition["meridian"]["private"] == true;
        if !admin && private {
            continue;
        }
        let mut item =
            serde_json::json!({"key":id,"address":definition["bookSourceUrl"],"private":private});
        if admin {
            item["raw"] = Value::String(text)
        }
        items.push(item);
    }
    Ok(items)
}
