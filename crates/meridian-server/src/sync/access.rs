//! Group-only playback is an independent, explicit opt-in. A source's normal
//! local, device and "all devices" settings are never rewritten. Context lives
//! for one authenticated request, not for the process or a background job.
use super::{device_store, model::HOST, root, transport, Result};
use meridian_core::{models::ClientIdentity, AppService};
use serde_json::{json, Value};
use std::{collections::HashSet, future::Future};

#[derive(Default)]
struct Allowed {
    #[cfg(any(feature = "videos", feature = "music"))]
    member: String,
    sources: HashSet<(String, String)>,
}
tokio::task_local! {static ACCESS:Allowed;}

#[cfg(any(feature = "videos", feature = "music"))]
pub(crate) fn permits(kind: &str, id: &str, who: Option<&ClientIdentity>) -> bool {
    ACCESS
        .try_with(|acl| {
            who.is_none_or(|w| w.device_id.as_deref() == Some(acl.member.as_str()))
                && acl.sources.contains(&(kind.to_owned(), id.to_owned()))
        })
        .unwrap_or(false)
}

pub(super) async fn consents(
    svc: &AppService,
    scope: &str,
    node: &str,
) -> Result<Vec<(String, String, String, i64)>> {
    let key = root(svc).await?;
    Ok(sqlx::query_as("SELECT c.kind,c.local_id,p.id,p.revision FROM sync_consents c JOIN source_publications p USING(root,scope,id)
        WHERE c.root=? AND c.scope=? AND p.node=? AND c.mode='proxy' AND p.withdrawn=0
        AND json_extract(p.card,'$.mode')=c.mode AND json_extract(p.card,'$.kind')=c.kind
        AND json_extract(p.card,'$.localId')=c.local_id")
        .bind(key).bind(scope).bind(node).fetch_all(svc.pool()).await?)
}

async fn resolve(svc: &AppService, member: &str, delegated: Option<&str>) -> Result<Allowed> {
    let mut acl = Allowed {
        #[cfg(any(feature = "videos", feature = "music"))]
        member: member.to_owned(),
        ..Default::default()
    };
    let Some(store) = device_store(svc).filter(|_| svc.group_sync().online()) else {
        return Ok(acl);
    };
    if let Some(grant) = delegated {
        // A delegated user cannot self-assert group membership. Check both
        // machines and the current publication revision over the paired channel.
        let Some((node, _)) = grant.strip_prefix("mg1.").and_then(|s| s.split_once('.')) else {
            return Ok(acl);
        };
        if !member.starts_with(&format!("group-{node}-")) {
            return Ok(acl);
        }
        let permitted = consents(svc, node, node).await?;
        if permitted.is_empty() {
            return Ok(acl);
        }
        let answer =
            transport::call(svc, &store, node, json!({"op":"access","grant":grant})).await?;
        let confirmed: HashSet<(String, i64)> = serde_json::from_value(answer)?;
        for (kind, local, id, rev) in permitted {
            if confirmed.contains(&(id, rev)) {
                acl.sources.insert((kind, local));
            }
        }
    } else {
        for group in store.group_panel(Some(member))?.groups {
            for (kind, local, _, _) in consents(svc, &group.id, HOST).await? {
                acl.sources.insert((kind, local));
            }
        }
    }
    Ok(acl)
}

pub(crate) async fn scope<F: Future>(
    svc: &AppService,
    who: &ClientIdentity,
    delegated: Option<&str>,
    operation: F,
) -> F::Output {
    let Some(member) = who.device_id.as_deref() else {
        return operation.await;
    };
    let allowed = resolve(
        svc,
        member,
        delegated.filter(|token| token.starts_with("mg1.")),
    )
    .await
    .unwrap_or_default();
    ACCESS.scope(allowed, operation).await
}

pub(super) async fn published(svc: &AppService, group: &str, node: &str) -> Result<Value> {
    let rows:Vec<(String,i64)>=sqlx::query_as("SELECT id,revision FROM source_publications WHERE root=? AND scope=? AND node=? AND withdrawn=0 AND json_extract(card,'$.mode')='proxy'")
        .bind(root(svc).await?).bind(group).bind(node).fetch_all(svc.pool()).await?;
    Ok(json!(rows))
}
