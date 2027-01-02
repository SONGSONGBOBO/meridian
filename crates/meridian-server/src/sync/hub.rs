//! The group coordinator is the only issuer of publication revisions. No
//! device ACL, local credential, or local database row is a sync payload.
use super::{adapters, model::*, patch::Transfer, personal, root, transport, Failure, Result};
use meridian_core::{models::now_ms, platform::share::ShareDeviceStore, AppService};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};
use std::collections::BTreeMap;

const QUOTA: i64 = 128 * 1024 * 1024;
const PAGE: usize = 128;

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Request {
    Changes {
        after: i64,
    },
    Put {
        card: Box<Card>,
        base: i64,
        content: Option<Transfer>,
        accept: Option<String>,
    },
    Withdraw {
        id: String,
        base: i64,
    },
    Fetch {
        id: String,
        revision: i64,
        previous: i64,
        proposal: Option<String>,
    },
    Propose {
        id: String,
        base: i64,
        note: String,
        content: Value,
    },
    Reject {
        proposal: String,
    },
    Replicas {
        items: Vec<Replica>,
    },
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Replica {
    pub id: String,
    pub local_id: String,
    pub revision: i64,
    pub health: Option<String>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Feed {
    pub changes: Vec<Card>,
    pub cursor: i64,
    pub more: bool,
    pub policy: Policy,
    pub roster: BTreeMap<String, String>,
    pub proposals: Vec<Proposal>,
    #[serde(default)]
    pub pending: Vec<String>,
    pub versions: BTreeMap<String, Vec<i64>>,
}

pub(super) async fn policy(svc: &AppService, key: &str, group: &str, node: &str) -> Result<Policy> {
    if node == HOST {
        return Ok(Policy::host());
    }
    let raw: Option<String> =
        sqlx::query_scalar("SELECT policy FROM sync_policies WHERE root=? AND scope=? AND peer=?")
            .bind(key)
            .bind(group)
            .bind(node)
            .fetch_optional(svc.pool())
            .await?;
    Ok(serde_json::from_str(raw.as_deref().unwrap_or("{}"))?)
}

pub(super) async fn exchange(
    svc: &AppService,
    store: &ShareDeviceStore,
    group: &str,
    peer: &str,
    request: Value,
) -> std::result::Result<Value, String> {
    let denied = "服务器授权已失效".to_string();
    let g = Group::find(store, group).map_err(|_| denied.clone())?;
    if !g.owned()
        || !g.peer(peer)
        || !svc.group_sync().online()
        || !transport::paired(svc, store, peer).await?
    {
        return Err(denied);
    }
    if request["op"] == "personal" || request["op"] == "access" {
        let grant = request["grant"].as_str().ok_or_else(|| denied.clone())?;
        let member = store
            .sync_member(group, peer, grant)
            .ok_or_else(|| denied.clone())?;
        let out = if request["op"] == "access" {
            super::access::published(svc, group, peer)
                .await
                .map_err(|_| denied.clone())?
        } else {
            personal::relay(svc, store, &member, request["body"].clone()).await?
        };
        if store.sync_member(group, peer, grant).as_deref() != Some(member.as_str()) {
            return Err(denied);
        }
        return Ok(out);
    }
    let req = serde_json::from_value(request).map_err(|_| "不支持的同步消息")?;
    let result = operate(svc, store, &g, peer, req).await;
    if !transport::paired(svc, store, peer).await?
        || !Group::find(store, group).is_ok_and(|g| g.peer(peer))
    {
        return Err(denied);
    }
    Ok(match result {
        Ok(v) => json!({"ok":true,"data":v}),
        Err(Failure(status, msg)) => json!({"ok":false,"status":status.as_u16(),"message":msg}),
    })
}

pub(super) async fn request(
    svc: &AppService,
    store: &ShareDeviceStore,
    g: &Group,
    req: Request,
) -> Result<Value> {
    if g.owned() {
        return operate(svc, store, g, HOST, req).await;
    }
    if !svc.group_sync().online() {
        return Err("请先开启网络共享".into());
    }
    let mut response = transport::call(svc, store, &g.node, serde_json::to_value(req)?).await?;
    if !svc.group_sync().online() || !transport::paired(svc, store, &g.node).await? {
        return Err(Failure::denied());
    }
    if response["ok"] == true {
        return Ok(response["data"].take());
    }
    Err(match response["status"].as_u64() {
        Some(409) => Failure::stale(),
        Some(403) => Failure::denied(),
        _ => response["message"]
            .as_str()
            .filter(|m| text_ok(m, 150))
            .unwrap_or("组主机未接受本次请求")
            .into(),
    })
}

struct Actor<'a> {
    svc: &'a AppService,
    store: &'a ShareDeviceStore,
    g: &'a Group,
    key: &'a str,
    node: &'a str,
    rights: Policy,
}
impl Actor<'_> {
    async fn current(&self, db: &mut SqliteConnection, id: &str) -> Result<Option<Card>> {
        let s: Option<String> = sqlx::query_scalar(
            "SELECT card FROM source_publications WHERE root=? AND scope=? AND id=?",
        )
        .bind(self.key)
        .bind(&self.g.id)
        .bind(id)
        .fetch_optional(db)
        .await?;
        s.map(|s| serde_json::from_str(&s).map_err(Into::into))
            .transpose()
    }
    async fn snapshot(
        &self,
        db: &mut SqliteConnection,
        id: &str,
        revision: i64,
    ) -> Result<Option<String>> {
        if revision <= 0 {
            return Ok(None);
        }
        Ok(sqlx::query_scalar(
            "SELECT content FROM source_versions WHERE root=? AND scope=? AND id=? AND revision=?",
        )
        .bind(self.key)
        .bind(&self.g.id)
        .bind(id)
        .bind(revision)
        .fetch_optional(db)
        .await?)
    }
    fn active(&self, node: &str) -> bool {
        node == HOST || self.g.peer(node)
    }
    async fn recheck(&self, db: &mut SqliteConnection) -> Result<()> {
        let g = Group::find(self.store, &self.g.id)?;
        if !g.owned() || self.svc.vision_shutdown().is_cancelled() {
            return Err(Failure::denied());
        }
        if self.node == HOST {
            return Ok(());
        }
        if !g.peer(self.node) {
            return Err(Failure::denied());
        }
        let p: Option<String> = sqlx::query_scalar(
            "SELECT policy FROM sync_policies WHERE root=? AND scope=? AND peer=?",
        )
        .bind(self.key)
        .bind(&self.g.id)
        .bind(self.node)
        .fetch_optional(db)
        .await?;
        if serde_json::from_str::<Policy>(p.as_deref().unwrap_or("{}"))? != self.rights {
            return Err(Failure::stale());
        }
        Ok(())
    }
    async fn announce(&self, db: &mut SqliteConnection, c: &Card) -> Result<()> {
        let raw = serde_json::to_string(c)?;
        sqlx::query("INSERT INTO source_publications(root,scope,id,node,revision,withdrawn,card) VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(root,scope,id) DO UPDATE SET revision=excluded.revision, withdrawn=excluded.withdrawn, card=excluded.card")
            .bind(self.key).bind(&self.g.id).bind(&c.id).bind(&c.node).bind(c.revision).bind(c.withdrawn).bind(raw).execute(&mut *db).await?;
        // Keep one change per identity including its tombstone. Repeated edits
        // don't force a client that was offline to download obsolete versions.
        sqlx::query("INSERT OR REPLACE INTO sync_changes(root,scope,id) VALUES(?,?,?)")
            .bind(self.key)
            .bind(&self.g.id)
            .bind(&c.id)
            .execute(&mut *db)
            .await?;
        sqlx::query("DELETE FROM sync_proposals WHERE root=? AND scope=? AND publication=?")
            .bind(self.key)
            .bind(&self.g.id)
            .bind(&c.id)
            .execute(&mut *db)
            .await?;
        sqlx::query("DELETE FROM sync_replicas WHERE root=? AND scope=? AND id=?")
            .bind(self.key)
            .bind(&self.g.id)
            .bind(&c.id)
            .execute(&mut *db)
            .await?;
        if c.withdrawn || c.mode == "proxy" {
            sqlx::query("DELETE FROM source_versions WHERE root=? AND scope=? AND id=?")
                .bind(self.key)
                .bind(&self.g.id)
                .bind(&c.id)
                .execute(&mut *db)
                .await?;
        }
        Ok(())
    }
    async fn save(
        &self,
        mut c: Card,
        base: i64,
        content: Option<Transfer>,
        accept: Option<String>,
    ) -> Result<Value> {
        c.verify()?;
        if c.node != self.node
            || !self.rights.publish
            || c.withdrawn
            || c.adapter != 1
            || (c.mode == "collab" && !self.rights.collaborate)
            || (c.mode == "proxy" && !c.available)
        {
            return Err(Failure::denied());
        }
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.recheck(&mut tx).await?;
        let old = self.current(&mut tx, &c.id).await?;
        if let Some(v) = &old {
            if v.node != self.node || v.kind != c.kind || v.local_id != c.local_id {
                return Err(Failure::denied());
            }
            if v.revision != base {
                return Err(Failure::stale());
            }
        } else {
            if base != 0 {
                return Err(Failure::stale());
            }
            let n: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM source_publications WHERE root=? AND scope=?",
            )
            .bind(self.key)
            .bind(&self.g.id)
            .fetch_one(&mut *tx)
            .await?;
            if n >= MAX_PUBLICATIONS {
                return Err("共享组已达到来源数量上限".into());
            }
        }
        c.updated_at = now_ms();
        c.revision = base.checked_add(1).ok_or_else(Failure::stale)?;
        if let Some(data) = content {
            if c.mode == "proxy" {
                return Err(Failure::denied());
            }
            let previous = if matches!(data, Transfer::Delta { .. }) {
                self.snapshot(&mut tx, &c.id, base).await?
            } else {
                None
            };
            let v = data.resolve(previous.as_deref())?;
            adapters::validate(&c.kind, &v)?;
            let raw = pack(&v)?;
            c.digest = digest(&raw);
            if let Some(proposal) = accept {
                let original:Option<String>=sqlx::query_scalar("SELECT content FROM sync_proposals WHERE root=? AND scope=? AND id=? AND publication=? AND base=?")
                  .bind(self.key).bind(&self.g.id).bind(proposal).bind(&c.id).bind(base).fetch_optional(&mut *tx).await?;
                if c.mode != "collab" || original.as_ref().is_none_or(|s| *s != raw) {
                    return Err(Failure::stale());
                }
            }
            if old.as_ref().is_some_and(|old| {
                !old.withdrawn
                    && old.digest == c.digest
                    && old.mode == c.mode
                    && old.name == c.name
                    && old.version == c.version
                    && old.available == c.available
                    && old.count == c.count
                    && old.health == c.health
            }) {
                return Ok(serde_json::to_value(old)?);
            }
            sqlx::query(
                "DELETE FROM source_versions WHERE root=? AND scope=? AND id=? AND revision<=?",
            )
            .bind(self.key)
            .bind(&self.g.id)
            .bind(&c.id)
            .bind(c.revision - MAX_VERSIONS)
            .execute(&mut *tx)
            .await?;
            self.check_space(&mut tx, raw.len()).await?;
            sqlx::query("INSERT INTO source_versions(root,scope,id,revision,digest,content,created) VALUES(?,?,?,?,?,?,?)")
                .bind(self.key).bind(&self.g.id).bind(&c.id).bind(c.revision).bind(&c.digest).bind(raw).bind(c.updated_at).execute(&mut *tx).await?;
        } else if c.mode == "proxy" && accept.is_none() {
            c.digest.clear();
        } else {
            return Err("缺少来源定义".into());
        }
        self.announce(&mut tx, &c).await?;
        tx.commit().await?;
        self.svc.publish("sync");
        self.svc.group_sync().changed(&self.g.id);
        Ok(serde_json::to_value(c)?)
    }
    async fn check_space(&self, db: &mut SqliteConnection, bytes: usize) -> Result<()> {
        let total:i64=sqlx::query_scalar("SELECT COALESCE((SELECT SUM(length(CAST(content AS BLOB))) FROM source_versions WHERE root=? AND scope=?),0)+
           COALESCE((SELECT SUM(length(CAST(content AS BLOB))) FROM sync_proposals WHERE root=? AND scope=?),0)")
           .bind(self.key).bind(&self.g.id).bind(self.key).bind(&self.g.id).fetch_one(db).await?;
        if total + bytes as i64 > QUOTA {
            return Err("共享组配置历史已满，请撤回不再需要的来源".into());
        }
        Ok(())
    }
    async fn withdraw(&self, id: &str, base: i64) -> Result<Value> {
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.recheck(&mut tx).await?;
        let mut c = self
            .current(&mut tx, id)
            .await?
            .ok_or_else(Failure::stale)?;
        if self.node != HOST && c.node != self.node {
            return Err(Failure::denied());
        }
        if c.revision != base || c.withdrawn {
            return Err(Failure::stale());
        }
        c.withdrawn = true;
        c.revision += 1;
        c.updated_at = now_ms();
        c.digest.clear();
        c.available = false;
        c.health = None;
        self.announce(&mut tx, &c).await?;
        tx.commit().await?;
        self.svc.publish("sync");
        self.svc.group_sync().changed(&self.g.id);
        Ok(serde_json::to_value(c)?)
    }
    async fn fetch(
        &self,
        id: &str,
        revision: i64,
        previous: i64,
        proposal: Option<String>,
    ) -> Result<Value> {
        let mut tx = self.svc.pool().begin().await?;
        self.recheck(&mut tx).await?;
        let current = self
            .current(&mut tx, id)
            .await?
            .ok_or_else(Failure::stale)?;
        let owner = current.node == self.node;
        if current.withdrawn
            || !self.active(&current.node)
            || current.mode == "proxy"
            || (!owner && (!self.rights.download || revision != current.revision))
        {
            return Err(Failure::denied());
        }
        let raw = if let Some(p) = proposal {
            if !owner || current.mode != "collab" || current.revision != revision {
                return Err(Failure::denied());
            }
            let (text,author):(String,String)=sqlx::query_as("SELECT content,author FROM sync_proposals WHERE root=? AND scope=? AND id=? AND publication=? AND base=?")
                .bind(self.key).bind(&self.g.id).bind(p).bind(id).bind(revision).fetch_optional(&mut *tx).await?.ok_or_else(Failure::stale)?;
            if !self.active(&author) {
                return Err(Failure::denied());
            }
            text
        } else {
            self.snapshot(&mut tx, id, revision)
                .await?
                .ok_or_else(Failure::stale)?
        };
        let old = if previous < revision {
            self.snapshot(&mut tx, id, previous).await?
        } else {
            None
        };
        tx.commit().await?;
        Ok(serde_json::to_value(Transfer::build(
            old.as_deref(),
            serde_json::from_str(&raw)?,
        )?)?)
    }
    async fn propose(&self, id: &str, base: i64, note: String, v: Value) -> Result<Value> {
        if !self.rights.collaborate
            || !self.rights.download
            || (!note.is_empty() && !text_ok(&note, 300))
        {
            return Err(Failure::denied());
        }
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.recheck(&mut tx).await?;
        let card = self
            .current(&mut tx, id)
            .await?
            .ok_or_else(Failure::stale)?;
        if card.node == self.node
            || card.mode != "collab"
            || card.withdrawn
            || !self.active(&card.node)
        {
            return Err(Failure::denied());
        }
        if base != card.revision {
            return Err(Failure::stale());
        }
        adapters::validate(&card.kind, &v)?;
        let content = pack(&v)?;
        if digest(&content) == card.digest {
            return Err("没有可以提交的变化".into());
        }
        let p = Proposal {
            id: uuid(),
            publication: card.id,
            name: card.name,
            base,
            note,
            author: self.g.name_for(self.node),
            created_at: now_ms(),
        };
        sqlx::query(
            "DELETE FROM sync_proposals WHERE root=? AND scope=? AND publication=? AND author=?",
        )
        .bind(self.key)
        .bind(&self.g.id)
        .bind(id)
        .bind(self.node)
        .execute(&mut *tx)
        .await?;
        self.check_space(&mut tx, content.len()).await?;
        let n=sqlx::query("INSERT INTO sync_proposals(root,scope,id,publication,author,base,note,created,content,summary) SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM sync_proposals WHERE root=? AND scope=?)<256")
            .bind(self.key).bind(&self.g.id).bind(&p.id).bind(id).bind(self.node).bind(base).bind(&p.note).bind(p.created_at).bind(content)
            .bind(serde_json::to_string(&p)?).bind(self.key).bind(&self.g.id).execute(&mut *tx).await?;
        if n.rows_affected() != 1 {
            return Err("待审修改过多，请先处理其他修改".into());
        }
        tx.commit().await?;
        self.svc.publish("sync");
        self.svc.group_sync().changed(&self.g.id);
        Ok(json!({"ok":true}))
    }
    async fn reject(&self, id: &str) -> Result<Value> {
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.recheck(&mut tx).await?;
        let (publication,author):(String,String)=sqlx::query_as("DELETE FROM sync_proposals WHERE root=? AND scope=? AND id=? AND publication IN (SELECT id FROM source_publications WHERE root=? AND scope=? AND node=?) RETURNING publication,author")
            .bind(self.key).bind(&self.g.id).bind(id).bind(self.key).bind(&self.g.id).bind(self.node).fetch_optional(&mut *tx).await?.ok_or_else(Failure::stale)?;
        if author == HOST {
            sqlx::query("UPDATE source_subscriptions SET state='edited',error='修改建议未被采纳，本机修改已保留' WHERE root=? AND scope=? AND id=? AND state='pending'")
                .bind(self.key).bind(&self.g.id).bind(publication).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        self.svc.publish("sync");
        self.svc.group_sync().changed(&self.g.id);
        Ok(json!({"ok":true}))
    }
    async fn changes(&self, after: i64) -> Result<Value> {
        let mut tx = self.svc.pool().begin().await?;
        self.recheck(&mut tx).await?;
        let rows:Vec<(i64,String)>=sqlx::query_as("SELECT e.seq,p.card FROM sync_changes e JOIN source_publications p USING(root,scope,id)
          WHERE e.root=? AND e.scope=? AND e.seq>? ORDER BY e.seq LIMIT ?")
           .bind(self.key).bind(&self.g.id).bind(after).bind((PAGE+1)as i64).fetch_all(&mut *tx).await?;
        let more = rows.len() > PAGE;
        let mut changes = Vec::new();
        let mut cursor = after;
        for (seq, raw) in rows.into_iter().take(PAGE) {
            let mut card: Card = serde_json::from_str(&raw)?;
            if !self.active(&card.node) {
                card.withdrawn = true;
                card.available = false;
            }
            changes.push(card);
            cursor = seq;
        }
        let mut roster = BTreeMap::from([(HOST.into(), self.g.host.clone())]);
        roster.extend(self.g.peers.iter().map(|p| (p.id.clone(), p.name.clone())));
        let rows:Vec<(String,String)>=sqlx::query_as("SELECT q.summary,q.author FROM sync_proposals q JOIN source_publications p ON p.root=q.root AND p.scope=q.scope AND p.id=q.publication
            WHERE q.root=? AND q.scope=? AND p.node=? ORDER BY q.created DESC").bind(self.key).bind(&self.g.id).bind(self.node).fetch_all(&mut *tx).await?;
        let mut proposals = vec![];
        for (raw, author) in rows {
            if self.active(&author) {
                proposals.push(serde_json::from_str(&raw)?);
            }
        }
        let pending = sqlx::query_scalar(
            "SELECT publication FROM sync_proposals WHERE root=? AND scope=? AND author=?",
        )
        .bind(self.key)
        .bind(&self.g.id)
        .bind(self.node)
        .fetch_all(&mut *tx)
        .await?;
        let versions = versions(&mut tx, self.key, &self.g.id, self.node).await?;
        tx.commit().await?;
        Ok(serde_json::to_value(Feed {
            changes,
            cursor,
            more,
            policy: self.rights,
            roster,
            proposals,
            pending,
            versions,
        })?)
    }
    async fn replicas(&self, items: Vec<Replica>) -> Result<Value> {
        if items.len() > MAX_PUBLICATIONS as usize {
            return Err(Failure::denied());
        }
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.recheck(&mut tx).await?;
        sqlx::query("DELETE FROM sync_replicas WHERE root=? AND scope=? AND peer=?")
            .bind(self.key)
            .bind(&self.g.id)
            .bind(self.node)
            .execute(&mut *tx)
            .await?;
        let now = now_ms();
        if self.rights.download {
            for item in items {
                if !valid_id(&item.id)
                    || !safe_id(&item.local_id)
                    || item.health.as_ref().is_some_and(|s| !text_ok(s, 160))
                {
                    return Err(Failure::denied());
                }
                sqlx::query("INSERT INTO sync_replicas(root,scope,id,peer,local_id,revision,seen,health)
                    SELECT root,scope,id,?,?,?,?,? FROM source_publications WHERE root=? AND scope=? AND id=? AND revision=? AND withdrawn=0 AND node<>? AND json_extract(card,'$.mode')<>'proxy'")
                    .bind(self.node).bind(item.local_id).bind(item.revision).bind(now).bind(item.health).bind(self.key).bind(&self.g.id).bind(item.id).bind(item.revision).bind(self.node).execute(&mut *tx).await?;
            }
        }
        tx.commit().await?;
        Ok(json!({"ok":true}))
    }
}

pub(super) async fn versions(
    db: &mut SqliteConnection,
    key: &str,
    g: &str,
    node: &str,
) -> Result<BTreeMap<String, Vec<i64>>> {
    let mut map: BTreeMap<String, Vec<i64>> = BTreeMap::new();
    for row in sqlx::query("SELECT v.id,v.revision FROM source_versions v JOIN source_publications p USING(root,scope,id) WHERE v.root=? AND v.scope=? AND p.node=? AND p.withdrawn=0 AND v.revision<p.revision ORDER BY v.revision DESC")
        .bind(key).bind(g).bind(node).fetch_all(db).await?{
        map.entry(row.get(0)).or_default().push(row.get(1));
    }
    Ok(map)
}

async fn operate(
    svc: &AppService,
    store: &ShareDeviceStore,
    g: &Group,
    node: &str,
    req: Request,
) -> Result<Value> {
    let key = root(svc).await?;
    let rights = policy(svc, key, &g.id, node).await?;
    let host = Actor {
        svc,
        store,
        g,
        key,
        node,
        rights,
    };
    match req {
        Request::Changes { after } => host.changes(after).await,
        Request::Put {
            card,
            base,
            content,
            accept,
        } => host.save(*card, base, content, accept).await,
        Request::Fetch {
            id,
            revision,
            previous,
            proposal,
        } => host.fetch(&id, revision, previous, proposal).await,
        Request::Withdraw { id, base } => host.withdraw(&id, base).await,
        Request::Propose {
            id,
            base,
            note,
            content,
        } => host.propose(&id, base, note, content).await,
        Request::Reject { proposal } => host.reject(&proposal).await,
        Request::Replicas { items } => host.replicas(items).await,
    }
}
