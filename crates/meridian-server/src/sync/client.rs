//! Local operations always identify the group from the current device store.
//! Only this side can import into a workspace or grant another node access.
mod background;
mod cache;
mod operations;
mod panel;

use super::{
    adapters::{self, Item},
    history,
    hub::{self, Request},
    lists,
    model::*,
    patch::Transfer,
    root, transport, Failure, Result,
};
pub(super) use background::background;
use meridian_core::{models::now_ms, platform::share::ShareDeviceStore, AppService};
pub(super) use panel::panel;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Serialize)]
struct Registered {
    #[serde(flatten)]
    item: Item,
    uuid: String,
    imported: bool,
}
struct Session<'a> {
    svc: &'a AppService,
    store: &'a ShareDeviceStore,
    key: &'a str,
    g: &'a Group,
}

fn message(text: &str) -> Value {
    json!({"message":text})
}

impl Session<'_> {
    async fn ask(&self, req: Request) -> Result<Value> {
        hub::request(self.svc, self.store, self.g, req).await
    }
    async fn paired(&self) -> Result<bool> {
        Ok(self.g.owned() || transport::paired(self.svc, self.store, &self.g.node).await?)
    }
    async fn pair(&self, c: &Command) -> Result<Value> {
        let peer = if self.g.owned() {
            &c.peer
        } else {
            &self.g.node
        };
        if self.g.owned() && (!self.g.peer(peer) || c.action == "accept")
            || !self.g.owned() && c.action == "issue"
        {
            return Err(Failure::denied());
        }
        if c.action != "revoke" && !self.svc.group_sync().online() {
            return Err("请先开启网络共享".into());
        }
        let response =
            transport::pair(self.svc, self.store, peer, &c.action, c.code.as_deref()).await?;
        self.reset_peer(peer).await?;
        if c.action == "accept" {
            self.refresh().await?;
            self.mark(None).await?;
            return Ok(message("已建立加密同步连接，权限由组主机分配"));
        }
        if c.action == "issue" {
            return Ok(json!({"message":"请私下转交一次性配对码","code":response["code"]}));
        }
        if response["notified"] == false {
            return Ok(message(
                "已在本机解除配对，未能通知组主机，请在组主机上也解除关联",
            ));
        }
        Ok(message("本机已撤销同步配对"))
    }
    async fn policy(&self, c: &Command) -> Result<Value> {
        if !self.g.owned()
            || !self.g.peer(&c.peer)
            || !transport::paired(self.svc, self.store, &c.peer).await?
        {
            return Err(Failure::denied());
        }
        let p = c.policy.ok_or_else(Failure::stale)?;
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("INSERT OR REPLACE INTO sync_policies(root,scope,peer,policy) VALUES(?,?,?,?)")
            .bind(self.key)
            .bind(&self.g.id)
            .bind(&c.peer)
            .bind(serde_json::to_string(&p)?)
            .execute(&mut *tx)
            .await?;
        if !p.download || !p.collaborate {
            sqlx::query("DELETE FROM sync_proposals WHERE root=? AND scope=? AND author=?")
                .bind(self.key)
                .bind(&self.g.id)
                .bind(&c.peer)
                .execute(&mut *tx)
                .await?;
        }
        if !p.download {
            sqlx::query("DELETE FROM sync_replicas WHERE root=? AND scope=? AND peer=?")
                .bind(self.key)
                .bind(&self.g.id)
                .bind(&c.peer)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        self.svc.group_sync().changed(&self.g.id);
        Ok(message("已更新服务器同步权限"))
    }
    async fn set_auto(&self, auto: bool) -> Result<()> {
        sqlx::query("INSERT INTO sync_cursors(root,scope,automatic) VALUES(?,?,?) ON CONFLICT(root,scope) DO UPDATE SET automatic=excluded.automatic")
            .bind(self.key).bind(&self.g.id).bind(auto).execute(self.svc.pool()).await?;
        if auto {
            self.svc.publish("sync-notify");
        }
        Ok(())
    }
}

pub(super) async fn run(svc: &AppService, store: &ShareDeviceStore, c: Command) -> Result<Value> {
    if matches!(c.action.as_str(), "listRead" | "listSave" | "listDelete") {
        return Ok(lists::command(svc, &c).await?);
    }
    let group = Group::find(store, &c.group)?;
    let session = Session {
        svc,
        key: root(svc).await?,
        store,
        g: &group,
    };
    match c.action.as_str() {
        "issue" | "accept" | "revoke" => session.pair(&c).await,
        "policy" => session.policy(&c).await,
        "enable" => {
            let on = c.automatic()?;
            if on && !session.paired().await? {
                return Err(Failure::denied());
            }
            session.set_auto(on).await?;
            Ok(message(if on {
                "已开启自动同步"
            } else {
                "已暂停自动同步"
            }))
        }
        "unsubscribe" => session.detach(&c.id).await,
        "resolve" if c.choice == "detach" => session.detach(&c.id).await,
        "watch" => {
            let auto = c.automatic()?;
            let rows = sqlx::query(
                "UPDATE source_subscriptions SET automatic=? WHERE root=? AND scope=? AND id=?",
            )
            .bind(auto)
            .bind(session.key)
            .bind(&group.id)
            .bind(&c.id)
            .execute(svc.pool())
            .await?;
            if rows.rows_affected() != 1 {
                return Err(Failure::stale());
            }
            Ok(message("已保存订阅设置"))
        }
        "sync" => session.synchronize(true).await,
        _ => {
            if !session.paired().await? {
                return Err(Failure::denied());
            }
            let result = session.action(&c).await?;
            if !group.owned()
                && !matches!(c.action.as_str(), "preview" | "check")
                && session.refresh().await.is_err()
            {
                session.mark(Some("操作已提交，目录待刷新")).await?;
            }
            Ok(result)
        }
    }
}
