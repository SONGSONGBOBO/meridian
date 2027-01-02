//! Explicitly authored public reading, listening and recommendation lists.
//! A list contains labels, never a path, file, URL, ticket, or private history.
use super::{
    adapters::Item,
    model::{text_ok, uuid, Command},
    root,
};
use meridian_core::AppService;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    kind: String,
    name: String,
    lines: Vec<String>,
}
type Result<T> = std::result::Result<T, String>;
const DB: &str = "清单暂时无法读取或写入";
const STALE: &str = "清单已变更，请刷新后重试";
const LIMIT: usize = 1000;
fn parse(value: &Value) -> Result<List> {
    let v: List = serde_json::from_value(value.clone()).map_err(|_| "清单格式无效")?;
    let safe =
        |s: &str| text_ok(s, 160) && !s.contains(['/', '\\', '@', '?', '#']) && !s.contains("www.");
    if !matches!(v.kind.as_str(), "collection" | "playlist" | "list" | "tag")
        || !safe(&v.name)
        || v.lines.is_empty()
        || v.lines.len() > LIMIT
        || !v.lines.iter().all(|s| safe(s))
        || value.to_string().len() > 192 * 1024
    {
        return Err(
            "请输入清单名称和 1–1000 行标题，每行最多 160 字，不要填写链接、路径或账号".into(),
        );
    }
    Ok(v)
}
pub(crate) fn validate(v: &Value) -> Result<()> {
    parse(v).map(|_| ())
}
fn item(list: List, id: String, version: String) -> Item {
    Item {
        kind: list.kind,
        id,
        name: list.name,
        version,
        count: list.lines.len(),
        enabled: true,
        blocked: None,
        proxy: false,
        health: None,
    }
}
pub(crate) async fn list(svc: &AppService) -> Result<Vec<Item>> {
    let rows:Vec<(String,String,String)>=sqlx::query_as("SELECT id,version,content FROM sync_lists WHERE root=(SELECT id FROM active_root) ORDER BY id")
        .fetch_all(svc.pool()).await.map_err(|_|DB)?;
    rows.into_iter()
        .map(|(id, version, text)| {
            Ok(item(
                serde_json::from_str(&text).map_err(|_| DB)?,
                id,
                version,
            ))
        })
        .collect()
}
pub(crate) async fn export(svc: &AppService, id: &str) -> Result<Value> {
    let text: String = sqlx::query_scalar(
        "SELECT content FROM sync_lists WHERE root=(SELECT id FROM active_root) AND id=?",
    )
    .bind(id)
    .fetch_one(svc.pool())
    .await
    .map_err(|_| STALE)?;
    serde_json::from_str(&text).map_err(|_| DB.into())
}
pub(crate) async fn apply(
    svc: &AppService,
    id: Option<&str>,
    expected: Option<&str>,
    payload: Value,
) -> Result<Item> {
    let list = parse(&payload)?;
    let key = root(svc).await.map_err(|_| DB)?;
    let version = uuid();
    let content = payload.to_string();
    let local = id.map(str::to_owned).unwrap_or_else(uuid);
    let mut tx = svc
        .pool()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| DB)?;
    let r=match (id,expected){
        (None,None)=>sqlx::query("INSERT INTO sync_lists(root,id,version,content) SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM sync_lists WHERE root=?)<512")
            .bind(key).bind(&local).bind(&version).bind(content).bind(key).execute(&mut *tx).await,
        (Some(id),Some(previous))=>sqlx::query("UPDATE sync_lists SET version=?,content=? WHERE root=? AND id=? AND version=? AND json_extract(content,'$.kind')=?")
             .bind(&version).bind(content).bind(key).bind(id).bind(previous).bind(&list.kind).execute(&mut *tx).await,
        _=>return Err(STALE.into())
    }.map_err(|_|DB)?;
    if r.rows_affected() != 1 {
        return Err(if id.is_some() {
            STALE
        } else {
            "每个工作区最多 512 份清单"
        }
        .into());
    }
    tx.commit().await.map_err(|_| DB)?;
    svc.publish("sync-sources");
    Ok(item(list, local, version))
}
pub(super) async fn command(svc: &AppService, c: &Command) -> Result<Value> {
    match c.action.as_str() {
        "listSave" => {
            let item = apply(
                svc,
                c.local_id.as_deref(),
                c.version.as_deref(),
                json!({"kind":c.kind,"name":c.name.trim(),"lines":c.lines}),
            )
            .await?;
            Ok(json!({"message":"已保存到本机清单","data":item}))
        }
        "listRead" => {
            let (raw,version):(String,String)=sqlx::query_as("SELECT content,version FROM sync_lists WHERE root=(SELECT id FROM active_root) AND id=?")
                .bind(c.local_id.as_deref().ok_or(STALE)?).fetch_one(svc.pool()).await.map_err(|_|STALE)?;
            let mut v: Value = serde_json::from_str(&raw).map_err(|_| DB)?;
            v["version"] = json!(version);
            Ok(json!({"message":"已读取清单","data":v}))
        }
        "listDelete" => {
            let n=sqlx::query("DELETE FROM sync_lists WHERE root=(SELECT id FROM active_root) AND id=? AND version=?")
               .bind(c.local_id.as_deref().ok_or(STALE)?).bind(c.version.as_deref().ok_or(STALE)?).execute(svc.pool()).await.map_err(|_|DB)?;
            if n.rows_affected() != 1 {
                return Err(STALE.into());
            }
            svc.publish("sync-sources");
            Ok(json!({"message":"已从本机删除清单"}))
        }
        _ => Err("未知清单操作".into()),
    }
}
