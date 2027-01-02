use super::*;
use sqlx::Row;

pub(in crate::sync) async fn panel(svc: &AppService, store: &ShareDeviceStore) -> Result<Value> {
    let key = root(svc).await?;
    let mut items = cache::catalogue(svc, key).await?;
    let mut rows = vec![];
    let mut warnings = vec![];
    for group in Group::all(store)? {
        let s = Session {
            svc,
            store,
            g: &group,
            key,
        };
        match s.group_view(&items).await {
            Ok(view) => rows.push(view),
            Err(_) => warnings.push(format!(
                "无法载入「{}」的同步记录，请检查服务器连接",
                group.name
            )),
        }
    }
    for r in &mut items {
        r.item.proxy = r.item.available("proxy");
    }
    let history=sqlx::query("SELECT at,group_name,action,name,ok,detail FROM sync_history WHERE root=? ORDER BY seq DESC LIMIT 120")
        .bind(key).fetch_all(svc.pool()).await?.into_iter().map(|r|json!({
            "at":r.get::<i64,_>(0),"group":r.get::<String,_>(1),"action":r.get::<String,_>(2),
            "name":r.get::<String,_>(3),"ok":r.get::<bool,_>(4),"detail":r.get::<String,_>(5)
        })).collect::<Vec<_>>();
    Ok(
        json!({"workspaceId":svc.workspace_id(),"online":svc.group_sync().online(),
        "groups":rows,"sources":items,"history":history,"warnings":warnings}),
    )
}

impl Session<'_> {
    async fn group_view(&self, items: &[Registered]) -> Result<Value> {
        let g = self.g;
        let cursor = cache::cursor(self).await?;
        let mut peers = vec![];
        for peer in &g.peers {
            let paired = transport::paired(self.svc, self.store, &peer.id)
                .await
                .unwrap_or(false);
            let rights = hub::policy(self.svc, self.key, &g.id, &peer.id).await?;
            peers.push(json!({"id":peer.id,"name":peer.name,"paired":paired,"policy":rights}));
        }
        let local = items
            .iter()
            .map(|s| (s.uuid.as_str(), s))
            .collect::<HashMap<_, _>>();
        let subs = subscriptions(self.svc, self.key, &g.id)
            .await?
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect::<HashMap<_, _>>();
        let mut entries = vec![];
        let mut owned = std::collections::HashSet::new();
        for c in cards(self.svc, self.key, &g.id).await? {
            let mine = c.node == g.node;
            let sub = subs.get(&c.id);
            let item = local.get(c.id.as_str()).map(|s| &s.item);
            let retired = c.withdrawn
                || (g.owned() && c.node != HOST && !g.peer(&c.node))
                || (!g.owned() && !cursor.roster.contains_key(&c.node));
            if retired && !mine && sub.is_none() {
                continue;
            }
            if mine && !retired {
                owned.insert(c.id.clone());
            }
            let compatible = c.adapter == 1 && adapters::supported(&c.kind);
            let state = if retired {
                "withdrawn"
            } else if mine {
                match item {
                    None => "blocked",
                    Some(t)
                        if (c.mode == "proxy" && !t.available("proxy"))
                            || (c.mode != "proxy" && t.blocked.is_some()) =>
                    {
                        "blocked"
                    }
                    Some(t)
                        if t.version != c.version
                            || t.available(&c.mode) != c.available
                            || t.name != c.name =>
                    {
                        "edited"
                    }
                    _ => "published",
                }
            } else if !compatible {
                "blocked"
            } else if let Some(sub) = sub {
                if c.mode == "proxy" || sub.state == "withdrawn" {
                    "withdrawn"
                } else if item.is_none() || sub.state == "conflict" {
                    "conflict"
                } else if sub.state == "edited" {
                    "edited"
                } else if sub.state == "pending" && sub.base == c.revision {
                    "pending"
                } else if c.revision > sub.base && item.is_some_and(|i| i.version != sub.version) {
                    "conflict"
                } else if c.revision > sub.base {
                    "update"
                } else if item.is_some_and(|i| i.version != sub.version) {
                    "edited"
                } else {
                    "subscribed"
                }
            } else {
                "new"
            };
            let owner = cursor
                .roster
                .get(&c.node)
                .cloned()
                .unwrap_or_else(|| g.name_for(&c.node));
            let mut error = sub.and_then(|s| s.error.as_deref());
            if !compatible {
                error = Some("请先升级本机或启用相应模块");
            }
            if mine && state == "blocked" {
                error = Some("本机来源已删除或不再允许共享，请核对后撤回");
            }
            entries.push(json!({"id":c.id,"kind":c.kind,"name":c.name,"owner":owner,"node":c.node,
              "localId":item.map(|i|i.id.as_str()),"mode":c.mode,"revision":c.revision,"updatedAt":c.updated_at,
              "count":c.count,"health":c.health,"mine":mine,"available":c.available && !retired,"supported":compatible,
              "status":state,"auto":sub.is_some_and(|s|s.auto),"error":error,"base":sub.map_or(0,|s|s.base),
              "versions":cursor.versions.get(&c.id).map(Vec::as_slice).unwrap_or_default()}));
        }
        let mut proposals = proposals(self.svc, self.key, &g.id).await?;
        proposals.retain(|p| owned.contains(&p.publication));
        let host = cursor.roster.get(HOST).unwrap_or(&g.host);
        Ok(
            json!({"id":g.id,"name":g.name,"host":host,"owner":g.owned(),"node":g.node,
           "paired":self.paired().await?,"policy":cursor.policy,"peers":peers,"auto":cursor.auto,
           "lastSync":cursor.last,"error":cursor.error,"entries":entries,"proposals":proposals}),
        )
    }
}
