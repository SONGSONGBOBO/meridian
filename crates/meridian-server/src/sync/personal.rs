//! Explicitly bound family profiles. A binding ID is an optimistic guard, not
//! a credential. All record ownership is resolved on the paired device's home.
mod contract;
mod store;
#[cfg(test)]
mod tests;
#[cfg(feature = "videos")]
pub(crate) mod vod;

use crate::{
    groups::{Delegation, Watch},
    http::{AppState, DirectoryView},
};
use axum::{
    extract::{DefaultBodyLimit, FromRequestParts, State},
    http::{header, request::Parts, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use contract::{Action, Management, Reply};
use meridian_core::{
    models::{AccessScope, ClientIdentity},
    platform::share::ShareDeviceStore,
    AppService,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use zeroize::Zeroizing;

const DESKTOP: &str = "@desktop";
type Result<T> = std::result::Result<T, Fault>;

#[derive(Debug, Serialize, Deserialize)]
enum Fault {
    Denied,
    Changed,
    Workspace,
    Stale,
    Invalid,
    Full,
    Name,
    Duplicate,
    Unavailable,
}

impl From<sqlx::Error> for Fault {
    fn from(_: sqlx::Error) -> Self {
        Self::Unavailable
    }
}

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        use StatusCode as S;
        let (status, code, message) = match self {
            Self::Denied => (
                S::FORBIDDEN,
                "forbidden",
                "请先在组主机为这台设备绑定家庭成员",
            ),
            Self::Changed => (
                S::CONFLICT,
                "binding_changed",
                "个人身份已变更，请重新确认后再同步",
            ),
            Self::Workspace => (
                S::CONFLICT,
                "workspace_changed",
                "工作区已变更，请刷新后重新确认操作",
            ),
            Self::Stale => (
                S::CONFLICT,
                "conflict",
                "成员或绑定信息已变化，请刷新后再操作",
            ),
            Self::Invalid => (S::BAD_REQUEST, "bad_request", "个人同步请求格式无效"),
            Self::Full => (S::CONFLICT, "storage_full", "个人同步空间已满"),
            Self::Name => (
                S::BAD_REQUEST,
                "invalid_name",
                "请输入 1 至 24 个字的称呼，可使用文字、数字、空格和中点",
            ),
            Self::Duplicate => (S::CONFLICT, "duplicate", "已有同名家庭成员"),
            Self::Unavailable => (
                S::SERVICE_UNAVAILABLE,
                "unavailable",
                "暂时无法连接个人同步服务，请稍后再试",
            ),
        };
        (status, Json(json!({"code":code,"message":message}))).into_response()
    }
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sync/profiles", get(panel).post(edit))
        .route("/api/sync/profiles/me", get(me))
        .route("/api/sync/profiles/me/pull", post(pull))
        .route("/api/sync/profiles/me/push", post(push))
        .route("/api/sync/me", get(me))
        .route("/api/sync/me/pull", post(pull))
        .route("/api/sync/me/push", post(push))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(axum::middleware::map_response(
            |mut response: Response| async move {
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
                response
            },
        ))
}

enum Actor {
    Desktop(Arc<ShareDeviceStore>),
    Device {
        id: String,
        token: Zeroizing<String>,
    },
    Guest {
        store: Arc<ShareDeviceStore>,
        via: Box<Delegation>,
        watch: Watch,
    },
}

fn bearer(headers: &HeaderMap) -> Result<&str> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|s| s.to_str().ok())
        .and_then(|h| {
            h.strip_prefix("Bearer ")
                .or_else(|| h.strip_prefix("bearer "))
        })
        .or_else(|| {
            headers
                .get("x-meridian-token")
                .and_then(|s| s.to_str().ok())
        })
        .filter(|token| !token.is_empty())
        .ok_or(Fault::Denied)
}

impl FromRequestParts<AppState> for Actor {
    type Rejection = Fault;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self> {
        Self::identify(
            parts,
            state,
            parts.uri.path().starts_with("/api/sync/profiles"),
        )
    }
}

impl Actor {
    fn identify(parts: &Parts, state: &AppState, desktop: bool) -> Result<Self> {
        if parts.uri.query().is_some()
            || !matches!(parts.method, Method::GET | Method::POST)
            || parts.extensions.get::<DirectoryView>().is_some()
        {
            return Err(Fault::Denied);
        }
        if parts.method == Method::POST
            && parts
                .headers
                .get("x-meridian-workspace")
                .and_then(|s| s.to_str().ok())
                != Some(state.service.workspace_id())
        {
            return Err(Fault::Workspace);
        }
        let who = parts
            .extensions
            .get::<ClientIdentity>()
            .ok_or(Fault::Denied)?;
        let token = bearer(&parts.headers)?;
        let via = parts.extensions.get::<Delegation>();
        let watch = parts.extensions.get::<Watch>();
        if desktop {
            // A paired device with Host file access also has scope Local.
            // Require the original, authenticated embedded listener as well.
            if !who.local
                || who.device_id.is_some()
                || state.auth.share_devices.is_some()
                || parts.extensions.get::<AccessScope>() != Some(&AccessScope::Local)
                || via.is_some()
                || watch.is_some()
                || state.auth.token.as_deref() != Some(token)
            {
                return Err(Fault::Denied);
            }
            return super::device_store(&state.service)
                .map(Self::Desktop)
                .ok_or(Fault::Denied);
        }
        let store = state.auth.share_devices.as_ref().ok_or(Fault::Denied)?;
        let device = who.device_id.as_deref().ok_or(Fault::Denied)?;
        match (via, watch) {
            (Some(via), Some(watch))
                if watch.0 == token
                    && via.user.id == device
                    && token
                        .strip_prefix("mg1.")
                        .and_then(|s| s.split_once('.'))
                        .map(|p| p.0)
                        == Some(&via.peer)
                    && store.link(&via.peer).is_some_and(|link| {
                        link.host_origin == via.home && link.group_id == via.user.group.id
                    }) =>
            {
                Ok(Self::Guest {
                    store: store.clone(),
                    via: Box::new(via.clone()),
                    watch: watch.clone(),
                })
            }
            (None, None) => {
                let paired = store
                    .validate_and_touch_device(token)
                    .ok_or(Fault::Denied)?;
                if paired.id != device || device == DESKTOP || paired.access.restricted() {
                    return Err(Fault::Denied);
                }
                Ok(Self::Device {
                    id: paired.id,
                    token: Zeroizing::new(paired.token),
                })
            }
            _ => Err(Fault::Denied),
        }
    }
}

impl Actor {
    fn admin(&self) -> Result<&ShareDeviceStore> {
        if let Self::Desktop(store) = self {
            Ok(store)
        } else {
            Err(Fault::Denied)
        }
    }

    async fn execute(self, state: &AppState, action: Action) -> Result<Json<Reply>> {
        let svc = &state.service;
        let reply = match self {
            Self::Desktop(_) => store::execute(svc, DESKTOP, None, &action).await?,
            Self::Device { id, token } => store::execute(svc, &id, Some(&token), &action).await?,
            Self::Guest { store, via, watch } => {
                // Do not send unknown or sensitive fields to another machine.
                action.check()?;
                let wire = super::transport::call(
                    svc,
                    &store,
                    &via.peer,
                    json!({"op":"personal","grant":watch.0,"body":action}),
                )
                .await
                .map_err(|_| Fault::Unavailable)?;
                let reply = serde_json::from_value::<Result<Reply>>(wire)
                    .map_err(|_| Fault::Unavailable)??;
                action.check_reply(&reply)?;
                reply
            }
        };
        Ok(Json(reply))
    }
}

// The transport verifies the original grant, peer and current group membership.
// This internal entry point never accepts an identity from the forwarded body.
pub(super) async fn relay(
    svc: &AppService,
    store: &ShareDeviceStore,
    device: &str,
    body: Value,
) -> std::result::Result<Value, String> {
    let reply: Result<Reply> = if !store::known_device(store, device) {
        Err(Fault::Denied)
    } else if let Ok(action) = serde_json::from_value::<Action>(body) {
        store::execute(svc, device, None, &action).await
    } else {
        Err(Fault::Invalid)
    };
    serde_json::to_value(reply).map_err(|_| "个人同步暂不可用".to_string())
}

async fn panel(State(state): State<AppState>, actor: Actor) -> Result<Json<Value>> {
    store::manage(&state.service, actor.admin()?, None)
        .await
        .map(Json)
}

type Payload = std::result::Result<Json<Value>, axum::extract::rejection::JsonRejection>;
fn parse<T: serde::de::DeserializeOwned>(body: Payload) -> Result<T> {
    serde_json::from_value(body.map_err(|_| Fault::Invalid)?.0).map_err(|_| Fault::Invalid)
}

async fn edit(State(state): State<AppState>, actor: Actor, body: Payload) -> Result<Json<Value>> {
    store::manage(
        &state.service,
        actor.admin()?,
        Some(parse::<Management>(body)?),
    )
    .await
    .map(Json)
}

async fn me(State(state): State<AppState>, actor: Actor) -> Result<Json<Reply>> {
    actor.execute(&state, Action::Current).await
}

async fn pull(State(state): State<AppState>, actor: Actor, body: Payload) -> Result<Json<Reply>> {
    actor.execute(&state, Action::Pull(parse(body)?)).await
}

async fn push(State(state): State<AppState>, actor: Actor, body: Payload) -> Result<Json<Reply>> {
    actor.execute(&state, Action::Push(parse(body)?)).await
}
