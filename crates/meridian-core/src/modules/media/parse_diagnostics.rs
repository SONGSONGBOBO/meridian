//! Classification is shared by fallback selection, retry policy and diagnostics.
use crate::{models::ParseAttempt, AppService, CoreError};
use sqlx::Row;

pub(super) fn classify(message: &str) -> &'static str {
    let lower = message.to_lowercase();
    let any = |patterns: &[&str]| patterns.iter().any(|s| lower.contains(s));
    if any(&[
        "phantomjs not found",
        "no supported javascript runtime",
        "no javascript runtime",
        "ffmpeg not found",
        "ffprobe not found",
        "missing dependency",
        "no module named",
        "无法启动",
        "未找到可用的解析引擎",
    ]) {
        "missing_dependency"
    } else if any(&[
        "http error 429",
        "http 429",
        "status code 429",
        "too many requests",
        "rate limit",
        "请求过于频繁",
    ]) {
        "rate_limited"
    } else if any(&[
        "sign in",
        "log in",
        "login required",
        "authentication required",
        "requires authentication",
        "http error 401",
        "private video",
        "members-only",
        "需要登录",
    ]) {
        "authentication_required"
    } else if any(&[
        "could not resolve",
        "getaddrinfo",
        "name or service not known",
        "name resolution",
        "no such host",
        "curl: (6)",
        "curl: (5)",
        "dns lookup",
    ]) {
        "dns_error"
    } else if any(&["curl: (28)", "timed out", "timeout", "time out", "连接超时"]) {
        "network_timeout"
    } else if any(&[
        "failed to connect",
        "connection refused",
        "connection reset",
        "connection aborted",
        "connection closed",
        "network is unreachable",
        "remote end closed",
        "proxy error",
        "proxyerror",
        "curl: (7)",
        "curl: (56)",
        "http error 502",
        "http error 503",
        "http error 504",
    ]) {
        "connection_failed"
    } else if any(&[
        "unsupported url",
        "not a valid url",
        "does not support this url",
        "no suitable extractor",
        "不支持播放列表",
        "暂不支持进入单文件",
    ]) {
        "unsupported_url"
    } else if any(&[
        "video unavailable",
        "media unavailable",
        "not available",
        "has been removed",
        "has been deleted",
        "http error 404",
        "http error 410",
        "已下架",
    ]) {
        "media_unavailable"
    } else {
        "extractor_error"
    }
}

pub(super) fn retryable(kind: &str) -> bool {
    matches!(
        kind,
        "network_timeout" | "dns_error" | "connection_failed" | "rate_limited"
    )
}

impl AppService {
    pub async fn parse_attempts(&self, id: &str) -> Result<Vec<ParseAttempt>, CoreError> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM parse_items WHERE id=?)")
                .bind(id)
                .fetch_one(&self.inner.pool)
                .await?;
        if !exists {
            return Err(CoreError::not_found("解析记录不存在"));
        }
        let rows=sqlx::query("SELECT id,queue_seq,attempt,engine,version,status,error_kind,error,started_at,finished_at
            FROM parse_attempts WHERE parse_id=? ORDER BY id DESC")
            .bind(id).fetch_all(&self.inner.pool).await?;
        rows.into_iter()
            .map(|row| {
                Ok(ParseAttempt {
                    id: row.try_get("id")?,
                    queue_seq: row.try_get("queue_seq")?,
                    attempt: row.try_get("attempt")?,
                    engine: row.try_get("engine")?,
                    version: row.try_get("version")?,
                    status: row.try_get("status")?,
                    error_kind: row.try_get("error_kind")?,
                    error: row.try_get("error")?,
                    started_at: row.try_get("started_at")?,
                    finished_at: row.try_get("finished_at")?,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classifies_retryable_and_terminal_errors() {
        for (message, kind, retry) in [
            (
                "Unable to download webpage: curl: (28) Connection timed out",
                "network_timeout",
                true,
            ),
            ("Could not resolve host: example.org", "dns_error", true),
            ("connection refused", "connection_failed", true),
            ("HTTP Error 429: Too Many Requests", "rate_limited", true),
            (
                "PhantomJS not found, Please download it",
                "missing_dependency",
                false,
            ),
            ("Sign in to confirm", "authentication_required", false),
            ("Unsupported URL", "unsupported_url", false),
            ("video unavailable", "media_unavailable", false),
            ("invalid JSON", "extractor_error", false),
        ] {
            assert_eq!(classify(message), kind);
            assert_eq!(retryable(kind), retry);
        }
    }
}
