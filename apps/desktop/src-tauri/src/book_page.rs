//! One status contract for inline navigation, the account window and
//! explicit selection. Untrusted pages cannot send an arbitrary error or URL.
use serde::{Deserialize, Serialize};
use tauri::{Url, Webview};

const PROBE: &str = concat!(
    "(() => { const chapterReady = ",
    include_str!("book_print_ready.js"),
    "\nconst statusOf = ",
    include_str!("book_page_status.js"),
    "\nreturn statusOf(chapterReady); })()"
);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum PageState {
    Ready,
    Loading,
    Login,
    Verify,
    Denied,
    Limited,
    Failed,
    Incomplete,
}

impl PageState {
    pub(super) fn ready(self) -> bool {
        self == Self::Ready
    }
    pub(super) fn check(self) -> Result<(), String> {
        let message = match self {
            Self::Ready => return Ok(()),
            Self::Loading => "原站页面尚未加载完成，请等待后重新检查",
            Self::Login => "原站要求登录，请在原站确认账号状态",
            Self::Verify => "请在原站完成验证后重新检查",
            Self::Denied => "原站拒绝了阅读窗口的访问（HTTP 403），未确认页面内容",
            Self::Limited => "原站暂时限制访问频率（HTTP 429），请稍后再试",
            Self::Failed => "原站页面不可用，未确认页面内容",
            Self::Incomplete => "页面未完整显示，请核对原站页面或选择已有版本",
        };
        Err(message.into())
    }
}

fn parse(payload: &str) -> PageState {
    if payload.len() > 64 {
        return PageState::Failed;
    }
    serde_json::from_str(payload).unwrap_or(PageState::Failed)
}

pub(super) async fn inspect(view: &Webview, at: &Url) -> Result<PageState, String> {
    if !matches!(
        super::known_host(at),
        Some("fanqienovel.com" | "chun18.com")
    ) {
        return Err("当前页面不属于这个原站".into());
    }
    let same = || view.url().is_ok_and(|u| u == *at);
    if !same() {
        return Err("原站页面已变化，请重新确认".into());
    }
    let state = parse(&super::inspect_webview(view, PROBE).await?);
    if !same() {
        return Err("原站页面已变化，请重新确认".into());
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn status_only_trusts_the_exact_success_token() {
        assert!(parse(r#""ready""#).ready());
        for input in [
            r#""denied""#,
            r#""verify""#,
            r#""limited""#,
            r#""login""#,
            r#""incomplete""#,
            "true",
            "null",
            r#"{"ready":true}"#,
            r#""unknown""#,
        ] {
            let state = parse(input);
            assert!(!state.ready());
            assert!(state.check().is_err());
        }
        assert!(parse(r#""denied""#).check().unwrap_err().contains("403"));
        assert!(!parse(r#""denied""#).check().unwrap_err().contains("登录"));
        assert_eq!(parse(&"x".repeat(100)), PageState::Failed);
    }
}
