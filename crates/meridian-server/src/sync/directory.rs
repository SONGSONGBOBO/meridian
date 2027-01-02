//! Member discovery only. Launching the advertised host and reading its
//! mediated catalog still require the normal device or delegated grant.
use super::{adapters, model::*, no_store, root, transport, Failure, Result};
use crate::http::AppState;
use axum::{extract::State, http::HeaderMap, Extension, Json};
use meridian_core::{
    models::{now_ms, ClientIdentity},
    platform::share::ShareDeviceStore,
    AppService,
};
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

pub(super) async fn read(
    State(state): State<AppState>,
    Extension(who): Extension<ClientIdentity>,
) -> Result<(HeaderMap, Json<Value>)> {
    let device = who.device_id.as_deref().ok_or_else(Failure::denied)?;
    let store = state.auth.share_devices.ok_or_else(Failure::denied)?;
    let data = directory(&state.service, &store, device).await?;
    Ok((no_store(), Json(data)))
}

async fn directory(svc: &AppService, store: &ShareDeviceStore, member: &str) -> Result<Value> {
    let groups = store.group_panel(Some(member))?.groups;
    if groups.is_empty() {
        return Ok(json!({"groups":[]}));
    }
    let key = root(svc).await?;
    let all = adapters::list(svc).await?;
    let permitted: HashSet<_> = all
        .iter()
        .filter(|s| s.proxy)
        .map(|s| (s.kind.clone(), s.id.clone()))
        .collect();
    let mut results = vec![];
    for group in groups {
        let proxy = super::access::consents(svc, &group.id, HOST)
            .await?
            .into_iter()
            .filter(|(k, id, _, _)| {
                all.iter()
                    .any(|s| s.available("proxy") && s.kind == *k && s.id == *id)
            })
            .map(|(_, _, id, _)| id)
            .collect::<HashSet<_>>();
        let mut nodes = HashMap::from([(HOST.to_owned(), group.host.clone())]);
        for server in &group.servers {
            if transport::paired(svc, store, &server.id)
                .await
                .unwrap_or(false)
            {
                nodes.insert(server.id.clone(), server.name.clone());
            }
        }
        let mut backups = HashMap::<String, Vec<Value>>::new();
        for row in sqlx::query("SELECT id,peer,local_id,revision,health FROM sync_replicas WHERE root=? AND scope=? AND seen>? ORDER BY seen DESC")
            .bind(key).bind(&group.id).bind(now_ms()-180_000).fetch_all(svc.pool()).await?{
            let id:String=row.get(0);
            let peer:String=row.get(1);
            let local_id:String=row.get(2);
            if let Some(owner)=nodes.get(&peer){
                backups.entry(id).or_default().push(json!({"peer":peer_id(&peer),"owner":owner,"localId":local_id,"health":row.get::<Option<String>,_>(4)}));
            }
        }
        let mut entries = vec![];
        for c in cards(svc, key, &group.id).await? {
            if c.withdrawn {
                continue;
            }
            let mut alternatives = backups.remove(&c.id).unwrap_or_default();
            alternatives.retain(|b| {
                !b["peer"].is_null()
                    || permitted.contains(&(
                        c.kind.clone(),
                        b["localId"].as_str().unwrap_or_default().into(),
                    ))
            });
            let direct = nodes.get(&c.node).filter(|_| {
                is_list(&c.kind)
                    || (c.node == HOST && c.mode == "proxy" && proxy.contains(&c.id))
                    || (c.available
                        && (c.node != HOST
                            || permitted.contains(&(c.kind.clone(), c.local_id.clone()))))
            });
            let mut entry = json!({"id":c.id,"kind":c.kind,"name":c.name,"mode":c.mode,"revision":c.revision,
                 "count":c.count,"updatedAt":c.updated_at,"available":true});
            if let Some(owner) = direct {
                entry["peer"] = json!(peer_id(&c.node));
                entry["owner"] = json!(owner);
                entry["localId"] = json!(c.local_id);
                entry["health"] = json!(c.health);
            } else if !alternatives.is_empty() {
                let candidate = alternatives.remove(0);
                for prop in ["peer", "owner", "localId", "health"] {
                    entry[prop] = candidate[prop].clone();
                }
            } else {
                continue;
            }
            entry["alternates"] = json!(alternatives);
            entries.push(entry);
        }
        if store
            .group_panel(Some(member))?
            .groups
            .iter()
            .any(|g| g.id == group.id)
        {
            results
                .push(json!({"id":group.id,"name":group.name,"host":group.host,"entries":entries}));
        }
    }
    Ok(json!({"groups":results}))
}
fn peer_id(node: &str) -> Option<&str> {
    (node != HOST).then_some(node)
}

fn is_list(kind: &str) -> bool {
    matches!(kind, "collection" | "playlist" | "list" | "tag")
}

pub(super) async fn list(
    State(state): State<AppState>,
    Extension(who): Extension<ClientIdentity>,
    axum::extract::Path((group, id)): axum::extract::Path<(String, String)>,
) -> Result<(HeaderMap, Json<Value>)> {
    let store = state.auth.share_devices.ok_or_else(Failure::denied)?;
    let member = who.device_id.as_deref().ok_or_else(Failure::denied)?;
    let authorized = || {
        store
            .group_panel(Some(member))
            .is_ok_and(|p| p.groups.iter().any(|g| g.id == group))
    };
    if !authorized() {
        return Err(Failure::denied());
    }
    let key = root(&state.service).await?;
    let row:Option<(String,String)>=sqlx::query_as("SELECT p.card,v.content FROM source_publications p JOIN source_versions v USING(root,scope,id,revision)
        WHERE p.root=? AND p.scope=? AND p.id=? AND p.withdrawn=0 AND json_extract(p.card,'$.kind') IN ('list','playlist','collection','tag')")
        .bind(key).bind(&group).bind(&id).fetch_optional(state.service.pool()).await?;
    let (card, raw) = row.ok_or_else(Failure::denied)?;
    let c: Card = serde_json::from_str(&card)?;
    if c.node != HOST && !transport::paired(&state.service, &store, &c.node).await? {
        return Err(Failure::denied());
    }
    let v: Value = serde_json::from_str(&raw)?;
    super::lists::validate(&v)?;
    if !authorized() || !is_list(&c.kind) || v["kind"] != c.kind {
        return Err(Failure::denied());
    }
    Ok((
        no_store(),
        Json(json!({"id":id,"name":c.name,"revision":c.revision,"kind":c.kind,"lines":v["lines"]})),
    ))
}
