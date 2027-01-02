use super::*;

pub(in crate::sync) async fn background(
    svc: &AppService,
    store: &ShareDeviceStore,
    notice: bool,
) -> Result<()> {
    let key = root(svc).await?;
    if transport::retire_inactive(svc, store).await.is_err() {
        tracing::warn!("暂时无法清理已失效的同步配对");
    }
    let groups = Group::all(store)?;
    // Unlinked groups cannot retain address-bearing publication history.
    // The business sources and independent local data are never deleted.
    let known:Vec<String>=sqlx::query_scalar("SELECT scope FROM source_publications WHERE root=? UNION SELECT scope FROM sync_cursors WHERE root=? UNION SELECT scope FROM sync_policies WHERE root=?")
        .bind(key).bind(key).bind(key).fetch_all(svc.pool()).await?;
    for old in known
        .iter()
        .filter(|key| !groups.iter().any(|g| g.id == **key))
    {
        if Group::find(store, old).is_ok() {
            continue;
        }
        let mut tx = svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        for table in [
            "source_publications",
            "source_versions",
            "sync_proposals",
            "sync_cursors",
            "sync_changes",
            "source_bindings",
            "sync_replicas",
            "sync_policies",
            "sync_consents",
        ] {
            sqlx::query(&format!("DELETE FROM {table} WHERE root=? AND scope=?"))
                .bind(key)
                .bind(old)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query("UPDATE source_subscriptions SET automatic=0,state='withdrawn',shadow=NULL WHERE root=? AND scope=?")
            .bind(key).bind(old).execute(&mut *tx).await?;
        tx.commit().await?;
    }
    for g in groups {
        let s = Session {
            svc,
            key,
            store,
            g: &g,
        };
        if g.owned() {
            let peers:Vec<String>=sqlx::query_scalar("SELECT DISTINCT node FROM source_publications WHERE root=? AND scope=? AND node<>'host' AND withdrawn=0")
                .bind(key).bind(&g.id).fetch_all(svc.pool()).await?;
            for peer in peers {
                if !g.peer(&peer) || !transport::paired(svc, store, &peer).await? {
                    s.reset_peer(&peer).await?;
                }
            }
        }
        let auto: bool =
            sqlx::query_scalar("SELECT automatic FROM sync_cursors WHERE root=? AND scope=?")
                .bind(key)
                .bind(&g.id)
                .fetch_optional(svc.pool())
                .await?
                .unwrap_or(false);
        if auto && s.paired().await.unwrap_or(false) {
            let _ = s.synchronize(false).await;
        } else if notice && !g.owned() && s.paired().await.unwrap_or(false) {
            // Refresh grants and display metadata, never import a source
            // while automatic downloads are turned off.
            if s.refresh().await.is_ok() {
                svc.publish("sync");
            }
        }
    }
    Ok(())
}

impl Session<'_> {
    pub(super) async fn advertise(&self) -> Result<()> {
        let subs = subscriptions(self.svc, self.key, &self.g.id).await?;
        let mut items = vec![];
        if !subs.is_empty() {
            let local = adapters::list(self.svc).await?;
            for sub in subs {
                if sub.state != "subscribed" {
                    continue;
                }
                if let Some(t) = local.iter().find(|i| {
                    i.proxy
                        && i.kind == sub.kind
                        && i.id == sub.local_id
                        && i.version == sub.version
                }) {
                    items.push(hub::Replica {
                        id: sub.id,
                        revision: sub.base,
                        local_id: t.id.clone(),
                        health: t.health.clone(),
                    });
                }
            }
        }
        self.ask(Request::Replicas { items }).await?;
        Ok(())
    }
    pub(super) async fn synchronize(&self, manual: bool) -> Result<Value> {
        if !self.paired().await? {
            return Err("请先完成服务器的同步配对".into());
        }
        let result = self.cycle(manual).await;
        match result {
            Ok((total, changed, skipped)) => {
                let detail =
                    format!("已检查 {total} 个来源，更新 {changed} 个，需处理 {skipped} 个");
                self.mark((skipped != 0).then_some("部分来源需要核对，已保留本机内容"))
                    .await?;
                if !manual && (changed > 0 || skipped > 0) {
                    history(
                        self.svc,
                        self.key,
                        &self.g.name,
                        "自动同步",
                        "",
                        skipped == 0,
                        &detail,
                    )
                    .await?;
                }
                if manual || changed > 0 || skipped > 0 {
                    self.svc.publish("sync");
                }
                Ok(
                    json!({"message":detail,"data":{"total":total,"updated":changed,"attention":skipped}}),
                )
            }
            Err(e) => {
                let err = "未能同步，请检查网络、配对和权限，恢复连接后可继续";
                self.mark(Some(err)).await?;
                self.svc.publish("sync");
                Err(e)
            }
        }
    }
    async fn cycle(&self, manual: bool) -> Result<(usize, usize, usize)> {
        // A new directory revision and the import of that revision are one
        // source update, including when the feed crosses a page boundary.
        let mut changed = self.refresh().await?;
        let mut skipped = 0;
        let local = cache::catalogue(self.svc, self.key).await?;
        let subs = subscriptions(self.svc, self.key, &self.g.id).await?;
        let current = cards(self.svc, self.key, &self.g.id).await?;
        let rights = cache::cursor(self).await?.policy;
        for c in &current {
            if c.withdrawn {
                continue;
            }
            if c.node == self.g.node {
                if !rights.publish {
                    continue;
                }
                if !self.g.owned() && !self.consented(c).await? {
                    skipped += 1;
                    continue;
                }
                let target = local.iter().find(|t| !t.imported && t.uuid == c.id);
                match target.map(|r| &r.item) {
                    None if adapters::supported(&c.kind) => {
                        if self.withdraw(c).await.is_ok() {
                            changed.insert(c.id.clone());
                        } else {
                            skipped += 1
                        }
                    }
                    Some(i)
                        if c.mode == "proxy" && !i.available("proxy")
                            || c.mode != "proxy" && i.blocked.is_some() =>
                    {
                        if self.withdraw(c).await.is_ok() {
                            changed.insert(c.id.clone());
                        } else {
                            skipped += 1
                        }
                    }
                    Some(i)
                        if i.version != c.version
                            || i.available(&c.mode) != c.available
                            || i.name != c.name
                            || i.health != c.health
                            || i.count != c.count =>
                    {
                        if self
                            .publish(i, &c.id, &c.mode, c.revision, None)
                            .await
                            .is_ok()
                        {
                            changed.insert(c.id.clone());
                        } else {
                            skipped += 1
                        }
                    }
                    _ => {}
                }
                continue;
            }
            let Some(sub) = subs.iter().find(|s| s.id == c.id) else {
                continue;
            };
            if (!manual && !sub.auto)
                || c.mode == "proxy"
                || !rights.download
                || c.revision <= sub.base
                || sub.state == "withdrawn"
            {
                continue;
            }
            if !adapters::supported(&c.kind) || c.adapter != 1 {
                skipped += 1;
                continue;
            }
            match self.pull(c, Some(sub), sub.auto, false).await {
                Ok(()) => {
                    changed.insert(c.id.clone());
                    history(
                        self.svc,
                        self.key,
                        &self.g.name,
                        "获取更新",
                        &c.name,
                        true,
                        "已保留本机授权设置",
                    )
                    .await?;
                }
                Err(e) => {
                    skipped += 1;
                    if e.0 != axum::http::StatusCode::CONFLICT {
                        self.flag(&sub.id, "blocked", Some("配置验证或导入失败，已保留原来源"))
                            .await?;
                    }
                }
            }
        }
        if !subs.is_empty() {
            self.advertise().await?;
        }
        if !changed.is_empty() && !self.g.owned() {
            self.refresh().await?;
        }
        Ok((current.len(), changed.len(), skipped))
    }
}
