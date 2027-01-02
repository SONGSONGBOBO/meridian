use super::{adapters::Item, Failure, Result};
use meridian_core::{
    platform::share::{groups::PublicPeer, ShareDeviceStore},
    AppService,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(super) const HOST: &str = "host";
pub(super) const MAX_BODY: usize = 16 * 1024 * 1024;
pub(super) const MAX_PUBLICATIONS: i64 = 4096;
pub(super) const MAX_VERSIONS: i64 = 6;

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Policy {
    pub publish: bool,
    pub download: bool,
    pub collaborate: bool,
}
impl Policy {
    pub fn host() -> Self {
        Self {
            publish: true,
            download: true,
            collaborate: true,
        }
    }
}
#[derive(Clone)]
pub(super) struct Group {
    pub id: String,
    pub name: String,
    pub host: String,
    pub node: String,
    pub peers: Vec<PublicPeer>,
}
impl Group {
    pub fn owned(&self) -> bool {
        self.node == HOST
    }
    pub fn peer(&self, id: &str) -> bool {
        self.peers.iter().any(|p| p.id == id)
    }
    pub fn all(store: &ShareDeviceStore) -> Result<Vec<Self>> {
        let panel = store.group_panel(None)?;
        let mut groups: Vec<_> = panel
            .groups
            .into_iter()
            .map(|g| Self {
                id: g.id,
                name: g.name,
                host: g.host,
                node: HOST.into(),
                peers: g.servers,
            })
            .collect();
        for l in panel.joined {
            groups.push(Self {
                id: l.id.clone(),
                name: l.group_name,
                host: "组主机".into(),
                node: l.id,
                peers: vec![],
            });
        }
        Ok(groups)
    }
    pub fn find(store: &ShareDeviceStore, id: &str) -> Result<Self> {
        Self::all(store)?
            .into_iter()
            .find(|g| g.id == id)
            .ok_or_else(Failure::denied)
    }
    pub fn name_for(&self, id: &str) -> String {
        if id == HOST {
            self.host.clone()
        } else {
            self.peers
                .iter()
                .find(|p| p.id == id)
                .map(|p| p.name.clone())
                .unwrap_or_else(|| "已离组服务器".into())
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Command {
    pub action: String,
    pub group: String,
    pub peer: String,
    pub policy: Option<Policy>,
    pub code: Option<String>,
    pub auto: Option<bool>,
    pub id: String,
    pub kind: String,
    pub local_id: Option<String>,
    pub name: String,
    pub lines: Vec<String>,
    pub version: Option<String>,
    pub mode: String,
    pub revision: i64,
    pub target: Option<i64>,
    pub proposal: Option<String>,
    pub choice: String,
    pub note: String,
    pub accept: Option<bool>,
}
impl Command {
    pub fn label(&self) -> &'static str {
        match self.action.as_str() {
            "issue" => "生成配对码",
            "accept" => "配对服务器",
            "revoke" => "撤销配对",
            "policy" => "服务器权限",
            "enable" => "自动同步",
            "sync" => "立即同步",
            "publish" => "发布来源",
            "withdraw" => "撤回来源",
            "update" => "发布更新",
            "mode" => "更改共享方式",
            "rollback" => "恢复版本",
            "subscribe" => "订阅来源",
            "pull" => "获取更新",
            "resolve" => "处理冲突",
            "unsubscribe" => "停止订阅",
            "watch" => "订阅设置",
            "propose" => "提交修改",
            "decide" => "审核修改",
            "listSave" => "保存清单",
            "listDelete" => "删除清单",
            "check" => "检查来源",
            _ => "",
        }
    }
    pub fn automatic(&self) -> Result<bool> {
        self.auto.ok_or_else(Failure::stale)
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Card {
    pub id: String,
    pub node: String,
    pub local_id: String,
    pub kind: String,
    pub name: String,
    pub mode: String,
    pub revision: i64,
    pub updated_at: i64,
    pub count: usize,
    pub health: Option<String>,
    pub available: bool,
    pub version: String,
    pub digest: String,
    pub withdrawn: bool,
    pub adapter: u32,
}
impl Card {
    pub fn from_item(item: &Item, id: &str, node: &str, mode: &str) -> Self {
        Self {
            id: id.into(),
            node: node.into(),
            local_id: item.id.clone(),
            kind: item.kind.clone(),
            name: item.name.clone(),
            mode: mode.into(),
            revision: 0,
            updated_at: 0,
            count: item.count,
            health: item.health.clone(),
            available: item.available(mode),
            version: item.version.clone(),
            digest: String::new(),
            withdrawn: false,
            adapter: 1,
        }
    }
    pub fn verify(&self) -> Result<()> {
        if !valid_id(&self.id)
            || !(self.node == HOST || valid_id(&self.node))
            || !safe_id(&self.local_id)
            || !safe_id(&self.version)
            || !matches!(self.mode.as_str(), "proxy" | "copy" | "collab")
            || !matches!(
                self.kind.as_str(),
                "live"
                    | "guide"
                    | "vod"
                    | "music"
                    | "book"
                    | "list"
                    | "collection"
                    | "playlist"
                    | "tag"
            )
            || !text_ok(&self.name, 160)
            || self.health.as_ref().is_some_and(|s| !text_ok(s, 160))
            || self.count > 1_000_000
            || self.revision < 0
            || self.adapter == 0
        {
            return Err("来源缺少可公开的名称或版本，请检查后重试".into());
        }
        Ok(())
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Proposal {
    pub id: String,
    pub publication: String,
    pub name: String,
    pub author: String,
    pub base: i64,
    pub created_at: i64,
    pub note: String,
}
#[derive(Debug, Clone)]
pub(super) struct Subscription {
    pub id: String,
    pub local_id: String,
    pub kind: String,
    pub version: String,
    pub base: i64,
    pub auto: bool,
    pub state: String,
    pub error: Option<String>,
}
pub(super) fn uuid() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
pub(super) fn valid_id(v: &str) -> bool {
    v.len() == 32 && v.bytes().all(|c| c.is_ascii_hexdigit())
}
pub(super) fn safe_id(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 200
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}
pub(super) fn text_ok(s: &str, max: usize) -> bool {
    if s.trim().is_empty() || s.chars().count() > max || s.chars().any(char::is_control) {
        return false;
    }
    let l = s.to_ascii_lowercase();
    ![
        "://",
        "password=",
        "username=",
        "secret=",
        "token=",
        "key=",
        "cookie:",
        "authorization:",
        "bearer ",
        "mg1.",
        "ms1.",
        "#meridian-",
        "\\",
        "data:",
        "file:",
    ]
    .iter()
    .any(|v| l.contains(v))
}
pub(super) fn digest(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}
pub(super) fn pack(v: &Value) -> Result<String> {
    let s = serde_json::to_string(v)?;
    if s.len() > MAX_BODY {
        return Err("单个来源超过 16 MiB，请分批发布".into());
    }
    Ok(s)
}
pub(super) async fn cards(svc: &AppService, root: &str, scope: &str) -> Result<Vec<Card>> {
    let rows:Vec<String>=sqlx::query_scalar("SELECT card FROM source_publications WHERE root=? AND scope=? ORDER BY withdrawn ASC,revision DESC,id")
        .bind(root).bind(scope).fetch_all(svc.pool()).await?;
    rows.iter().map(|r| Ok(serde_json::from_str(r)?)).collect()
}
pub(super) async fn subscriptions(
    svc: &AppService,
    root: &str,
    scope: &str,
) -> Result<Vec<Subscription>> {
    use sqlx::Row;
    let rows=sqlx::query("SELECT id,local_id,kind,version,base,automatic,state,error FROM source_subscriptions WHERE root=? AND scope=?")
         .bind(root).bind(scope).fetch_all(svc.pool()).await?;
    Ok(rows
        .into_iter()
        .map(|r| Subscription {
            id: r.get(0),
            local_id: r.get(1),
            kind: r.get(2),
            version: r.get(3),
            base: r.get(4),
            auto: r.get(5),
            state: r.get(6),
            error: r.get(7),
        })
        .collect())
}
pub(super) async fn proposals(svc: &AppService, root: &str, scope: &str) -> Result<Vec<Proposal>> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT summary FROM sync_proposals WHERE root=? AND scope=? ORDER BY created DESC",
    )
    .bind(root)
    .bind(scope)
    .fetch_all(svc.pool())
    .await?;
    rows.iter().map(|r| Ok(serde_json::from_str(r)?)).collect()
}
