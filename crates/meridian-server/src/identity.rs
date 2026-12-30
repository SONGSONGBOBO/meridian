//! Public identifiers only. Credentials and the per-runtime workspace guard
//! have separate lifetimes and must never be used for discovery.
use meridian_core::{models::now_ms, AppService, CoreError};
use uuid::Uuid;

pub(crate) struct Identity {
    pub server_id: Uuid,
    pub root_id: String,
}

pub(crate) async fn load(service: &AppService) -> Result<Identity, CoreError> {
    // The private database is shared by all listeners and roots. active_root
    // is a connection-local table scoped to this service's canonical root.
    const SELECT: &str = "SELECT value, (SELECT id FROM active_root)
                         FROM settings WHERE key = 'server_id'";
    let pool = service.pool();
    let (id, root_id): (String, String) = match sqlx::query_as(SELECT).fetch_optional(pool).await? {
        Some(row) => row,
        None => {
            // Concurrent first requests must all use the winning insert.
            sqlx::query(
                "INSERT INTO settings(key, value, updated_at) VALUES('server_id', ?, ?)
                 ON CONFLICT(key) DO NOTHING",
            )
            .bind(Uuid::new_v4().simple().to_string())
            .bind(now_ms())
            .execute(pool)
            .await?;
            sqlx::query_as(SELECT).fetch_one(pool).await?
        }
    };
    let server_id = Uuid::parse_str(&id)
        .ok()
        .filter(|id| id.get_version_num() == 4)
        .ok_or_else(|| std::io::Error::other("Invalid Meridian server identity"))?;
    Ok(Identity { server_id, root_id })
}
