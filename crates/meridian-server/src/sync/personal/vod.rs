//! Optional, local-only index of VOD catalogue links. It never contains a
//! personal progress record or crosses the group transport. The VOD handler
//! still validates every referenced source against the actual requesting device.
use super::{contract::hex_id, Actor, DESKTOP};
use crate::{error::ApiError, http::AppState};
use axum::{extract::FromRequestParts, http::request::Parts};
use meridian_core::{models::now_ms, AppService, CoreError};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;

pub(crate) struct Index(Option<Owner>);
struct Owner {
    svc: AppService,
    device: String,
    token: Option<zeroize::Zeroizing<String>>,
    binding: String,
}

fn forbidden() -> CoreError {
    CoreError::forbidden("个人同步授权已变化，请重新确认绑定")
}

impl FromRequestParts<AppState> for Index {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        let Some(value) = parts.headers.get("x-meridian-personal") else {
            return Ok(Self(None));
        };
        let binding = value
            .to_str()
            .ok()
            .filter(|v| hex_id(v, 32))
            .ok_or_else(forbidden)?;
        let (device, token) =
            match Actor::identify(parts, state, state.auth.share_devices.is_none()) {
                Ok(Actor::Desktop(_)) => (DESKTOP.to_string(), None),
                Ok(Actor::Device { id, token }) => (id, Some(token)),
                _ => return Err(forbidden().into()),
            };
        let owner = Owner {
            svc: state.service.clone(),
            device,
            token,
            binding: binding.to_owned(),
        };
        let mut conn = owner.svc.pool().acquire().await.map_err(CoreError::from)?;
        owner.profile(&mut conn).await?;
        Ok(Self(Some(owner)))
    }
}

impl Owner {
    async fn profile(&self, conn: &mut SqliteConnection) -> Result<String, CoreError> {
        super::store::verify_device(conn, &self.device, self.token.as_ref().map(|t| t.as_str()))
            .await
            .map_err(|_| forbidden())?;
        sqlx::query_scalar(
            "SELECT profile FROM sync_personal_bindings
            WHERE root_id=(SELECT id FROM active_root) AND device=? AND id=?",
        )
        .bind(&self.device)
        .bind(&self.binding)
        .fetch_optional(conn)
        .await
        .map_err(|_| forbidden())?
        .ok_or_else(forbidden)
    }
}

fn key(uid: &str) -> String {
    hex::encode(Sha256::digest(format!("vod\n{uid}")))
}

impl Index {
    pub(crate) fn active(&self) -> bool {
        self.0.is_some()
    }

    pub(crate) async fn read(&self, uid: Option<&str>) -> Result<Vec<String>, CoreError> {
        let owner = self.0.as_ref().ok_or_else(forbidden)?;
        let mut tx = owner.svc.pool().begin().await?;
        let profile = owner.profile(&mut tx).await?;
        let rows = sqlx::query_scalar("SELECT c.metadata FROM sync_personal_vod c
            WHERE c.root_id=(SELECT id FROM active_root) AND c.profile=?
            AND (? IS NULL OR c.item_key=?) AND EXISTS(
                SELECT 1 FROM sync_personal_items i WHERE i.root_id=c.root_id AND i.profile=c.profile
                AND i.item_key=c.item_key AND i.value IS NOT NULL AND
                (i.kind IN ('follow','episode') OR (i.kind IN ('favorite','history') AND json_extract(i.value,'$.media')='vod')))
            ORDER BY c.touched_at DESC")
            .bind(profile).bind(uid).bind(uid.map(key)).fetch_all(&mut *tx).await?;
        tx.commit().await?;
        Ok(rows)
    }

    pub(crate) async fn remember(&self, uid: &str, metadata: String) -> Result<(), CoreError> {
        if !hex_id(uid, 64) || metadata.len() > 128 * 1024 {
            return Err(forbidden());
        }
        let owner = self.0.as_ref().ok_or_else(forbidden)?;
        let mut tx = owner.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        let profile = owner.profile(&mut tx).await?;
        sqlx::query(
            "INSERT INTO sync_personal_vod(root_id,profile,item_key,metadata,touched_at)
            VALUES((SELECT id FROM active_root),?,?,?,?)
            ON CONFLICT(root_id,profile,item_key) DO UPDATE SET
              metadata=excluded.metadata,touched_at=excluded.touched_at",
        )
        .bind(&profile)
        .bind(key(uid))
        .bind(metadata)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
        // A device cannot turn the catalogue index into unlimited storage.
        sqlx::query(
            "DELETE FROM sync_personal_vod WHERE rowid IN (SELECT rowid FROM sync_personal_vod
            WHERE root_id=(SELECT id FROM active_root) AND profile=?
            ORDER BY touched_at DESC,rowid DESC LIMIT -1 OFFSET 500)",
        )
        .bind(profile)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }
}
