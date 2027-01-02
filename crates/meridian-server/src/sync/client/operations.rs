use super::*;

impl Session<'_> {
    pub(super) async fn action(&self, cmd: &Command) -> Result<Value> {
        if cmd.action == "decide" {
            return self.decide(cmd).await;
        }
        if cmd.action == "publish" {
            let locals = cache::catalogue(self.svc, self.key).await?;
            let s = locals
                .iter()
                .find(|r| r.item.kind == cmd.kind && Some(&r.item.id) == cmd.local_id.as_ref())
                .ok_or_else(Failure::stale)?;
            if s.imported {
                return Err("不能将已接收的来源再次发布到共享组".into());
            }
            let old = cards(self.svc, self.key, &self.g.id)
                .await?
                .into_iter()
                .find(|c| c.id == s.uuid);
            if old.as_ref().is_some_and(|v| !v.withdrawn) {
                return Err("这个来源已在组内发布，请选择更新或更改共享方式".into());
            }
            self.publish(
                &s.item,
                &s.uuid,
                &cmd.mode,
                old.as_ref().map_or(0, |c| c.revision),
                None,
            )
            .await?;
            return Ok(message("已发布到共享组"));
        }
        let c = self.get(&cmd.id, cmd.revision).await?;
        let mine = c.node == self.g.node;
        if mine && !self.g.owned() && !self.consented(&c).await? && cmd.action != "withdraw" {
            return Err(Failure::denied());
        }
        match cmd.action.as_str() {
            "withdraw" => self.withdraw(&c).await,
            "mode" | "update" if mine => {
                let item = self.local(&c.kind, &c.local_id).await?;
                let mode = if cmd.action == "mode" {
                    &cmd.mode
                } else {
                    &c.mode
                };
                self.publish(&item, &c.id, mode, c.revision, None).await?;
                Ok(message("已更新共享来源"))
            }
            "preview" | "check" => self.preview(&c, cmd).await,
            "subscribe" if !mine => {
                if self.subscription(&c.id).await?.is_some() {
                    return Err("已有订阅，请打开来源核对版本".into());
                }
                self.pull(&c, None, cmd.automatic()?, false).await?;
                self.advertise().await.ok();
                Ok(message("来源已导入本机，请在对应模块检查启用与授权范围"))
            }
            "resolve" | "pull" if !mine => {
                let sub = self.subscription(&c.id).await?.ok_or_else(Failure::stale)?;
                if cmd.action == "resolve" && cmd.choice == "local" {
                    if sub.base > c.revision {
                        return Err(Failure::stale());
                    }
                    let local = self.local(&c.kind, &sub.local_id).await?;
                    let raw = pack(&self.fetch(&c, c.revision, None, Some(&sub)).await?)?;
                    self.bind(&c, &local, false, &raw).await?;
                    self.flag(&c.id, "edited", None).await?;
                    return Ok(message("已保留本机修改并暂停该订阅的自动更新"));
                }
                let force = cmd.action == "resolve" && cmd.choice == "remote";
                if cmd.action == "resolve" && !force {
                    return Err(Failure::denied());
                }
                self.pull(&c, Some(&sub), sub.auto, force).await?;
                self.advertise().await.ok();
                Ok(message("已保存最新来源"))
            }
            "propose" if !mine && c.mode == "collab" => {
                let sub = self.subscription(&c.id).await?.ok_or_else(Failure::stale)?;
                if sub.base != c.revision {
                    return Err(Failure::stale());
                }
                let v = adapters::export(self.svc, &c.kind, &sub.local_id).await?;
                self.ask(Request::Propose {
                    id: c.id.clone(),
                    base: sub.base,
                    note: cmd.note.trim().into(),
                    content: v,
                })
                .await?;
                self.flag(&c.id, "pending", None).await?;
                Ok(message("已将本机修改提交给来源维护者"))
            }
            "rollback" if mine => {
                let version = cmd
                    .target
                    .filter(|v| *v > 0 && *v < c.revision)
                    .ok_or_else(Failure::stale)?;
                self.restore(&c, version, None).await?;
                Ok(message("已恢复旧内容并发布为新版本"))
            }
            _ => Err(Failure::denied()),
        }
    }

    async fn local(&self, kind: &str, id: &str) -> Result<Item> {
        adapters::list(self.svc)
            .await?
            .into_iter()
            .find(|i| i.kind == kind && i.id == id)
            .ok_or_else(Failure::stale)
    }

    pub(super) async fn publish(
        &self,
        item: &Item,
        id: &str,
        mode: &str,
        base: i64,
        restored: Option<(Value, Option<String>)>,
    ) -> Result<Card> {
        let mut card = Card::from_item(item, id, &self.g.node, mode);
        card.verify()?;
        let (raw, content, accept) = if mode == "proxy" {
            if !item.available("proxy") {
                return Err("请在对应模块启用来源并核对允许使用的设备".into());
            }
            (None, None, None)
        } else {
            if let Some(err) = &item.blocked {
                return Err(err.clone().into());
            }
            let (v, accept) = match restored {
                Some(pair) => pair,
                None => {
                    let v = adapters::export(self.svc, &item.kind, &item.id).await?;
                    let fresh = self.local(&item.kind, &item.id).await?;
                    if fresh.version != item.version || fresh.proxy != item.proxy {
                        return Err(Failure::stale());
                    }
                    (v, None)
                }
            };
            let raw = pack(&v)?;
            card.digest = digest(&raw);
            let shadow: Option<String> = if base > 0 && !self.g.owned() {
                sqlx::query_scalar("SELECT shadow FROM source_bindings WHERE root=? AND scope=? AND id=? AND revision=?")
                    .bind(self.key).bind(&self.g.id).bind(id).bind(base).fetch_optional(self.svc.pool()).await?
            } else {
                None
            };
            (
                Some(raw),
                Some(Transfer::build(shadow.as_deref(), v)?),
                accept,
            )
        };
        let result: Card = serde_json::from_value(
            self.ask(Request::Put {
                card: Box::new(card.clone()),
                base,
                content,
                accept,
            })
            .await?,
        )?;
        if result.id != id
            || result.node != self.g.node
            || result.kind != item.kind
            || result.digest != card.digest
            || result.mode != mode
            || result.revision < base
            || result.revision > base.saturating_add(1)
        {
            return Err(Failure::stale());
        }
        self.remember(&result, raw.as_deref()).await?;
        Ok(result)
    }

    pub(super) async fn withdraw(&self, c: &Card) -> Result<Value> {
        let out: Card = serde_json::from_value(
            self.ask(Request::Withdraw {
                id: c.id.clone(),
                base: c.revision,
            })
            .await?,
        )?;
        if out.id != c.id || !out.withdrawn {
            return Err(Failure::stale());
        }
        self.remember(&out, None).await?;
        Ok(message("已撤回共享，其他节点已保存的副本仍会保留"))
    }

    async fn fetch(
        &self,
        c: &Card,
        revision: i64,
        proposal: Option<String>,
        sub: Option<&Subscription>,
    ) -> Result<Value> {
        if c.mode == "proxy" || c.adapter != 1 || !adapters::supported(&c.kind) {
            return Err("本机不支持复制此来源".into());
        }
        let mut shadow = None;
        let mut previous = 0;
        if let Some(s) = sub.filter(|s| s.base < revision) {
            shadow=sqlx::query_scalar::<_,Option<String>>("SELECT shadow FROM source_subscriptions WHERE root=? AND scope=? AND id=? AND base=?")
               .bind(self.key).bind(&self.g.id).bind(&c.id).bind(s.base).fetch_optional(self.svc.pool()).await?.flatten();
            if shadow.is_some() {
                previous = s.base;
            }
        }
        let transfer: Transfer = serde_json::from_value(
            self.ask(Request::Fetch {
                id: c.id.clone(),
                revision,
                previous,
                proposal: proposal.clone(),
            })
            .await?,
        )?;
        let out = transfer.resolve(shadow.as_deref())?;
        if proposal.is_none() && revision == c.revision && digest(&pack(&out)?) != c.digest {
            return Err(Failure::stale());
        }
        adapters::validate(&c.kind, &out)?;
        Ok(out)
    }

    pub(super) async fn pull(
        &self,
        c: &Card,
        sub: Option<&Subscription>,
        auto: bool,
        force: bool,
    ) -> Result<()> {
        if c.withdrawn || c.node == self.g.node || c.mode == "proxy" {
            return Err(Failure::denied());
        }
        let mut current = None;
        if let Some(s) = sub {
            if s.id != c.id || s.kind != c.kind || s.base > c.revision {
                return Err(Failure::stale());
            }
            current = adapters::list(self.svc)
                .await?
                .into_iter()
                .find(|i| i.kind == s.kind && i.id == s.local_id);
            if !force
                && (s.state == "edited"
                    || s.state == "conflict"
                    || current.as_ref().is_none_or(|i| i.version != s.version))
            {
                // A reviewer may have accepted exactly our current proposal.
                // Acknowledge it without rewriting or disabling the local row.
                if let Some(item) = current.as_ref() {
                    if let Ok(v) = adapters::export(self.svc, &item.kind, &item.id).await {
                        let raw = pack(&v)?;
                        if digest(&raw) == c.digest {
                            let remote = self.fetch(c, c.revision, None, sub).await?;
                            if remote == v {
                                return self.bind(c, item, auto, &raw).await;
                            }
                        }
                    }
                }
                self.flag(
                    &c.id,
                    "conflict",
                    Some("本机有修改，请选择保留本机或采用共享版本"),
                )
                .await?;
                return Err(Failure::stale());
            }
        }
        let v = self.fetch(c, c.revision, None, sub).await?;
        let raw = pack(&v)?;
        if sub.is_none() {
            let known: Option<(String, bool)> = sqlx::query_as(
                "SELECT local_id,imported FROM source_registry WHERE root=? AND uuid=?",
            )
            .bind(self.key)
            .bind(&c.id)
            .fetch_optional(self.svc.pool())
            .await?;
            if let Some((local, imported)) = known {
                if !imported {
                    return Err("与本机已有来源身份冲突".into());
                }
                if let Ok(existing) = self.local(&c.kind, &local).await {
                    let actual = adapters::export(self.svc, &c.kind, &existing.id).await?;
                    let baseline = if actual == v {
                        "subscribed"
                    } else {
                        "conflict"
                    };
                    self.bind(c, &existing, auto, &raw).await?;
                    self.flag(&c.id, baseline, None).await?;
                    if baseline == "conflict" {
                        return Err(Failure::stale());
                    }
                    return Ok(());
                }
            }
        }
        if self.svc.vision_shutdown().is_cancelled() || !self.paired().await? {
            return Err(Failure::denied());
        }
        let item = adapters::apply(
            self.svc,
            &c.kind,
            current.as_ref().map(|s| s.id.as_str()),
            current.as_ref().map(|s| s.version.as_str()),
            v,
        )
        .await?;
        self.bind(c, &item, auto, &raw).await?;
        Ok(())
    }
    async fn preview(&self, c: &Card, cmd: &Command) -> Result<Value> {
        let revision = cmd.target.unwrap_or(c.revision);
        let mut summary = vec![format!("第 {revision} 版"), format!("共 {} 项", c.count)];
        let mut changes = vec![];
        if c.mode == "proxy" {
            if !c.available {
                return Err("来源当前不可用".into());
            }
            summary.push("仅通过所属主机使用，不能复制地址".into());
        } else {
            let v = self.fetch(c, revision, cmd.proposal.clone(), None).await?;
            if cmd.action == "check" {
                let info = tokio::time::timeout(
                    std::time::Duration::from_secs(35),
                    adapters::check(self.svc, &c.kind, &v),
                )
                .await
                .map_err(|_| "检测超时，请检查主机网络")??;
                return Ok(message(&info));
            }
            let size = pack(&v)?.len();
            summary.push(format!("规则检查通过，配置 {} 字节", size));
            let local = if self.g.node == c.node {
                Some(c.local_id.clone())
            } else {
                self.subscription(&c.id).await?.map(|s| s.local_id)
            };
            if let Some(local) = local {
                if let Ok(before) = adapters::export(self.svc, &c.kind, &local).await {
                    changes = describe(&before, &v);
                }
            } else {
                changes.push("首次导入不继承任何设备授权".into());
            }
        }
        Ok(
            json!({"message":"已核对来源定义和本机兼容性","preview":{"name":c.name,"kind":c.kind,"revision":revision,"summary":summary,"changes":changes}}),
        )
    }

    async fn decide(&self, cmd: &Command) -> Result<Value> {
        let id = cmd.proposal.as_deref().ok_or_else(Failure::stale)?;
        let p = proposals(self.svc, self.key, &self.g.id)
            .await?
            .into_iter()
            .find(|p| p.id == id)
            .ok_or_else(Failure::stale)?;
        let c = self.get(&p.publication, p.base).await?;
        if c.node != self.g.node {
            return Err(Failure::denied());
        }
        if cmd.accept.ok_or_else(Failure::stale)? {
            self.restore(&c, p.base, Some(p.id)).await?;
            Ok(message("已采纳修改并发布新版本"))
        } else {
            self.ask(Request::Reject { proposal: p.id }).await?;
            Ok(message("已拒绝本次修改"))
        }
    }

    async fn restore(&self, c: &Card, target: i64, proposal: Option<String>) -> Result<()> {
        // Check the baseline before touching the local business row. A second
        // CAS in the module protects concurrent edits during network checks.
        let original = self.local(&c.kind, &c.local_id).await?;
        if original.version != c.version || c.node != self.g.node {
            return Err(Failure::stale());
        }
        let v = self.fetch(c, target, proposal.clone(), None).await?;
        let item = adapters::apply(
            self.svc,
            &c.kind,
            Some(&c.local_id),
            Some(&original.version),
            v.clone(),
        )
        .await?;
        self.publish(&item, &c.id, &c.mode, c.revision, Some((v, proposal)))
            .await?;
        Ok(())
    }
}

fn describe(before: &Value, after: &Value) -> Vec<String> {
    let mut out = vec![];
    // Never echo a raw rule or a signed URL to the operator.
    for (field, label) in [
        ("name", "名称"),
        ("type", "接口类型"),
        ("url", "订阅地址"),
        ("endpoint", "服务地址"),
        ("rule", "网站规则"),
        ("text", "片单内容"),
        ("list", "片单内容"),
        ("programmes", "节目"),
        ("editedStations", "自定义台号和线路"),
        ("lines", "清单条目"),
        ("channels", "频道与线路"),
        ("entries", "频道信息"),
        ("refreshHours", "更新周期"),
        ("priority", "优先级"),
        ("provider", "来源类型"),
    ] {
        if before.get(field) != after.get(field) {
            let mut change = format!("{label}有变动");
            if let (Some(a), Some(b)) = (before[field].as_array(), after[field].as_array()) {
                change = format!("{label}从 {} 项变为 {} 项", a.len(), b.len());
            }
            out.push(change)
        }
    }
    if out.is_empty() {
        out.push(
            if before == after {
                "与本机配置一致"
            } else {
                "其他来源设置有变动"
            }
            .into(),
        )
    }
    out
}
