//! Local catalogue boundaries. A group never receives the storage record.
use meridian_core::AppService;
use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    pub kind: String,
    pub id: String,
    pub name: String,
    pub version: String,
    pub count: usize,
    pub enabled: bool,
    pub blocked: Option<String>,
    pub proxy: bool,
    pub health: Option<String>,
}

type Result<T> = std::result::Result<T, String>;

impl Item {
    pub(super) fn available(&self, mode: &str) -> bool {
        if mode != "proxy" {
            return self.proxy;
        }
        match self.kind.as_str() {
            "live" | "guide" | "vod" => self.enabled,
            "music" => self.enabled && self.health.as_deref() != Some("需在本机填写密钥"),
            _ => self.proxy,
        }
    }
}

#[cfg(feature = "books")]
use super::books;
use super::lists;
#[cfg(feature = "music")]
use crate::routes::music::sync as music;
#[cfg(feature = "videos")]
use crate::routes::{live::sync as live, vod::sync as vod};

pub(super) async fn list(svc: &AppService) -> Result<Vec<Item>> {
    let mut items = Vec::new();
    items.extend(lists::list(svc).await?);
    #[cfg(feature = "videos")]
    {
        items.extend(live::list(svc).await?);
        items.extend(vod::list(svc).await?);
    }
    #[cfg(feature = "music")]
    items.extend(music::list(svc).await?);
    #[cfg(feature = "books")]
    items.extend(books::list(svc).await?);
    Ok(items)
}

macro_rules! delegate {
    ($kind:expr,$name:ident($($arg:expr),*) $(.$await:ident)?) => {
        match $kind {
            #[cfg(feature="videos")]
            "live"|"guide" => live::$name($($arg),*) $(.$await)?,
            #[cfg(feature="videos")]
            "vod"=>vod::$name($($arg),*) $(.$await)?,
            #[cfg(feature="books")]
            "book"=>books::$name($($arg),*) $(.$await)?,
            #[cfg(feature="music")]
            "music"=>music::$name($($arg),*) $(.$await)?,
            "collection"|"list"|"playlist"|"tag"=>lists::$name($($arg),*) $(.$await)?,
            _=>Err("本机未安装对应的来源模块，请启用或升级后重试".into())
        }
    }
}
pub(super) fn supported(kind: &str) -> bool {
    matches!(kind, "collection" | "list" | "playlist" | "tag")
        || (cfg!(feature = "videos") && matches!(kind, "live" | "guide" | "vod"))
        || (cfg!(feature = "books") && kind == "book")
        || (cfg!(feature = "music") && kind == "music")
}
pub(super) fn validate(kind: &str, payload: &Value) -> Result<()> {
    if payload.get("kind").and_then(Value::as_str) != Some(kind) {
        return Err("来源类别与内容不一致".into());
    }
    delegate!(kind, validate(payload))
}
pub(super) async fn check(_svc: &AppService, kind: &str, payload: &Value) -> Result<String> {
    validate(kind, payload)?;
    match kind {
        #[cfg(feature = "videos")]
        "live" | "guide" => live::check(_svc, payload).await,
        #[cfg(feature = "videos")]
        "vod" => vod::check(payload).await,
        #[cfg(feature = "music")]
        "music" => music::check(payload).await,
        "book" => Ok("本机编译书源规则成功，启用后可在书源管理检测具体内容".into()),
        _ => Ok("清单内容与格式有效".into()),
    }
}
pub(super) async fn export(svc: &AppService, kind: &str, id: &str) -> Result<Value> {
    let payload = delegate!(kind, export(svc, id).await)?;
    validate(kind, &payload)?;
    Ok(payload)
}
pub(super) async fn apply(
    svc: &AppService,
    kind: &str,
    id: Option<&str>,
    expected: Option<&str>,
    payload: Value,
) -> Result<Item> {
    validate(kind, &payload)?;
    delegate!(kind, apply(svc, id, expected, payload).await)
}
