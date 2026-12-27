//! LAN share groups. Durable topology, one-use invites and per-server leases.
//! Only public projections are ever sent to a desktop view or a member browser.
use super::{
    clean_name, constant_time_eq, new_token, now_ms, Connection, DevicePermissions, Millis,
    ShareDeviceStore,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, net::Ipv4Addr, sync::MutexGuard};
use uuid::Uuid;

fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
fn label(s: &str) -> Result<String, String> {
    let s = clean_name(s);
    if s.is_empty() {
        return Err("请输入名称".into());
    }
    Ok(s)
}

/// Only literal LAN addresses. No DNS, credentials, callback paths or redirects.
pub fn lan_origin(text: &str) -> Result<String, String> {
    let invalid = "请使用局域网 IPv4 地址和端口";
    let u = url::Url::parse(text.trim()).map_err(|_| invalid)?;
    if u.scheme() != "http"
        || !u.username().is_empty()
        || u.password().is_some()
        || u.path() != "/"
        || u.query().is_some()
        || u.fragment().is_some()
        || u.port() == Some(0)
    {
        return Err(invalid.into());
    }
    let ip = u
        .host_str()
        .unwrap_or("")
        .parse::<Ipv4Addr>()
        .map_err(|_| invalid)?;
    if !(ip.is_private()
        || ip.is_loopback()
        || (ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1])))
    {
        return Err(invalid.into());
    }
    Ok(u.origin().ascii_serialization())
}

#[derive(Clone, Serialize, Deserialize, Default)]
struct Topology {
    owned: Vec<Owned>,
    joined: Vec<Link>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Owned {
    id: String,
    name: String,
    host: String,
    members: Vec<String>,
    peers: Vec<Peer>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Peer {
    id: String,
    name: String,
    origin: String,
    key: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub id: String,
    pub host_origin: String,
    pub group_id: String,
    pub group_name: String,
    pub name: String,
    pub origin: String,
    pub key: String,
    pub limits: DevicePermissions,
}
struct Invite {
    code: String,
    until: Millis,
    origin: String,
}
struct Grant {
    peer: String,
    member: String,
    device_token: String,
    until: Millis,
}

pub(super) struct Vault {
    topology: Result<Topology, String>,
    invites: HashMap<String, Invite>,
    grants: HashMap<String, Grant>,
    contact: HashMap<String, Millis>,
}
impl std::fmt::Debug for Vault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ShareGroups(***)")
    }
}
impl Vault {
    pub(super) fn open(conn: Option<&Connection>) -> Self {
        let topology=conn.and_then(|c|{
            c.execute_batch("CREATE TABLE IF NOT EXISTS share_group_state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)").ok()?;
            let data:String=c.query_row("SELECT COALESCE((SELECT body FROM share_group_state WHERE id=1), '{\"owned\":[],\"joined\":[]}')",[],|r|r.get(0)).ok()?;
            serde_json::from_str(&data).ok()
        }).ok_or_else(||"共享组数据库不可用，已停止组授权".to_string());
        Self {
            topology,
            invites: HashMap::new(),
            grants: HashMap::new(),
            contact: HashMap::new(),
        }
    }
    fn state(&self) -> Result<&Topology, String> {
        self.topology.as_ref().map_err(Clone::clone)
    }
    fn group(&self, id: &str) -> Result<&Owned, String> {
        self.state()?
            .owned
            .iter()
            .find(|g| g.id == id)
            .ok_or_else(|| "共享组不存在".into())
    }
    fn save(&mut self, store: &ShareDeviceStore, next: Topology) -> Result<(), String> {
        let data = serde_json::to_string(&next).map_err(|_| "无法保存共享组")?;
        store.with_connection(|conn|conn.execute("INSERT INTO share_group_state(id,body) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET body=excluded.body",[data])
            .map(|_|()).map_err(|_|"无法保存共享组，请稍后重试".to_string()))?;
        self.grants.retain(|_, lease| {
            lease.until > now_ms()
                && next.owned.iter().any(|g| {
                    g.members.contains(&lease.member) && g.peers.iter().any(|p| p.id == lease.peer)
                })
        });
        self.invites
            .retain(|id, _| next.owned.iter().any(|g| &g.id == id));
        self.topology = Ok(next);
        Ok(())
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PublicPeer {
    pub id: String,
    pub name: String,
    pub origin: String,
    pub last_contact: Option<Millis>,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Directory {
    pub id: String,
    pub name: String,
    pub host: String,
    pub members: Vec<String>,
    pub servers: Vec<PublicPeer>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Joined {
    pub id: String,
    pub name: String,
    pub host_origin: String,
    pub group_name: String,
    pub origin: String,
    pub limits: DevicePermissions,
}
#[derive(Serialize)]
pub struct Panel {
    pub groups: Vec<Directory>,
    pub joined: Vec<Joined>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub code: String,
    pub expires_at: Millis,
}
#[derive(Serialize)]
pub struct Launch {
    pub origin: String,
    pub token: String,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Verified {
    pub id: String,
    pub name: String,
    pub permissions: DevicePermissions,
    pub group: Directory,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Enrollment {
    pub group_id: String,
    pub code: String,
    pub name: String,
    pub origin: String,
}

impl ShareDeviceStore {
    fn vault(&self) -> Result<MutexGuard<'_, Vault>, String> {
        self.groups.lock().map_err(|_| "共享组暂不可用".into())
    }

    pub fn group_panel(&self, member: Option<&str>) -> Result<Panel, String> {
        let v = self.vault()?;
        let state = v.state()?;
        let devices = self.devices.read().map_err(|_| "设备列表不可用")?;
        let groups = state
            .owned
            .iter()
            .filter(|g| member.is_none_or(|m| g.members.iter().any(|id| id == m)))
            .map(|g| {
                project(
                    g,
                    &v,
                    if member.is_some() {
                        vec![]
                    } else {
                        g.members
                            .iter()
                            .filter(|id| devices.iter().any(|d| &d.id == *id))
                            .cloned()
                            .collect()
                    },
                )
            })
            .collect();
        let joined = if member.is_some() {
            vec![]
        } else {
            state
                .joined
                .iter()
                .map(|l| Joined {
                    id: l.id.clone(),
                    name: l.name.clone(),
                    host_origin: l.host_origin.clone(),
                    group_name: l.group_name.clone(),
                    origin: l.origin.clone(),
                    limits: l.limits,
                })
                .collect()
        };
        Ok(Panel { groups, joined })
    }

    pub fn save_group(
        &self,
        group_id: Option<String>,
        name: &str,
        host: &str,
        members: Vec<String>,
    ) -> Result<String, String> {
        let mut v = self.vault()?;
        let mut state = v.state()?.clone();
        let name = label(name)?;
        let host = label(host)?;
        if state
            .owned
            .iter()
            .any(|g| g.name == name && Some(&g.id) != group_id.as_ref())
        {
            return Err("已经有同名共享组".into());
        }
        let mut members = members;
        members.sort();
        members.dedup();
        {
            let devices = self.devices.read().map_err(|_| "设备列表不可用")?;
            if members
                .iter()
                .any(|id| !devices.iter().any(|d| d.id == *id))
            {
                return Err("设备已被撤销，请刷新后再试".into());
            }
        }
        let key = if let Some(key) = group_id {
            let g = state
                .owned
                .iter_mut()
                .find(|g| g.id == key)
                .ok_or("共享组不存在")?;
            g.name = name;
            g.host = host;
            g.members = members;
            key
        } else {
            let key = id();
            state.owned.push(Owned {
                id: key.clone(),
                name,
                host,
                members,
                peers: vec![],
            });
            key
        };
        v.save(self, state)?;
        Ok(key)
    }

    pub fn remove_group(&self, group_id: &str) -> Result<(), String> {
        let mut v = self.vault()?;
        v.group(group_id)?;
        let mut state = v.state()?.clone();
        state.owned.retain(|g| g.id != group_id);
        v.save(self, state)
    }

    pub fn invite_server(&self, group_id: &str, host_origin: &str) -> Result<Invitation, String> {
        let origin = lan_origin(host_origin)?;
        let mut v = self.vault()?;
        v.group(group_id)?;
        let until = now_ms() + 600_000;
        let code = new_token();
        let text = format!("{origin}/#meridian-join={group_id}.{code}");
        v.invites.insert(
            group_id.to_string(),
            Invite {
                code,
                origin,
                until,
            },
        );
        Ok(Invitation {
            code: text,
            expires_at: until,
        })
    }

    pub fn enroll(&self, req: Enrollment) -> Result<Link, String> {
        let mut v = self.vault()?;
        let invite = v
            .invites
            .get(&req.group_id)
            .filter(|i| i.until > now_ms() && constant_time_eq(&i.code, &req.code))
            .ok_or("邀请码已失效或已使用")?;
        let host_origin = invite.origin.clone();
        let mut state = v.state()?.clone();
        let g = state
            .owned
            .iter_mut()
            .find(|g| g.id == req.group_id)
            .ok_or("共享组不存在")?;
        let origin = lan_origin(&req.origin)?;
        if origin == host_origin || g.peers.iter().any(|p| p.origin == origin) {
            return Err("该服务器已在组内".into());
        }
        let name = label(&req.name)?;
        if name == g.host || g.peers.iter().any(|p| p.name == name) {
            return Err("组内已有同名服务器".into());
        }
        let link = Link {
            id: id(),
            group_id: g.id.clone(),
            group_name: g.name.clone(),
            host_origin,
            name: name.clone(),
            origin: origin.clone(),
            key: new_token(),
            limits: DevicePermissions::default(),
        };
        g.peers.push(Peer {
            id: link.id.clone(),
            name,
            origin,
            key: link.key.clone(),
        });
        v.save(self, state)?;
        v.invites.remove(&req.group_id);
        v.contact.insert(link.id.clone(), now_ms());
        Ok(link)
    }

    pub fn remember_link(&self, link: Link) -> Result<(), String> {
        let mut v = self.vault()?;
        let mut state = v.state()?.clone();
        state
            .joined
            .retain(|l| l.group_id != link.group_id || l.host_origin != link.host_origin);
        state.joined.push(link);
        v.save(self, state)
    }

    pub fn link(&self, peer: &str) -> Option<Link> {
        self.vault()
            .ok()?
            .state()
            .ok()?
            .joined
            .iter()
            .find(|l| l.id == peer)
            .cloned()
    }

    pub fn configure_link(
        &self,
        peer: &str,
        limits: Option<DevicePermissions>,
    ) -> Result<(), String> {
        let mut v = self.vault()?;
        let mut state = v.state()?.clone();
        if let Some(limits) = limits {
            state
                .joined
                .iter_mut()
                .find(|p| p.id == peer)
                .ok_or("未加入该组")?
                .limits = limits;
        } else {
            state.joined.retain(|p| p.id != peer);
        }
        v.save(self, state)
    }

    pub fn detach_server(&self, peer: &str, key: Option<&str>) -> Result<(), String> {
        let mut v = self.vault()?;
        let mut state = v.state()?.clone();
        let g = state
            .owned
            .iter_mut()
            .find(|g| {
                g.peers
                    .iter()
                    .any(|p| p.id == peer && key.is_none_or(|s| constant_time_eq(&p.key, s)))
            })
            .ok_or("服务器不存在或已移除")?;
        g.peers.retain(|p| p.id != peer);
        v.save(self, state)?;
        v.contact.remove(peer);
        Ok(())
    }

    pub fn launch_server(&self, member: &str, peer: &str) -> Result<Launch, String> {
        let mut v = self.vault()?;
        let origin = v
            .state()?
            .owned
            .iter()
            .filter(|g| g.members.iter().any(|d| d == member))
            .flat_map(|g| &g.peers)
            .find(|p| p.id == peer)
            .ok_or("无权访问此服务器")?
            .origin
            .clone();
        let devices = self.devices.read().map_err(|_| "设备列表不可用")?;
        let device = devices
            .iter()
            .find(|d| d.id == member)
            .ok_or("授权已撤销")?;
        let now = now_ms();
        v.grants.retain(|_, g| g.until > now);
        if v.grants.len() >= 4096 {
            return Err("连接过多，请稍后重试".into());
        }
        let token = format!("mg1.{peer}.{}", new_token());
        v.grants.insert(
            token.clone(),
            Grant {
                member: member.into(),
                device_token: device.token.clone(),
                peer: peer.into(),
                until: now + 43_200_000,
            },
        );
        Ok(Launch { origin, token })
    }

    pub fn verify_grant(&self, token: &str, key: &str) -> Option<Verified> {
        let mut v = self.vault().ok()?;
        let grant = v.grants.get(token).filter(|g| g.until > now_ms())?;
        let devices = self.devices.read().ok()?;
        let device = devices
            .iter()
            .find(|d| d.id == grant.member && constant_time_eq(&d.token, &grant.device_token))?;
        let group = v.state().ok()?.owned.iter().find(|g| {
            g.members.contains(&device.id)
                && g.peers
                    .iter()
                    .any(|p| p.id == grant.peer && constant_time_eq(&p.key, key))
        })?;
        let peer = grant.peer.clone();
        let verified = Verified {
            id: format!("group-{peer}-{}", device.id),
            name: device.name.clone(),
            permissions: device.permissions,
            group: project(group, &v, vec![]),
        };
        v.contact.insert(peer, now_ms());
        Some(verified)
    }
}

fn project(group: &Owned, v: &Vault, members: Vec<String>) -> Directory {
    Directory {
        id: group.id.clone(),
        name: group.name.clone(),
        host: group.host.clone(),
        members,
        servers: group
            .peers
            .iter()
            .map(|p| PublicPeer {
                id: p.id.clone(),
                origin: p.origin.clone(),
                name: p.name.clone(),
                last_contact: v.contact.get(&p.id).copied(),
            })
            .collect(),
    }
}
