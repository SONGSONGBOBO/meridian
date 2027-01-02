use super::*;
use sqlx::Row;
use std::collections::{BTreeMap, HashSet};
#[derive(Default)]
pub(super) struct Cursor {
    pub seq: i64,
    pub auto: bool,
    pub policy: Policy,
    pub last: Option<i64>,
    pub error: Option<String>,
    pub roster: BTreeMap<String, String>,
    pub versions: BTreeMap<String, Vec<i64>>,
}
pub(super) async fn cursor(s: &Session<'_>) -> Result<Cursor> {
    let mut c = Cursor::default();
    if let Some(row)=sqlx::query("SELECT seq,automatic,policy,last_sync,error,roster,versions FROM sync_cursors WHERE root=? AND scope=?")
        .bind(s.key).bind(&s.g.id).fetch_optional(s.svc.pool()).await?{
        c.seq=row.get(0);
        c.auto=row.get(1);
        c.policy=serde_json::from_str(row.get(2))?;
        c.last=row.get(3);
        c.error=row.get(4);
        c.roster=serde_json::from_str(row.get(5))?;
        c.versions=serde_json::from_str(row.get(6))?;
    }
    if s.g.owned() {
        c.policy = Policy::host();
        c.versions =
            hub::versions(&mut *s.svc.pool().acquire().await?, s.key, &s.g.id, HOST).await?;
    }
    Ok(c)
}

pub(super) async fn catalogue(svc: &AppService, key: &str) -> Result<Vec<Registered>> {
    let items = adapters::list(svc).await?;
    let mut ids = HashMap::new();
    for (kind, local, uuid, imported) in sqlx::query_as::<_, (String, String, String, bool)>(
        "SELECT kind,local_id,uuid,imported FROM source_registry WHERE root=?",
    )
    .bind(key)
    .fetch_all(svc.pool())
    .await?
    {
        ids.insert((kind, local), (uuid, imported));
    }
    let mut output = Vec::with_capacity(items.len());
    let mut missing = Vec::new();
    for item in items {
        if let Some((id, imported)) = ids.remove(&(item.kind.clone(), item.id.clone())) {
            output.push(Registered {
                item,
                uuid: id,
                imported,
            });
        } else {
            missing.push(item)
        }
    }
    if !missing.is_empty() {
        let mut tx = svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        for item in missing {
            sqlx::query(
                "INSERT OR IGNORE INTO source_registry(root,kind,local_id,uuid) VALUES(?,?,?,?)",
            )
            .bind(key)
            .bind(&item.kind)
            .bind(&item.id)
            .bind(uuid())
            .execute(&mut *tx)
            .await?;
            let (uuid, imported) = sqlx::query_as(
                "SELECT uuid,imported FROM source_registry WHERE root=? AND kind=? AND local_id=?",
            )
            .bind(key)
            .bind(&item.kind)
            .bind(&item.id)
            .fetch_one(&mut *tx)
            .await?;
            output.push(Registered {
                item,
                uuid,
                imported,
            });
        }
        tx.commit().await?;
    }
    output.sort_by(|a, b| {
        (&a.item.kind, &a.item.name, &a.item.id).cmp(&(&b.item.kind, &b.item.name, &b.item.id))
    });
    Ok(output)
}

impl Session<'_> {
    pub(super) async fn consented(&self, c: &Card) -> Result<bool> {
        Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM sync_consents WHERE root=? AND scope=? AND id=? AND kind=? AND local_id=? AND mode=?)")
            .bind(self.key).bind(&self.g.id).bind(&c.id).bind(&c.kind).bind(&c.local_id).bind(&c.mode).fetch_one(self.svc.pool()).await?)
    }
    pub(super) async fn mark(&self, error: Option<&str>) -> Result<()> {
        sqlx::query("INSERT INTO sync_cursors(root,scope,last_sync,error) VALUES(?,?,?,?) ON CONFLICT(root,scope) DO UPDATE SET last_sync=COALESCE(excluded.last_sync,last_sync),error=excluded.error")
            .bind(self.key).bind(&self.g.id).bind(error.is_none().then(now_ms)).bind(error).execute(self.svc.pool()).await?;
        Ok(())
    }
    pub(super) async fn cache_card(&self, db: &mut sqlx::SqliteConnection, c: &Card) -> Result<()> {
        c.verify()?;
        if self.g.owned() {
            return Ok(());
        }
        sqlx::query("INSERT INTO source_publications(root,scope,id,node,revision,withdrawn,card) VALUES(?,?,?,?,?,?,?) ON CONFLICT(root,scope,id) DO UPDATE SET revision=excluded.revision,withdrawn=excluded.withdrawn,card=excluded.card WHERE excluded.revision>=source_publications.revision AND source_publications.node=excluded.node")
            .bind(self.key).bind(&self.g.id).bind(&c.id).bind(&c.node).bind(c.revision).bind(c.withdrawn).bind(serde_json::to_string(c)?).execute(&mut *db).await?;
        Ok(())
    }
    pub(super) async fn refresh(&self) -> Result<HashSet<String>> {
        if self.g.owned() {
            return Ok(HashSet::new());
        }
        let mut seq: i64 =
            sqlx::query_scalar("SELECT seq FROM sync_cursors WHERE root=? AND scope=?")
                .bind(self.key)
                .bind(&self.g.id)
                .fetch_optional(self.svc.pool())
                .await?
                .unwrap_or_default();
        let mut changes = HashSet::new();
        for _ in 0..40 {
            let feed: hub::Feed =
                serde_json::from_value(self.ask(Request::Changes { after: seq }).await?)?;
            if feed.changes.len() > 128
                || feed.pending.len() > 256
                || feed.pending.iter().any(|id| !valid_id(id))
                || feed.proposals.len() > 256
                || feed.cursor < seq
                || ((feed.more || !feed.changes.is_empty()) && feed.cursor <= seq)
                || feed.roster.len() > 512
                || feed.versions.len() > MAX_PUBLICATIONS as usize
                || !feed.roster.contains_key(&self.g.node)
                || !feed.roster.contains_key(HOST)
            {
                return Err("共享组目录响应异常".into());
            }
            let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
            for card in &feed.changes {
                if card.revision <= 0 || (!card.withdrawn && !feed.roster.contains_key(&card.node))
                {
                    return Err(Failure::stale());
                }
                self.cache_card(&mut tx, card).await?;
                if card.withdrawn || card.mode == "proxy" {
                    sqlx::query("DELETE FROM source_bindings WHERE root=? AND scope=? AND id=?")
                        .bind(self.key)
                        .bind(&self.g.id)
                        .bind(&card.id)
                        .execute(&mut *tx)
                        .await?;
                    sqlx::query("UPDATE source_subscriptions SET automatic=0,shadow=NULL,state='withdrawn',error=NULL WHERE root=? AND scope=? AND id=?")
                        .bind(self.key).bind(&self.g.id).bind(&card.id).execute(&mut *tx).await?;
                }
            }
            if !feed.more {
                sqlx::query("UPDATE source_subscriptions SET state='edited',error='修改建议已结束，本机修改已保留'
                  WHERE root=? AND scope=? AND state='pending'
                    AND id NOT IN (SELECT value FROM json_each(?))
                    AND base=(SELECT revision FROM source_publications p WHERE p.root=source_subscriptions.root AND p.scope=source_subscriptions.scope AND p.id=source_subscriptions.id)")
                    .bind(self.key).bind(&self.g.id).bind(serde_json::to_string(&feed.pending)?).execute(&mut *tx).await?;
            }
            if !feed.policy.download {
                sqlx::query("UPDATE source_subscriptions SET automatic=0,shadow=NULL WHERE root=? AND scope=? AND (automatic=1 OR shadow IS NOT NULL)")
                    .bind(self.key).bind(&self.g.id).execute(&mut *tx).await?;
            }
            sqlx::query("DELETE FROM sync_proposals WHERE root=? AND scope=?")
                .bind(self.key)
                .bind(&self.g.id)
                .execute(&mut *tx)
                .await?;
            for p in &feed.proposals {
                if !valid_id(&p.id)
                    || !valid_id(&p.publication)
                    || p.note.len() > 1200
                    || p.name.len() > 640
                    || p.author.len() > 256
                {
                    return Err(Failure::stale());
                }
                sqlx::query("INSERT INTO sync_proposals(root,scope,id,publication,author,base,note,created,summary) VALUES(?,?,?,?,?,?,?,?,?)")
                    .bind(self.key).bind(&self.g.id).bind(&p.id).bind(&p.publication).bind(&p.id).bind(p.base).bind(&p.note).bind(p.created_at).bind(serde_json::to_string(p)?).execute(&mut *tx).await?;
            }
            sqlx::query("INSERT INTO sync_cursors(root,scope,seq,policy,roster,versions) VALUES(?,?,?,?,?,?) ON CONFLICT(root,scope) DO UPDATE SET seq=excluded.seq,policy=excluded.policy,roster=excluded.roster,versions=excluded.versions")
                .bind(self.key).bind(&self.g.id).bind(feed.cursor).bind(serde_json::to_string(&feed.policy)?)
                .bind(serde_json::to_string(&feed.roster)?).bind(serde_json::to_string(&feed.versions)?).execute(&mut *tx).await?;
            tx.commit().await?;
            changes.extend(feed.changes.into_iter().map(|c| c.id));
            seq = feed.cursor;
            if !feed.more {
                return Ok(changes);
            }
        }
        Err("变更较多，已保存当前位置，请继续同步".into())
    }
    pub(super) async fn subscription(&self, id: &str) -> Result<Option<Subscription>> {
        Ok(subscriptions(self.svc, self.key, &self.g.id)
            .await?
            .into_iter()
            .find(|s| s.id == id))
    }
    pub(super) async fn get(&self, id: &str, revision: i64) -> Result<Card> {
        let card: Option<String> = sqlx::query_scalar(
            "SELECT card FROM source_publications WHERE root=? AND scope=? AND id=?",
        )
        .bind(self.key)
        .bind(&self.g.id)
        .bind(id)
        .fetch_optional(self.svc.pool())
        .await?;
        let c: Card = serde_json::from_str(&card.ok_or_else(Failure::stale)?)?;
        if c.revision != revision || c.withdrawn {
            return Err(Failure::stale());
        }
        Ok(c)
    }
    pub(super) async fn remember(&self, c: &Card, raw: Option<&str>) -> Result<()> {
        let mut tx = self.svc.pool().begin().await?;
        self.cache_card(&mut tx, c).await?;
        if !c.withdrawn && c.node == self.g.node {
            sqlx::query("INSERT OR REPLACE INTO sync_consents(root,scope,id,kind,local_id,mode) VALUES(?,?,?,?,?,?)")
                .bind(self.key).bind(&self.g.id).bind(&c.id).bind(&c.kind).bind(&c.local_id).bind(&c.mode).execute(&mut *tx).await?;
        } else {
            sqlx::query("DELETE FROM sync_consents WHERE root=? AND scope=? AND id=?")
                .bind(self.key)
                .bind(&self.g.id)
                .bind(&c.id)
                .execute(&mut *tx)
                .await?;
        }
        if let Some(value) = raw.filter(|_| !self.g.owned()) {
            sqlx::query("INSERT OR REPLACE INTO source_bindings(root,scope,id,revision,shadow) VALUES(?,?,?,?,?)")
                .bind(self.key).bind(&self.g.id).bind(&c.id).bind(c.revision).bind(value).execute(&mut *tx).await?;
        } else {
            sqlx::query("DELETE FROM source_bindings WHERE root=? AND scope=? AND id=?")
                .bind(self.key)
                .bind(&self.g.id)
                .bind(&c.id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
    pub(super) async fn detach(&self, id: &str) -> Result<Value> {
        let n = sqlx::query("DELETE FROM source_subscriptions WHERE root=? AND scope=? AND id=?")
            .bind(self.key)
            .bind(&self.g.id)
            .bind(id)
            .execute(self.svc.pool())
            .await?;
        if n.rows_affected() != 1 {
            return Err(Failure::stale());
        }
        Ok(message("已停止订阅，来源仍保存在本机"))
    }
    pub(super) async fn bind(
        &self,
        c: &Card,
        item: &adapters::Item,
        auto: bool,
        raw: &str,
    ) -> Result<()> {
        if c.kind != item.kind {
            return Err(Failure::stale());
        }
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        let existing: Option<(String, String)> = sqlx::query_as(
            "SELECT kind,local_id FROM source_registry WHERE root=? AND uuid=? AND imported=1",
        )
        .bind(self.key)
        .bind(&c.id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((k, local)) = existing {
            if k != item.kind {
                return Err(Failure::stale());
            }
            if local != item.id {
                sqlx::query("DELETE FROM source_registry WHERE root=? AND uuid=? AND imported=1")
                    .bind(self.key)
                    .bind(&c.id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        sqlx::query("INSERT INTO source_registry(root,kind,local_id,uuid,imported) VALUES(?,?,?,?,1) ON CONFLICT(root,kind,local_id) DO UPDATE SET imported=1,uuid=excluded.uuid")
            .bind(self.key).bind(&item.kind).bind(&item.id).bind(&c.id).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO source_subscriptions(root,scope,id,local_id,kind,base,version,automatic,state,shadow)
          VALUES(?,?,?,?,?,?,?,?,'subscribed',?) ON CONFLICT(root,scope,id) DO UPDATE SET local_id=excluded.local_id,
          base=excluded.base,version=excluded.version,automatic=excluded.automatic,state='subscribed',shadow=excluded.shadow,error=NULL")
            .bind(self.key).bind(&self.g.id).bind(&c.id).bind(&item.id).bind(&item.kind).bind(c.revision).bind(&item.version)
            .bind(auto).bind(raw).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
    pub(super) async fn flag(&self, id: &str, state: &str, error: Option<&str>) -> Result<()> {
        sqlx::query(
            "UPDATE source_subscriptions SET state=?,error=? WHERE root=? AND scope=? AND id=?",
        )
        .bind(state)
        .bind(error)
        .bind(self.key)
        .bind(&self.g.id)
        .bind(id)
        .execute(self.svc.pool())
        .await?;
        Ok(())
    }
    pub(super) async fn reset_peer(&self, peer: &str) -> Result<()> {
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        if self.g.owned() {
            sqlx::query("DELETE FROM sync_policies WHERE root=? AND scope=? AND peer=?")
                .bind(self.key)
                .bind(&self.g.id)
                .bind(peer)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM sync_replicas WHERE root=? AND scope=? AND peer=?")
                .bind(self.key)
                .bind(&self.g.id)
                .bind(peer)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM sync_proposals WHERE root=? AND scope=? AND author=?")
                .bind(self.key)
                .bind(&self.g.id)
                .bind(peer)
                .execute(&mut *tx)
                .await?;
        } else {
            for table in [
                "sync_cursors",
                "source_publications",
                "sync_proposals",
                "source_bindings",
                "sync_consents",
            ] {
                sqlx::query(&format!("DELETE FROM {table} WHERE root=? AND scope=?"))
                    .bind(self.key)
                    .bind(&self.g.id)
                    .execute(&mut *tx)
                    .await?;
            }
            sqlx::query("UPDATE source_subscriptions SET automatic=0, shadow=NULL,state='withdrawn' WHERE root=? AND scope=?")
                .bind(self.key).bind(&self.g.id).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        if self.g.owned() {
            for c in cards(self.svc, self.key, &self.g.id)
                .await?
                .into_iter()
                .filter(|c| !c.withdrawn && c.node == peer)
            {
                self.ask(Request::Withdraw {
                    id: c.id,
                    base: c.revision,
                })
                .await?;
            }
        }
        Ok(())
    }
}
