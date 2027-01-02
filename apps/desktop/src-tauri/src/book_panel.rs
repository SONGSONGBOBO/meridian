//! Isolated, full-page site rendering inside the bookshelf window.
//! The offline mode uses an ephemeral profile and a separate public-page permit.
#[path = "book_sheets.rs"]
mod sheets;
use super::super::groups::require_main_origin;
use super::{
    active_service, browser_address, known_host, profile, search_page, DesktopState, PREFIX,
};
use meridian_core::AppService;
use serde::Deserialize;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Rect, State, Url, Webview,
    WebviewUrl,
};
use uuid::Uuid;
const PANEL: &str = "book-website-inline-";
#[derive(Deserialize)]
pub(crate) struct PanelRequest {
    action: String,
    #[serde(default)]
    archive: bool,
    article: Option<meridian_core::modules::books::online::ArticleRequest>,
    sheet: Option<usize>,
    session: Uuid,
    source: Uuid,
    slot: u8,
    address: Option<String>,
    ticket: Option<String>,
    page: Option<usize>,
    bounds: Option<[u32; 4]>,
}

pub(crate) fn close_panels(app: &AppHandle) {
    for (label, view) in app.webviews() {
        if label.starts_with(PANEL) {
            let _ = view.close();
        }
    }
}

fn bounded_rect(
    [x, y, w, h]: [u32; 4],
    parent: PhysicalSize<u32>,
    scale: f64,
) -> Result<Rect, String> {
    let protected = (36.0 * scale).ceil() as u32;
    let left = x.min(parent.width);
    let top = y.max(protected).min(parent.height);
    let width = w.min(parent.width - left);
    let height = h.min(parent.height.saturating_sub(protected).saturating_sub(top));
    if width < 160 || height < 100 || left > i32::MAX as u32 || top > i32::MAX as u32 {
        return Err("阅读区域太小，请调整窗口".into());
    }
    Ok(Rect {
        position: PhysicalPosition::new(left as i32, top as i32).into(),
        size: PhysicalSize::new(width, height).into(),
    })
}

fn canonical_page(host: &str, url: &Url) -> Option<String> {
    if known_host(url) != Some(host) {
        return None;
    }
    AppService::canonical_site_location(url.as_str())
}

fn chapter_page(host: &str, url: &Url) -> bool {
    canonical_page(host, url).is_some_and(|address| {
        address.starts_with("https://fanqienovel.com/reader/")
            || (host == "chun18.com"
                && url.path().trim_end_matches('/').split('/').count() == 5
                && !url.path().trim_end_matches('/').ends_with("/catalog"))
    })
}

fn renderer(
    label: &str,
    host: &'static str,
    address: Url,
    identifier: [u8; 16],
    app: AppHandle,
) -> WebviewBuilder<tauri::Wry> {
    let name = label.to_owned();
    let generation = Arc::new(AtomicU64::new(0));
    WebviewBuilder::new(label, WebviewUrl::External(address))
        .profile_identifier(identifier)
        .disable_drag_drop_handler()
        .on_navigation(move |url| known_host(url) == Some(host))
        .on_download(|_, _| false)
        .on_new_window(move |url, _| {
            if known_host(&url) == Some(host) {
                if let Some(view) = app.get_webview(&name) {
                    tauri::async_runtime::spawn(async move {
                        let _ = view.navigate(url);
                    });
                }
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |view, page| {
            let starting = page.event() != PageLoadEvent::Finished;
            let at = page.url().clone();
            let seq = generation.fetch_add(1, Ordering::Relaxed) + 1;
            // Read only layout state during a single slow navigation. No
            // reloads, extra HTTP requests or probes on sign-in pages.
            if starting && !(host == "chun18.com" && chapter_page(host, &at)) {
                return;
            }
            let generation = generation.clone();
            tauri::async_runtime::spawn(async move {
                use super::page::PageState;
                let waits: &[u64] = if starting {
                    &[
                        450, 700, 1100, 1500, 2000, 2500, 3500, 5000, 7000, 8000, 9000,
                    ]
                } else {
                    &[0, 350, 800, 1600]
                };
                for (n, wait) in waits.iter().enumerate() {
                    if *wait > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(*wait)).await;
                    }
                    if generation.load(Ordering::Relaxed) != seq {
                        return;
                    }
                    let state = match super::page::inspect(&view, &at).await {
                        Ok(state) => state,
                        Err(_) if view.url().is_ok_and(|u| u == at) => PageState::Failed,
                        Err(_) => return,
                    };
                    if generation.load(Ordering::Relaxed) != seq {
                        return;
                    }
                    if matches!(state, PageState::Loading | PageState::Incomplete)
                        && n + 1 < waits.len()
                    {
                        continue;
                    }
                    let address = if state.ready() {
                        canonical_page(host, &at)
                    } else {
                        None
                    };
                    let _ = view.emit_to(
                        "main",
                        "book-panel-page",
                        (view.label(), address, state.ready(), state),
                    );
                    return;
                }
            });
        })
}

fn public_renderer(name: &str, host: &'static str, address: Url) -> WebviewBuilder<tauri::Wry> {
    WebviewBuilder::new(name, WebviewUrl::External(address))
        .incognito(true)
        .disable_drag_drop_handler()
        .on_navigation(move |u| {
            chapter_page(host, u) && u.query().is_none() && u.fragment().is_none()
        })
        .on_download(|_, _| false)
        .on_new_window(|_, _| NewWindowResponse::Deny)
}

#[tauri::command]
pub(crate) async fn book_reader_panel(
    webview: Webview,
    state: State<'_, DesktopState>,
    request: PanelRequest,
) -> Result<Option<String>, String> {
    // A main window with a child can no longer be extracted as WebviewWindow.
    // Validate the calling webview itself, never just its parent window label.
    require_main_origin(webview.label(), &webview.url().map_err(|_| "无法验证书架")?)?;
    let _guard = state.switch_lock.lock().await;
    let app = webview.app_handle();
    let profile_id = profile(request.source, request.slot)?;
    let name = format!(
        "{PANEL}{}-{}-{}",
        request.source.simple(),
        request.slot,
        request.session.simple()
    );
    let name = if request.archive {
        format!("{name}-offline")
    } else {
        name
    };
    let current = app.get_webview(&name);
    if request.action == "close" {
        if let Some(view) = current {
            view.close().map_err(|_| "关闭阅读区域失败")?;
        }
        return Ok(None);
    }
    if !cfg!(any(windows, target_os = "macos")) {
        return Err("当前平台不支持内嵌原站".into());
    }
    let parent = webview.window();
    let rect = || -> Result<Rect, String> {
        bounded_rect(
            request.bounds.ok_or("缺少阅读区域")?,
            parent.inner_size().map_err(|_| "无法获取窗口大小")?,
            parent.scale_factor().map_err(|_| "无法获取窗口缩放")?,
        )
    };
    if request.action == "resize" {
        if let Some(view) = current {
            view.set_bounds(rect()?).map_err(|_| "调整阅读区域失败")?;
        }
        return Ok(None);
    }
    let service = active_service(&state)?;
    let source = request.source.to_string();
    let (origin, enabled) = service
        .book_site_origin(&source)
        .await
        .map_err(|_| "书源不可用")?;
    let root = Url::parse(&origin).map_err(|_| "书源无效")?;
    let host = known_host(&root)
        .filter(|v| matches!(*v, "fanqienovel.com" | "chun18.com"))
        .ok_or("此站点未提供内嵌阅读")?;
    if !enabled {
        return Err("请先启用书源".into());
    }
    if request.archive {
        if !matches!(request.action.as_str(), "prepare" | "sheet") {
            return Err("无效的保存指令".into());
        }
        let query = request.article.as_ref().ok_or("请先检查章节权限")?;
        if request.address.as_deref() != Some(query.address.as_str()) {
            return Err("原站地址不匹配".into());
        }
        let permit = service
            .site_layout(&source, query)
            .await
            .map_err(|e| e.to_string())?;
        if request.action == "sheet" {
            let view = current.ok_or("阅读区域已关闭")?;
            if !parent.is_visible().unwrap_or(false) || parent.is_minimized().unwrap_or(true) {
                return Err("请将书架保持在可见状态后继续保存".into());
            }
            drop(_guard);
            let sheet =
                sheets::capture(&view, &permit, request.sheet.ok_or("缺少版面序号")?).await?;
            if active_service(&state)?.workspace_id() != service.workspace_id() {
                return Err("工作区已切换".into());
            }
            if !parent.is_visible().unwrap_or(false) || parent.is_minimized().unwrap_or(true) {
                return Err("保存时阅读区域已隐藏，未写入本章".into());
            }
            service
                .site_layout(&source, query)
                .await
                .map_err(|e| e.to_string())?;
            return Ok(sheet);
        }
    }
    if request.action == "results" {
        let view = current.ok_or("阅读区域已关闭")?;
        let before = view.url().map_err(|_| "网页尚未就绪")?;
        if !search_page(&before, host) {
            return Err("请打开本站的搜索结果页".into());
        }
        drop(_guard);
        super::page::inspect(&view, &before).await?.check()?;
        let payload = super::inspect_webview(&view, include_str!("book_search.js")).await?;
        if view.url().map_err(|_| "已退出搜索")? != before
            || active_service(&state)?.workspace_id() != service.workspace_id()
        {
            return Err("原站页面已变化，请重新确认".into());
        }
        let links = super::visible_results(&payload, host)?;
        return Ok(Some(
            serde_json::to_string(&links).map_err(|_| "无法解析本页链接")?,
        ));
    }
    if request.action == "location" {
        let view = current.ok_or("阅读区域已关闭")?;
        let addr = view.url().map_err(|_| "网页尚未就绪")?;
        drop(_guard);
        super::page::inspect(&view, &addr).await?.check()?;
        if active_service(&state)?.workspace_id() != service.workspace_id() {
            return Err("工作区已变化，请重新确认".into());
        }
        return Ok(canonical_page(host, &addr));
    }
    drop(_guard);
    let raw = request
        .address
        .as_deref()
        .filter(|v| v.len() <= 4096)
        .ok_or("缺少站点地址")?;
    let address = Url::parse(raw).map_err(|_| "站点地址无效")?;
    if known_host(&address) != Some(host) {
        return Err("站点不匹配".into());
    }
    match request.action.as_str() {
        "prepare" if request.archive && chapter_page(host, &address) => {}
        "search"
            if (search_page(&address, host) && browser_address(raw, host).is_some())
                || address.as_str() == format!("https://{host}/")
                || (host == "chun18.com" && address.as_str() == "https://chun18.com/search") => {}
        "read" => {
            let ticket = request.ticket.as_deref().ok_or("请刷新目录")?;
            let list = service
                .site_page(&source, ticket, request.page.unwrap_or(1))
                .await
                .map_err(|e| e.to_string())?;
            if !list.chapters.iter().any(|c| c.url == raw) {
                return Err("章节不属于当前目录".into());
            }
        }
        _ => return Err("无效阅读请求".into()),
    }
    // Catalogue pages can involve I/O. Recheck the workspace after the
    // request, rather than blocking account/root switches for its duration.
    let _guard = state.switch_lock.lock().await;
    if active_service(&state)?.workspace_id() != service.workspace_id()
        || !service
            .book_site_origin(&source)
            .await
            .is_ok_and(|(_, enabled)| enabled)
    {
        return Err("工作区或书源已变化".into());
    }
    let bounds = rect()?;
    if let Some(view) = current {
        view.set_bounds(bounds).map_err(|_| "阅读区域已变化")?;
        view.navigate(address).map_err(|_| "无法加载网页")?;
        return Ok(None);
    }
    #[cfg(target_os = "macos")]
    if std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.split('.').next()?.parse::<u32>().ok())
        .unwrap_or(0)
        < 14
    {
        return Err("独立原站阅读需 macOS 14 或更新版本".into());
    }
    close_panels(app);
    let builder = if request.archive {
        // No shared account space, popup, download or navigation to other sites.
        public_renderer(&name, host, address)
    } else {
        renderer(&name, host, address, profile_id, app.clone())
    };
    #[cfg(windows)]
    let builder = builder.data_directory(state.data_dir.join("book-site-profiles").join(
        if request.archive {
            format!("{PREFIX}public-{host}")
        } else {
            format!("{PREFIX}{}-{}", request.source.simple(), request.slot)
        },
    ));
    parent
        .add_child(builder, bounds.position, bounds.size)
        .map_err(|_| "无法创建原站阅读区域，可选择本机版本")?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn progress_checks_apply_only_to_canonical_site_chapters() {
        for (value, expected) in [
            ("https://fanqienovel.com/page/123", false),
            ("https://fanqienovel.com/reader/456", true),
            ("https://chun18.com/book/x/title", false),
            ("https://chun18.com/book/x/title/catalog", false),
            ("https://chun18.com/book/x/title/catalog/3", false),
            ("https://chun18.com/book/x/title/abc", true),
            ("https://chun18.com/login", false),
        ] {
            let url = Url::parse(value).unwrap();
            assert_eq!(chapter_page(url.domain().unwrap(), &url), expected);
        }
    }
    #[test]
    fn third_party_view_cannot_cover_the_return_button() {
        let size = PhysicalSize::new(900, 700);
        let bounds = bounded_rect([0, 0, 1000, 1000], size, 2.0).unwrap();
        assert_eq!(bounds.position.to_physical::<i32>(2.0).y, 72);
        assert_eq!(bounds.size.to_physical::<u32>(2.0).height, 556);
        assert!(bounded_rect([0, u32::MAX, 200, 300], size, 1.0).is_err());
        assert!(canonical_page(
            "chun18.com",
            &Url::parse("https://fanqienovel.com/page/1").unwrap()
        )
        .is_none());
        assert!(require_main_origin(
            "book-website-inline-secret",
            &Url::parse("https://tauri.localhost/").unwrap()
        )
        .is_err());
    }
}

#[cfg(all(test, windows))]
#[test]
#[ignore = "opt-in real WebView2 child, public sample and temporary profile"]
fn live_embedded_public_reader() {
    check_site_child(
        "fanqienovel.com",
        "https://fanqienovel.com/reader/7069952706521236001",
    );
}

#[cfg(all(test, windows))]
#[test]
#[ignore = "opt-in WebView2 chapter layout check with no account or content export"]
fn live_embedded_chun_reader() {
    check_site_child(
        "chun18.com",
        "https://chun18.com/book/bP6NL/xuan-jian-xian-zu/2AYAla",
    );
}

#[cfg(all(test, windows))]
fn check_site_child(host: &'static str, chapter: &'static str) {
    use std::time::Duration;
    use tauri::{Listener, LogicalPosition, LogicalSize, WebviewWindowBuilder};
    let data = tempfile::tempdir().unwrap();
    let profile_dir = data.path().join("profile");
    let parent_dir = data.path().join("main");
    let mut context = crate::desktop_context();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "com.meridian.qa.inline".into();
    let (tx, rx) = std::sync::mpsc::channel();
    let instance = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            let _main = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External("about:blank".parse()?),
            )
            .data_directory(parent_dir)
            .inner_size(1100.0, 820.0)
            .visible(false)
            .focused(false)
            .build()?;
            let app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let run = async {
                    let name = "book-website-inline-output-test";
                    let main = app.get_webview("main").ok_or("no main view")?;
                    let parent = main.window();
                    let address = Url::parse(chapter).unwrap();
                    let (ready_tx,mut ready_rx)=tokio::sync::mpsc::channel(1);
                    app.listen_any("book-panel-page",move|e|{
                        let Ok((label,url,ready,state))=serde_json::from_str::<(String,Option<String>,bool,super::page::PageState)>(e.payload()) else{return};
                        if label==name && ready && state.ready() && url.as_deref()==Some(chapter) {
                            let _=ready_tx.try_send(());
                        }
                    });
                    let builder = renderer(
                        name,
                        host,
                        address.clone(),
                        *Uuid::new_v4().as_bytes(),
                        app.clone(),
                    )
                    .data_directory(profile_dir);
                    let child = parent
                        .add_child(
                            builder,
                            LogicalPosition::new(0, 62),
                            LogicalSize::new(1100, 690),
                        )
                        .map_err(|e| e.to_string())?;
                    // Observe a single navigation. Ancillary resources can
                    // outlive the article; never reload to wait for layout.
                    let started=std::time::Instant::now();
                    let mut last=None;
                    let layout=loop{
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        if started.elapsed()>Duration::from_secs(44){return Err("no verified chapter before timeout".into())}
                        if child.url().map_err(|e|e.to_string())?!=address{continue}
                        let current=super::page::inspect(&child,&address).await?;
                        let metrics=super::inspect_webview(&child,r#"(() => {
                          const el=document.querySelector('.muye-reader-content,#reader-content.reader-content');
                          const p=el?.querySelector('p');
                          return {http:performance.getEntriesByType('navigation')[0]?.responseStatus||0,dom:document.readyState,
                            fonts:document.fonts?.status,blocks:el?.querySelectorAll('p').length||0,
                            visible:Boolean(p?.getClientRects().length),height:Math.round(el?.getBoundingClientRect().height||0),
                            articleFont:p?document.fonts.check('20px '+getComputedStyle(p).fontFamily,p.innerText):false};
                        })()"#).await?;
                        if last.as_ref()!=Some(&metrics) {
                            eprintln!("WebView2 {host} after {:?}: {current:?} {metrics}",started.elapsed());
                            last=Some(metrics);
                        }
                        if !matches!(current,super::page::PageState::Loading|super::page::PageState::Incomplete)
                            ||started.elapsed()>Duration::from_secs(41){break current;}
                    };
                    if layout.ready() {
                        tokio::time::timeout(Duration::from_secs(6),ready_rx.recv()).await.map_err(|_|"reader never received verified chapter")?.ok_or("reader detached")?;
                        eprintln!("Reader received verified chapter after {:?}",started.elapsed());
                    }
                    let same = child.url().map_err(|e| e.to_string())? == address;
                    let bounds = bounded_rect(
                        [10, 60, 850, 530],
                        parent.inner_size().map_err(|e| e.to_string())?,
                        parent.scale_factor().map_err(|e| e.to_string())?,
                    )?;
                    child.set_bounds(bounds).map_err(|e| e.to_string())?;
                    close_panels(&app);
                    Ok::<_, String>((
                        same,
                        layout.ready(),
                        app.get_webview_window("main").is_some(),
                        app.get_webview(name).is_none(),
                    ))
                };
                let result = tokio::time::timeout(Duration::from_secs(53), run)
                    .await
                    .unwrap_or_else(|_| Err("timeout".into()));
                let _ = tx.send(result);
                app.exit(0);
            });
            Ok(())
        })
        .build(context)
        .unwrap();
    instance.run_return(|_, _| {});
    let status = rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
    eprintln!("same URL, visible article layout, restored host, child closed: {status:?}");
    assert_eq!(status, (true, true, true, true));
}
