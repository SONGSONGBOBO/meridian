//! Cross-module media service methods: overview and recent activity.

use crate::error::CoreError;
use crate::models::*;
use crate::service::AppService;
use sqlx::Row;
use std::collections::HashMap;

impl AppService {
    async fn count(&self, sql: &str) -> Result<u32, CoreError> {
        let value: i64 = sqlx::query_scalar(sql).fetch_one(&self.inner.pool).await?;
        Ok(value.max(0) as u32)
    }

    pub async fn overview(&self) -> Result<Overview, CoreError> {
        let mut top_level_files = 0u32;
        let mut top_level_dirs = 0u32;
        if let Ok(mut reader) = tokio::fs::read_dir(&self.inner.root).await {
            while let Ok(Some(entry)) = reader.next_entry().await {
                match entry.file_type().await {
                    Ok(t) if t.is_dir() => top_level_dirs += 1,
                    Ok(t) if t.is_file() => top_level_files += 1,
                    _ => {}
                }
            }
        }
        let share = ShareSummary {
            root_name: self
                .inner
                .root
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("share")
                .to_string(),
            top_level_files,
            top_level_dirs,
        };
        let counts = OverviewCounts {
            parsing: self
                .count("SELECT COUNT(*) FROM parse_items WHERE archived_at IS NULL AND status = 'parsing'")
                .await?,
            queued_parse: self
                .count("SELECT COUNT(*) FROM parse_items WHERE archived_at IS NULL AND status IN ('queued','retry_wait')")
                .await?,
            ready_parse: self
                .count("SELECT COUNT(*) FROM parse_items WHERE archived_at IS NULL AND status = 'ready'")
                .await?,
            active_downloads: self
                .count("SELECT COUNT(*) FROM download_jobs WHERE transfer_root=(SELECT id FROM active_root) AND status IN ('downloading','processing','verifying','resuming','pausing')")
                .await?,
            queued_downloads: self
                .count("SELECT COUNT(*) FROM download_jobs WHERE transfer_root=(SELECT id FROM active_root) AND status = 'queued'")
                .await?,
            videos: self.count("SELECT COUNT(*) FROM videos").await?,
            tags: self.count("SELECT COUNT(*) FROM tags").await?,
            history_parses: self.count("SELECT COUNT(*) FROM parse_items WHERE archived_at IS NOT NULL").await?,
            history_downloads: self.count("SELECT COUNT(*) FROM download_history").await?,
        };
        let completed_row = sqlx::query(
            "SELECT COUNT(*) AS count, COALESCE(SUM(file_size), 0) AS bytes \
             FROM download_history WHERE status = 'done'",
        )
        .fetch_one(&self.inner.pool)
        .await?;
        let completed_downloads = completed_row.try_get::<i64, _>("count")?.max(0) as u32;
        let completed_bytes = completed_row.try_get::<i64, _>("bytes")?.max(0) as u64;
        let recent_downloads = self.download_history(5).await?.items;
        let recent_ready = self
            .list_parse_items()
            .await?
            .items
            .into_iter()
            .filter(|i| i.status == "ready")
            .take(3)
            .collect();
        let weekly = self.weekly_activity().await?;
        Ok(Overview {
            share,
            counts,
            completed_downloads,
            completed_bytes,
            recent_downloads,
            recent_ready,
            weekly,
        })
    }

    async fn weekly_activity(&self) -> Result<Vec<ActivityDay>, CoreError> {
        use chrono::{DateTime, Duration as ChronoDuration, Local, TimeZone};
        let now = Local::now();
        let today = now.date_naive();
        let first_day = today - ChronoDuration::days(6);
        let start_naive = first_day.and_hms_opt(0, 0, 0).unwrap_or_default();
        let start_ms = Local
            .from_local_datetime(&start_naive)
            .earliest()
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0);
        let rows =
            sqlx::query("SELECT status, archived_at FROM download_history WHERE archived_at >= ?")
                .bind(start_ms)
                .fetch_all(&self.inner.pool)
                .await?;
        let mut map: HashMap<String, ActivityDay> = HashMap::new();
        for offset in 0..7 {
            let day = first_day + ChronoDuration::days(offset as i64);
            let date = day.format("%Y-%m-%d").to_string();
            map.insert(
                date.clone(),
                ActivityDay {
                    date,
                    done: 0,
                    failed: 0,
                    canceled: 0,
                },
            );
        }
        for row in rows {
            let status: String = row.try_get("status")?;
            let archived_at: i64 = row.try_get("archived_at")?;
            let Some(dt) = DateTime::from_timestamp_millis(archived_at) else {
                continue;
            };
            let date = dt
                .with_timezone(&Local)
                .date_naive()
                .format("%Y-%m-%d")
                .to_string();
            if let Some(day) = map.get_mut(&date) {
                match status.as_str() {
                    "done" => day.done += 1,
                    "canceled" => day.canceled += 1,
                    _ => day.failed += 1,
                }
            }
        }
        let mut days: Vec<ActivityDay> = map.into_values().collect();
        days.sort_by(|a, b| a.date.cmp(&b.date));
        Ok(days)
    }
}
