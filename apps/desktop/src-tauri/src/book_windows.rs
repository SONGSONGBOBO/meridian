//! Trusted UI opens a dedicated website profile. The renderer never receives
//! app credentials, injected login code or access to any Meridian command.
use super::{groups::require_main, DesktopState};
use meridian_core::AppService;
use tauri::{
    webview::NewWindowResponse, AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use uuid::Uuid;
#[cfg(windows)]
#[path = "site_pdf.rs"]
mod site_pdf;

pub(super) const PREFIX: &str = "book-website-";
#[path = "book_epub.rs"]
pub(super) mod epub;
#[path = "book_page.rs"]
mod page;
#[path = "book_panel.rs"]
pub(super) mod panel;

fn known_host(u: &Url) -> Option<&'static str> {
    if u.scheme() != "https"
        || u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
    {
        return None;
    }
    match u.domain()? {
        "fanqienovel.com" => Some("fanqienovel.com"),
        "www.qimao.com" => Some("www.qimao.com"),
        "chun18.com" => Some("chun18.com"),
        "openlibrary.org" => Some("openlibrary.org"),
        _ => None,
    }
}

fn profile(id: Uuid, slot: u8) -> Result<[u8; 16], String> {
    if !(1..=3).contains(&slot) {
        return Err("请选择有效的账号空间".into());
    }
    let mut bytes = *id.as_bytes();
    // Use the UUID variant bits to distinguish slots without collapsing
    // distinct source ids. The source id is a server-generated UUID v4.
    bytes[8] = (bytes[8] & 0x3f) | ((slot - 1) << 6);
    Ok(bytes)
}

pub(super) fn close_all(app: &AppHandle) {
    panel::close_panels(app);
    for (label, window) in app.webview_windows() {
        if label.starts_with(PREFIX) {
            let _ = window.destroy();
        }
    }
}

#[tauri::command]
pub(super) async fn book_website(
    window: WebviewWindow,
    state: State<'_, DesktopState>,
    source: String,
    slot: u8,
    action: String,
    address: Option<String>,
) -> Result<(), String> {
    require_main(&window)?;
    let _switch = state.switch_lock.lock().await;
    let service = state
        .service
        .lock()
        .map_err(|_| "服务暂不可用")?
        .clone()
        .ok_or("书架尚未就绪")?;
    let id = Uuid::parse_str(&source).map_err(|_| "书源 ID 无效")?;
    let identifier = profile(id, slot)?;
    let label = format!("{PREFIX}{}-{slot}", id.simple());
    let app = window.app_handle().clone();
    let (address_base, enabled) = service
        .book_site_origin(&source)
        .await
        .map_err(|_| "书源不存在")?;
    let origin = Url::parse(&address_base).map_err(|_| "书源地址无效")?;
    let host = known_host(&origin).ok_or("请在系统浏览器访问该站点")?;
    if !cfg!(any(windows, target_os = "macos")) {
        return Err("此系统请使用浏览器的独立个人资料".into());
    }
    if action == "browser" {
        if !enabled {
            return Err("请先启用书源".into());
        }
        let raw = address.filter(|s| s.len() <= 4096).ok_or("请指定网址")?;
        let url = browser_address(&raw, host).ok_or("只可打开本站公开作品、章节或搜索地址")?;
        #[cfg(windows)]
        let opener = "explorer.exe";
        #[cfg(target_os = "macos")]
        let opener = "/usr/bin/open";
        #[cfg(not(any(windows, target_os = "macos")))]
        let opener = "xdg-open";
        std::process::Command::new(opener)
            .arg(url.as_str())
            .spawn()
            .map_err(|_| "系统浏览器无法打开，请手动复制网址")?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    if std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .and_then(|r| String::from_utf8(r.stdout).ok())
        .and_then(|s| s.split('.').next()?.parse::<u32>().ok())
        .unwrap_or_default()
        < 14
    {
        return Err("独立账号空间需 macOS 14 或更新版本".into());
    }
    let existing = app.get_webview_window(&label);
    if action == "close" {
        if let Some(view) = existing {
            view.destroy().map_err(|_| "原站窗口无法关闭")?;
        }
        return Ok(());
    }
    let clear = action == "clear";
    let target = if clear {
        Url::parse("about:blank").map_err(|_| "无法创建清理窗口")?
    } else {
        if action != "open" || !enabled {
            return Err("请先启用书源".into());
        }
        let input = address.filter(|u| u.len() <= 4096).ok_or("请指定网址")?;
        let target = Url::parse(&input).map_err(|_| "站点链接无效")?;
        if known_host(&target) != Some(host) {
            return Err("只允许打开当前书源的 HTTPS 页面".into());
        }
        target
    };
    if !clear {
        if let Some(view) = existing.as_ref() {
            view.navigate(target).map_err(|_| "无法打开网页")?;
            let _ = view.unminimize();
            return view.set_focus().map_err(|_| "无法激活原站窗口".into());
        }
    }
    let view = if let Some(view) = existing {
        view
    } else {
        let title = format!("{host} · 账号空间 {slot}");
        let links = app.clone();
        let owner = label.clone();
        let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(target))
            .title(title)
            .inner_size(1040.0, 820.0)
            .min_inner_size(360.0, 460.0)
            .visible(!clear)
            .focused(!clear)
            .profile_identifier(identifier)
            .on_navigation(move |url| {
                (clear && url.as_str() == "about:blank")
                    || (!clear && known_host(url) == Some(host))
            })
            .on_page_load(move |view, page| {
                // A signal only. No reading history, addresses, search terms or
                // profile contents are sent to the renderer. An active user-
                // initiated search can then request the current public address.
                if !clear
                    && page.event() == tauri::webview::PageLoadEvent::Finished
                    && work_page(page.url(), host).is_some()
                {
                    let at = page.url().clone();
                    tauri::async_runtime::spawn(async move {
                        if page::inspect(view.as_ref(), &at)
                            .await
                            .is_ok_and(page::PageState::ready)
                        {
                            let _ = view.emit_to("main", "book-site-work", view.label());
                        }
                    });
                }
            })
            .on_new_window(move |url, _| {
                // Reader links often open a new tab. Stay inside the same
                // unprivileged, site-scoped window, including its selected profile.
                if !clear && known_host(&url) == Some(host) {
                    if let Some(existing) = links.get_webview_window(&owner) {
                        tauri::async_runtime::spawn(async move {
                            let _ = existing.navigate(url);
                        });
                    }
                }
                NewWindowResponse::Deny
            })
            .on_download(|_, _| false);
        #[cfg(windows)]
        let builder = if !clear && matches!(host, "fanqienovel.com" | "chun18.com") {
            let menu_id = format!("return-{label}");
            let menu = tauri::menu::MenuBuilder::new(&app)
                .text(&menu_id, "返回书架  ·  带回作品 / 保存当前章")
                .build()
                .map_err(|_| "无法创建原站阅读菜单")?;
            builder.menu(menu).on_menu_event(move |view, event| {
                if event.id().as_ref() == menu_id.as_str() {
                    if let Some(main) = view.get_webview_window("main") {
                        let _ = main.unminimize();
                        let _ = main.set_focus();
                    }
                }
            })
        } else {
            builder
        };
        // A separate WebView2 data directory also isolates older runtimes
        // which may ignore the named profile option.
        #[cfg(windows)]
        let builder =
            builder.data_directory(state.data_dir.join("book-site-profiles").join(&label));
        builder
            .build()
            .map_err(|_| "无法打开隔离窗口，请尝试系统浏览器")?
    };
    if clear {
        let result = view.clear_all_browsing_data();
        let _ = view.destroy();
        result.map_err(|_| "无法清除该原站的浏览数据")?;
    }
    Ok(())
}
fn active_service(state: &DesktopState) -> Result<AppService, String> {
    state
        .service
        .lock()
        .map_err(|_| "服务暂不可用")?
        .clone()
        .ok_or_else(|| "书架尚未就绪".into())
}

async fn active_page(
    app: &AppHandle,
    service: &AppService,
    source: &str,
    slot: u8,
) -> Result<(WebviewWindow, String), String> {
    let id = Uuid::parse_str(source).map_err(|_| "书源 ID 无效")?;
    profile(id, slot)?;
    let (home, enabled) = service
        .book_site_origin(source)
        .await
        .map_err(|_| "书源不存在")?;
    let home = Url::parse(&home).map_err(|_| "书源地址无效")?;
    let host = known_host(&home).ok_or("不支持此站点")?;
    if !enabled {
        return Err("书源已停用".into());
    }
    let view = app
        .get_webview_window(&format!("{PREFIX}{}-{slot}", id.simple()))
        .ok_or("请先打开原站窗口，选择书籍或章节")?;
    let url = view.url().map_err(|_| "原站页面尚未就绪")?;
    if known_host(&url) != Some(host) {
        return Err("原站页面不匹配".into());
    }
    let address = AppService::canonical_site_location(url.as_str())
        .ok_or("请在原站窗口打开一本书的详情或章节，再带回书架")?;
    Ok((view, address))
}

fn search_page(url: &Url, host: &str) -> bool {
    if known_host(url) != Some(host) {
        return false;
    }
    let path = url.path().trim_end_matches('/');
    match host {
        "chun18.com" => path == "/search",
        "fanqienovel.com" => path
            .strip_prefix("/search/")
            .is_some_and(|q| !q.is_empty() && !q.contains('/')),
        _ => false,
    }
}

// This path is only used on an explicit "open in system browser" click.
// Never forward the profile, redirects, tracking parameters or login URLs.
fn browser_address(raw: &str, host: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    if known_host(&url) != Some(host)
        || url.fragment().is_some()
        || !matches!(host, "fanqienovel.com" | "chun18.com")
    {
        return None;
    }
    if search_page(&url, host) {
        let valid = match host {
            "fanqienovel.com" => url.query().is_none(),
            "chun18.com" => {
                let mut fields = url.query_pairs();
                fields.next().is_some_and(|(k, v)| {
                    k == "keyword" && !v.trim().is_empty() && !v.chars().any(char::is_control)
                }) && fields.next().is_none()
            }
            _ => false,
        };
        return valid.then_some(url);
    }
    (AppService::canonical_site_location(raw).as_deref() == Some(raw)).then_some(url)
}

fn work_page(url: &Url, host: &str) -> Option<String> {
    if known_host(url) != Some(host) {
        return None;
    }
    let path = url.path().trim_end_matches('/');
    let is_work = match host {
        "fanqienovel.com" => path.starts_with("/page/") && path.split('/').count() == 3,
        "chun18.com" => path.starts_with("/book/") && path.split('/').count() == 4,
        _ => false,
    };
    if !is_work {
        return None;
    }
    AppService::canonical_site_location(url.as_str())
}

fn visible_results(payload: &str, host: &str) -> Result<Vec<(String, String)>, String> {
    match payload {
        r#""empty""# => {
            return Err(
                "原站本次显示 0 项。可在原站重试、换用短书名或作者名，也可以直接粘贴作品链接。"
                    .into(),
            )
        }
        r#""pending""# => return Err("原站正在加载，请等待搜索结果显示后再带回。".into()),
        r#""cards""# => {
            return Err(
                "此页用卡片展示结果。请在原站点击书名，或打开作品后点「带回当前作品」。".into(),
            )
        }
        _ => {}
    }
    if payload.len() > 64 * 1024 {
        return Err("当前结果过多，请先缩小搜索范围".into());
    }
    let rows: Vec<(String, String)> =
        serde_json::from_str(payload).map_err(|_| "无法读取当前结果")?;
    let mut seen = std::collections::HashSet::new();
    Ok(rows
        .into_iter()
        .take(60)
        .filter_map(|(raw, title)| {
            let url = Url::parse(&raw).ok()?;
            let canonical = work_page(&url, host)?;
            if canonical != raw || !seen.insert(canonical.clone()) {
                return None;
            }
            let name = title
                .trim()
                .chars()
                .filter(|c| !c.is_control())
                .take(120)
                .collect::<String>();
            Some((
                canonical,
                if name.chars().any(|c| ('\u{e000}'..='\u{f8ff}').contains(&c)) {
                    String::new()
                } else {
                    name
                },
            ))
        })
        .collect())
}

// Only fixed application-owned probes, never selectors/scripts from a source.
async fn inspect_page(view: &WebviewWindow, script: &'static str) -> Result<String, String> {
    inspect_webview(view.as_ref(), script).await
}
async fn inspect_webview(view: &tauri::Webview, script: &str) -> Result<String, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let sender = std::sync::Mutex::new(Some(tx));
    view.eval_with_callback(script, move |value| {
        if let Ok(mut guard) = sender.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(value);
            }
        }
    })
    .map_err(|_| "无法确认原站页面状态")?;
    let value = tokio::time::timeout(std::time::Duration::from_secs(4), rx)
        .await
        .map_err(|_| "原站页面尚未就绪")?
        .map_err(|_| "原站窗口已关闭")?;
    Ok(value)
}
async fn ready_to_print(view: &WebviewWindow, chapter: &str) -> Result<(), String> {
    let url = view.url().map_err(|_| "原站窗口已关闭")?;
    if url.as_str() != chapter || !view.is_visible().unwrap_or(false) {
        return Err("请从目录打开该章，确认正文已显示、没有弹窗后再保存".into());
    }
    page::inspect(view.as_ref(), &url).await?.check()?;
    // A full-document print also needs the non-article resources to finish.
    if inspect_page(view, "document.readyState === 'complete'").await? != "true"
        || view.url().ok().as_ref() != Some(&url)
    {
        return Err("请等待原站页面完整加载后再打印".into());
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn site_search_results(
    window: WebviewWindow,
    state: State<'_, DesktopState>,
    source: String,
    slot: u8,
) -> Result<Vec<(String, String)>, String> {
    require_main(&window)?;
    let _guard = state.switch_lock.lock().await;
    let service = active_service(&state)?;
    let id = Uuid::parse_str(&source).map_err(|_| "书源 ID 无效")?;
    profile(id, slot)?;
    let (home, enabled) = service
        .book_site_origin(&source)
        .await
        .map_err(|_| "书源不存在")?;
    let u = Url::parse(&home).map_err(|_| "书源地址无效")?;
    let host = known_host(&u).ok_or("此站不支持带回搜索结果")?;
    if !enabled {
        return Err("请先启用书源".into());
    }
    let view = window
        .get_webview_window(&format!("{PREFIX}{}-{slot}", id.simple()))
        .ok_or("请先使用站内搜索")?;
    let before = view.url().map_err(|_| "无法确认网页地址")?;
    if !search_page(&before, host) {
        return Err("请在原站窗口打开搜索结果页".into());
    }
    drop(_guard);
    page::inspect(view.as_ref(), &before).await?.check()?;
    let value = inspect_page(&view, include_str!("book_search.js")).await?;
    if view.url().map_err(|_| "搜索窗口已关闭")? != before {
        return Err("原站页面已变更，请重新确认".into());
    }
    visible_results(&value, host)
}

#[tauri::command]
pub(super) async fn site_location(
    window: WebviewWindow,
    state: State<'_, DesktopState>,
    source: String,
    slot: u8,
    selected: Option<bool>,
) -> Result<String, String> {
    require_main(&window)?;
    let _guard = state.switch_lock.lock().await;
    let service = active_service(&state)?;
    let (view, address) = active_page(window.app_handle(), &service, &source, slot).await?;
    let at = view.url().map_err(|_| "原站窗口已关闭")?;
    drop(_guard);
    if AppService::canonical_site_location(at.as_str()).as_ref() != Some(&address) {
        return Err("原站页面已变化，请重新确认".into());
    }
    page::inspect(view.as_ref(), &at).await?.check()?;
    if active_service(&state)?.workspace_id() != service.workspace_id() {
        return Err("工作区已变化，请重新确认".into());
    }
    if selected == Some(true) {
        let url = Url::parse(&address).map_err(|_| "请重新选择作品")?;
        if work_page(&url, url.domain().unwrap_or("")).is_none() {
            return Err("请在原站点击作品书名".into());
        }
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    Ok(address)
}

// Only an explicit click in the trusted main application may save a chapter.
// Revalidate both the current window and its published catalogue after dialogs.
#[tauri::command]
pub(super) async fn save_book_chapter(
    window: WebviewWindow,
    state: State<'_, DesktopState>,
    source: String,
    slot: u8,
    ticket: String,
    page: usize,
    chapter: String,
) -> Result<Option<String>, String> {
    require_main(&window)?;
    let service = active_service(&state)?;
    let (view, current) = active_page(window.app_handle(), &service, &source, slot).await?;
    if current != chapter {
        return Err("窗口中的章节已改变，请先同步当前章".into());
    }
    let (book, title) = service
        .printable_site_page(&source, &ticket, page, &chapter)
        .await
        .map_err(|e| e.to_string())?;
    ready_to_print(&view, &chapter).await?;
    #[cfg(windows)]
    {
        let Some(pdf) = site_pdf::prepare(&window, &book, &title).await? else {
            return Ok(None);
        };
        let verify = || -> Result<(), String> {
            let current = active_service(&state)?;
            if current.workspace_id() != service.workspace_id() {
                return Err("工作区已变更".into());
            }
            let target = view.url().map_err(|_| "原站窗口已关闭")?;
            if target.as_str() != chapter || !view.is_visible().unwrap_or(false) {
                return Err("请打开原站目录中的公开章节，等网页加载完成后重试".into());
            }
            Ok(())
        };
        ready_to_print(&view, &chapter).await?;
        verify()?;
        let rendered = pdf.render(&view).await?;
        verify()?;
        service
            .printable_site_page(&source, &ticket, page, &chapter)
            .await
            .map_err(|e| e.to_string())?;
        rendered.save().await?;
        Ok(Some("pdf".into()))
    }
    #[cfg(not(windows))]
    {
        let _ = (book, title);
        view.set_focus().map_err(|_| "无法激活原站页面")?;
        view.print().map_err(|_| "请使用系统浏览器的打印功能")?;
        Ok(Some("dialog".into()))
    }
}

#[cfg(test)]
#[path = "book_windows_tests.rs"]
mod tests;
