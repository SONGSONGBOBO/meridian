mod protocol;

#[cfg(test)]
mod tests;

use futures_util::StreamExt;
use meridian_core::CoreError;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use protocol::{
    build_request_payload, parse_decision_response, validate_request, ENDPOINT, MAX_RESPONSE_BYTES,
};

const MIN_INTERVAL_MS: u64 = 2_000;
const RATE_WINDOW_MS: u64 = 60_000;
const MAX_PER_WINDOW: usize = 10;

fn api_key_from(primary: Option<String>, fallback: Option<String>) -> Option<String> {
    [primary, fallback]
        .into_iter()
        .flatten()
        .map(|value| value.trim().to_string())
        .find(|value| !value.is_empty())
}

fn api_key_from_env() -> Option<String> {
    api_key_from(
        std::env::var("MERIDIAN_OPENCODE_API_KEY").ok(),
        std::env::var("OPENCODE_API_KEY").ok(),
    )
}

pub(super) fn configured() -> bool {
    api_key_from_env().is_some()
}

#[derive(Default)]
struct RateLimiter {
    last_call: Option<Instant>,
    window_start: Option<Instant>,
    window_count: usize,
}

impl RateLimiter {
    fn check_and_record(&mut self, now: Instant) -> Result<(), u64> {
        if let Some(last_call) = self.last_call {
            let elapsed = now.saturating_duration_since(last_call).as_millis() as u64;
            if elapsed < MIN_INTERVAL_MS {
                return Err(MIN_INTERVAL_MS.saturating_sub(elapsed).max(1));
            }
        }
        let window = Duration::from_millis(RATE_WINDOW_MS);
        let in_active_window = self
            .window_start
            .map(|start| now.saturating_duration_since(start) < window)
            .unwrap_or(false);
        if !in_active_window {
            self.window_start = Some(now);
            self.window_count = 0;
        }
        if self.window_count >= MAX_PER_WINDOW {
            let start = self.window_start.unwrap_or(now);
            let elapsed = now.saturating_duration_since(start).as_millis() as u64;
            return Err(RATE_WINDOW_MS.saturating_sub(elapsed).max(1));
        }
        self.window_count += 1;
        self.last_call = Some(now);
        Ok(())
    }
}

#[derive(Clone, Default)]
pub(crate) struct Jev {
    limiter: Arc<Mutex<RateLimiter>>,
}

fn build_http_client() -> Result<reqwest::Client, CoreError> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
        .user_agent(concat!("Meridian/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| CoreError::ToolUnavailable("无法初始化 Jev HTTP 客户端".to_string()))
}

fn request_error(error: reqwest::Error) -> CoreError {
    if error.is_timeout() {
        CoreError::ToolUnavailable("Jev 请求超时，未自动重试".to_string())
    } else if error.is_connect() {
        CoreError::ToolUnavailable("无法连接 Jev 服务，请检查本机网络".to_string())
    } else {
        CoreError::ToolUnavailable("Jev 请求失败，未自动重试".to_string())
    }
}

fn status_error(status: reqwest::StatusCode) -> CoreError {
    let message = match status.as_u16() {
        400 => "Jev 拒绝了请求格式",
        401 | 403 => "Jev 密钥无效或无权访问该模型",
        402 => "OpenCode 账户余额不足",
        404 => "Jev 模型不可用",
        410 => "Jev 模型已弃用",
        429 => "Jev 请求过于频繁，请稍后由用户再次确认",
        500..=599 => "Jev 服务暂时不可用",
        300..=399 => "Jev 服务返回重定向，已按禁止重定向策略拒绝",
        _ => "Jev 请求失败",
    };
    CoreError::ToolUnavailable(format!("{message}（HTTP {}）", status.as_u16()))
}

async fn read_limited_body(response: reqwest::Response) -> Result<Vec<u8>, CoreError> {
    if response
        .content_length()
        .is_some_and(|length| length as usize > MAX_RESPONSE_BYTES)
    {
        return Err(CoreError::ToolUnavailable(
            "Jev 响应超过大小限制".to_string(),
        ));
    }
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(request_error)?;
        if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err(CoreError::ToolUnavailable(
                "Jev 响应超过大小限制".to_string(),
            ));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

async fn send_request_to(
    client: &reqwest::Client,
    endpoint: &str,
    api_key: &str,
    request_body: &Value,
) -> Result<Vec<u8>, CoreError> {
    let response = client
        .post(endpoint)
        .bearer_auth(api_key)
        .header(reqwest::header::ACCEPT, "application/json")
        .json(request_body)
        .send()
        .await
        .map_err(request_error)?;
    let status = response.status();
    if !status.is_success() {
        return Err(status_error(status));
    }
    read_limited_body(response).await
}

impl Jev {
    pub(super) async fn decide(&self, body: Value) -> Result<Value, CoreError> {
        let (facts, candidates) = validate_request(&body)?;
        let Some(api_key) = api_key_from_env() else {
            return Err(CoreError::ToolUnavailable(
                "未配置 MERIDIAN_OPENCODE_API_KEY 或 OPENCODE_API_KEY；当前可使用本地模拟预览，不会调用外部服务"
                    .to_string(),
            ));
        };
        let prepared = build_request_payload(&facts, &candidates)?;
        {
            let mut limiter = self.limiter.lock().map_err(|_| {
                CoreError::ToolUnavailable("Jev 限频状态不可用，请稍后重试".to_string())
            })?;
            limiter
                .check_and_record(Instant::now())
                .map_err(|retry_after_ms| {
                    CoreError::ToolUnavailable(format!(
                        "Jev 调用限频中，请在约 {} 秒后由用户再次明确确认",
                        retry_after_ms.div_ceil(1_000).max(1)
                    ))
                })?;
        }
        let client = build_http_client()?;
        let bytes = send_request_to(&client, ENDPOINT, &api_key, &prepared.request_body).await?;
        let decision = parse_decision_response(&bytes, &prepared.allowed_ids)?;
        Ok(serde_json::to_value(decision)?)
    }
}
