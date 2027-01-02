use super::*;

#[cfg(windows)]
async fn choose_public_result(
    view: WebviewWindow,
    selected: tokio::sync::oneshot::Receiver<String>,
) -> Result<String, String> {
    use std::time::Duration;
    // Only this opt-in smoke test presses a website button. Production waits
    // for the reader to choose a work on the visible search page.
    const SUBMIT_IF_EMPTY: &str = r#"
        if (document.querySelector('.muye-search-empty')) {
            document.querySelector('.muye-search-bar .search-btn')?.click();
        }"#;
    const SELECT_FIRST: &str = r#"
        document.querySelector('.muye-search-book-list .search-book-item .title')?.click()
    "#;
    tokio::time::sleep(Duration::from_secs(7)).await;
    view.eval(SUBMIT_IF_EMPTY).map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_secs(7)).await;
    let current = view.url().map_err(|e| e.to_string())?;
    if !search_page(&current, "fanqienovel.com") {
        return Err("原站未打开搜索页".into());
    }
    let raw = inspect_page(&view, include_str!("book_search.js")).await?;
    if raw == r#""cards""# {
        view.eval(SELECT_FIRST).map_err(|e| e.to_string())?;
        selected.await.map_err(|e| e.to_string())
    } else {
        visible_results(&raw, "fanqienovel.com")?
            .into_iter()
            .next()
            .map(|e| e.0)
            .ok_or_else(|| "未找到可用的公开作品".into())
    }
}

#[cfg(windows)]
#[test]
#[ignore = "explicit public Fanqie search in a temporary, signed-out WebView2 profile"]
fn live_original_search_window() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("read-search");
    let mut context = crate::desktop_context();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "com.meridian.qa.originsearch".into();
    let (tx, rx) = std::sync::mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            let target = Url::parse("https://fanqienovel.com/search/十日终焉")?;
            let (work_tx, work_rx) = tokio::sync::oneshot::channel();
            let owner = std::sync::Mutex::new(Some(work_tx));
            let view = WebviewWindowBuilder::new(
                app,
                "book-website-qa-search",
                WebviewUrl::External(target),
            )
            .data_directory(path)
            .visible(false)
            .focused(false)
            .on_navigation(|u| known_host(u) == Some("fanqienovel.com"))
            .on_new_window(move |url, _| {
                if let Some(address) = work_page(&url, "fanqienovel.com") {
                    if let Some(tx) = owner.lock().unwrap().take() {
                        let _ = tx.send(address);
                    }
                }
                NewWindowResponse::Deny
            })
            .on_download(|_, _| false)
            .build()?;
            let host = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let check = choose_public_result(view, work_rx);
                let result = tokio::time::timeout(std::time::Duration::from_secs(30), check)
                    .await
                    .unwrap_or_else(|_| Err("载入超时".into()));
                let _ = tx.send(result);
                host.exit(0);
            });
            Ok(())
        })
        .build(context)
        .unwrap();
    app.run_return(|_, _| {});
    let address = rx
        .recv_timeout(std::time::Duration::from_secs(1))
        .unwrap()
        .unwrap();
    eprintln!("selected work {address}");
    assert!(address.starts_with("https://fanqienovel.com/page/"));
}

#[test]
fn search_results_are_scoped_to_the_visible_station() {
    let host = "fanqienovel.com";
    assert!(search_page(
        &Url::parse("https://fanqienovel.com/search/story").unwrap(),
        host
    ));
    for url in [
        "https://fanqienovel.com/login",
        "https://example.com/search/test",
        "https://fanqienovel.com/search/x/login",
    ] {
        assert!(!search_page(&Url::parse(url).unwrap(), host));
    }
    let data = r#"[["https://fanqienovel.com/page/1"," 甲 "],["https://fanqienovel.com/page/1","重复"],["https://fanqienovel.com/page/1?token=test","参数"],["https://chun18.com/book/one/a","跨站"],["https://fanqienovel.com/reader/33","章节"],["https://fanqienovel.com/page/2","\ue000"]]"#;
    let rows = visible_results(data, host).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].1, "甲");
    assert!(rows[1].1.is_empty());
    assert!(visible_results(&"x".repeat(65537), host).is_err());
    for status in [r#""empty""#, r#""cards""#, r#""pending""#] {
        assert!(visible_results(status, host).is_err());
    }
    let red = r#"[["https://chun18.com/book/a/slug","正确"],["https://chun18.com/book/a/slug/abc","章节"],["https://chun18.com/book/a/slug/catalog","目录"]]"#;
    assert_eq!(visible_results(red, "chun18.com").unwrap().len(), 1);
    assert_eq!(
        work_page(
            &Url::parse("https://fanqienovel.com/page/555?ref=x").unwrap(),
            host
        )
        .as_deref(),
        Some("https://fanqienovel.com/page/555")
    );
}

#[test]
fn profiles_are_site_scoped_and_only_explicit_https_origins_are_admitted() {
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    assert_ne!(profile(a, 1).unwrap(), profile(a, 2).unwrap());
    assert_ne!(profile(a, 1).unwrap(), profile(b, 1).unwrap());
    assert!(profile(a, 0).is_err() && profile(a, 4).is_err());
    for bad in [
        "https://fanqienovel.com.other.org",
        "https://me@fanqienovel.com",
        "http://chun18.com",
        "https://tauri.localhost",
        "https://www.qimao.com:8080/",
        "file:///app",
        "https://127.0.0.1",
    ] {
        assert!(known_host(&Url::parse(bad).unwrap()).is_none());
    }
    assert_eq!(
        known_host(&Url::parse("https://fanqienovel.com/page/1").unwrap()),
        Some("fanqienovel.com")
    );
}

#[cfg(windows)]
#[test]
#[ignore = "opt-in public article layout check in signed-out WebView2, no content or file capture"]
fn live_reader_layout() {
    let root = tempfile::tempdir().unwrap();
    let profile = root.path().join("profile");
    let mut context = crate::desktop_context();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "com.meridian.qa.originlayout".into();
    let (tx, rx) = std::sync::mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            let sites = [
                (
                    "fanqienovel.com",
                    "https://fanqienovel.com/reader/7069952706521236001",
                ),
                (
                    "chun18.com",
                    "https://chun18.com/book/bP6NL/xuan-jian-xian-zu/2AYAla",
                ),
            ];
            let mut windows = Vec::new();
            for (host, link) in sites {
                let window = WebviewWindowBuilder::new(
                    app,
                    format!("qa-layout-{}", host.replace('.', "-")),
                    WebviewUrl::External(Url::parse(link)?),
                )
                .data_directory(profile.join(host))
                .inner_size(1040.0, 820.0)
                .visible(false)
                .focused(false)
                .on_navigation(move |url| known_host(url) == Some(host))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .build()?;
                windows.push((host, link, window));
            }
            let app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(14)).await;
                let mut checks = vec![];
                for (host, link, view) in windows {
                    let current = view.url().is_ok_and(|url| url.as_str() == link);
                    let ready = inspect_page(&view, include_str!("book_print_ready.js"))
                        .await
                        .is_ok_and(|v| v == "true");
                    checks.push((host, current, ready));
                }
                let _ = tx.send(checks);
                app.exit(0);
            });
            Ok(())
        })
        .build(context)
        .unwrap();
    app.run_return(|_, _| {});
    let checks = rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
    eprintln!("site, same chapter address, ready to view: {checks:?}");
    assert_eq!(checks.len(), 2);
    assert!(
        checks.iter().all(|(_, same, ready)| *same && *ready),
        "site did not render its article, see original site"
    );
}

#[test]
fn system_browser_only_accepts_explicit_public_destinations() {
    let fan = "fanqienovel.com";
    let red = "chun18.com";
    for (url, host) in [
        ("https://fanqienovel.com/page/123", fan),
        ("https://fanqienovel.com/reader/1", fan),
        ("https://fanqienovel.com/search/abc", fan),
        ("https://chun18.com/search?keyword=abc", red),
        ("https://chun18.com/book/n/name/abc", red),
    ] {
        assert!(browser_address(url, host).is_some(), "{url}");
    }
    for url in [
        "file:///note",
        "https://chun18.com/login",
        "https://chun18.com/search?token=1",
        "https://chun18.com/search?keyword=a&dest=http://foo",
        "https://chun18.com/book/1/b?track=1",
        "https://chun18.com/book/a/b#title",
        "https://fanqienovel.com/page/123",
        "https://user@chun18.com/book/x/y",
    ] {
        assert!(browser_address(url, red).is_none(), "{url}");
    }
}
