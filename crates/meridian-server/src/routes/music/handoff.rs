//! Explicit, short-lived transfer of just one playable recording to an already
//! authorized device. The code is not a pairing credential or a media URL.
use super::{bad, Music, Result};
use crate::{
    error::{ApiJson, ApiResult},
    http::AppState,
};
use axum::{extract::State, Extension, Json};
use meridian_core::{modules::music::Track, AppService, CoreError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(super) enum Action {
    Offer {
        source: String,
        id: String,
        version: String,
        position: f64,
        rate: f64,
    },
    Receive {
        code: String,
    },
    Confirm {
        code: String,
        receipt: String,
    },
    Status {
        code: String,
        ticket: String,
    },
    Cancel {
        code: String,
        ticket: String,
    },
}
#[derive(Clone)]
pub(super) struct Offer {
    source: String,
    id: String,
    version: String,
    position: f64,
    rate: f64,
    issued: Instant,
    ticket: String,
    receipt: Option<String>,
    done: bool,
}
fn stale() -> CoreError {
    CoreError::not_found("接力码无效、已经使用或已过期")
}
impl Offer {
    async fn track(&self, m: &Music, s: &AppService) -> Result<Track> {
        let track = if self.source == "host" {
            s.music_file(self.id.parse().map_err(|_| stale())?, Some(&self.version))
                .await?
                .0
        } else {
            // Private accounts, temporary device files and desktop paths never leave the owner.
            let src = m
                .source(s, &self.source, false, Some(&self.version))
                .await?;
            let t = m
                .resolve(&src, &self.id, super::provider::Lookup::Browse)
                .await?
                .row;
            m.source(s, &self.source, false, Some(&self.version))
                .await?;
            t
        };
        if !track.playable {
            return Err(stale());
        }
        Ok(track)
    }
    fn valid(&self) -> bool {
        self.issued.elapsed() < Duration::from_secs(120)
    }
}

pub(super) async fn handoff(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    ApiJson(req): ApiJson<Action>,
) -> ApiResult<Value> {
    let lock = || m.offers.lock().unwrap_or_else(|e| e.into_inner());
    let get = |code: &str| {
        lock()
            .get(code)
            .filter(|o| o.valid())
            .cloned()
            .ok_or_else(stale)
    };
    let answer = match req {
        Action::Offer {
            source,
            id,
            version,
            position,
            rate,
        } => {
            if source.len() > 64
                || id.len() > 256
                || version.len() > 128
                || !(0.0..=604800.).contains(&position)
                || !(0.0..=2.).contains(&rate)
            {
                return Err(bad("无效的播放进度").into());
            }
            let ticket = Uuid::new_v4().simple().to_string();
            let offer = Offer {
                source,
                id,
                version,
                position,
                rate,
                issued: Instant::now(),
                ticket: ticket.clone(),
                receipt: None,
                done: false,
            };
            offer.track(&m, &state.service).await?;
            let mut pending = lock();
            pending.retain(|_, o| o.valid());
            if pending.len() >= 32 {
                return Err(bad("等待接收的歌曲太多，请稍后重试").into());
            }
            let code = Uuid::new_v4().simple().to_string()[0..10].to_uppercase();
            if pending.contains_key(&code) {
                return Err(stale().into());
            }
            pending.insert(code.clone(), offer);
            json!({"code":code,"ticket":ticket})
        }
        Action::Receive { code } => {
            let code = code.to_uppercase();
            let offer = get(&code)?;
            if offer.receipt.is_some() {
                return Err(stale().into());
            }
            let track = offer.track(&m, &state.service).await?;
            let receipt = Uuid::new_v4().simple().to_string();
            let mut pending = lock();
            let item = pending
                .get_mut(&code)
                .filter(|o| o.valid() && o.ticket == offer.ticket && o.receipt.is_none())
                .ok_or_else(stale)?;
            item.receipt = Some(receipt.clone());
            let mut position = item.position + item.rate * item.issued.elapsed().as_secs_f64();
            if track.song.duration > 0. {
                position = position.min((track.song.duration - 0.5).max(0.))
            }
            json!({"track":track,"position":position,"receipt":receipt})
        }
        Action::Confirm { code, receipt } => {
            let mut pending = lock();
            let item = pending
                .get_mut(&code)
                .filter(|o| o.valid() && o.receipt.as_deref() == Some(&receipt) && !o.done)
                .ok_or_else(stale)?;
            item.done = true;
            json!({"done":true})
        }
        Action::Status { code, ticket } => {
            let offer = get(&code)?;
            if ticket != offer.ticket {
                return Err(stale().into());
            }
            json!({"done":offer.done})
        }
        Action::Cancel { code, ticket } => {
            let mut pending = lock();
            if pending.get(&code).is_some_and(|o| o.ticket == ticket) {
                pending.remove(&code);
            }
            json!({"removed":true})
        }
    };
    Ok(Json(answer))
}
