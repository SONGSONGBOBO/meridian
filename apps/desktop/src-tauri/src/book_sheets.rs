//! Convert only a visible body into isolated, bounded PNG sheets with the
//! site's own loaded typeface. No OCR, character mapping or credential export.
use meridian_core::modules::books::online::SiteLayout;
use serde::{Deserialize, Serialize};
use tauri::Webview;

const MAX_PAGE: usize = 160;
#[derive(Deserialize, Serialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Sheet {
    state: String,
    title: String,
    characters: usize,
    paragraphs: usize,
    // Chromium can transport u32 values above 2^31 as JSON floats.
    // Decimal text keeps all 32 bits and lets us reject fractional values.
    #[serde(rename = "layoutCheck")]
    layout_check: String,
    pages: usize,
    index: usize,
    width: usize,
    height: usize,
    image: String,
}

fn script(index: usize) -> Result<String, String> {
    if index >= MAX_PAGE {
        return Err("版面序号无效".into());
    }
    let (before, after) = include_str!("book_article.js")
        .split_once("/*PAGE_NUMBER*/0")
        .ok_or("无法装载版面脚本")?;
    Ok(format!("{before}{index}{after}"))
}
fn valid_payload(
    rendered: &str,
    expected: &SiteLayout,
    index: usize,
) -> Result<Option<String>, String> {
    if rendered.len() > 1810000 {
        return Err("本页超出版面大小限制".into());
    }
    let page: Sheet = serde_json::from_str(rendered).map_err(|_| "原站页面结构无法识别")?;
    match page.state.as_str() {
        "loading" | "fonts" => return Ok(None),
        "blocked" => return Err("原站要求验证或订阅，已停止保存".into()),
        "denied" => return Err("原站拒绝了阅读窗口的访问（403），已停止保存".into()),
        "limited" => return Err("原站暂时限制访问频率（429），请稍后再试".into()),
        "oversized" => return Err("章节版面超过上限，请单独查看此章".into()),
        "page" => {}
        _ => return Err("未显示完整正文，请检查原站访问状态，未写入此章".into()),
    }
    let norm = |s: &str| s.chars().filter(|c| !c.is_whitespace()).collect::<String>();
    if page.index != index
        || page.index >= page.pages
        || page.pages > MAX_PAGE
        || page.width != 960
        || !(108..=1368).contains(&page.height)
        || !(page.height - 48).is_multiple_of(60)
        || !page.image.starts_with("data:image/png;base64,iVBORw0KGgo")
        || page.image.len() > 1800000
        || page.image.len() < 200
        || norm(&page.title) != norm(&expected.title)
        || page.characters != expected.characters
        || page.paragraphs != expected.paragraphs
        || page.layout_check.parse::<u32>().ok() != Some(expected.layout_check)
    {
        return Err("原站页面与已核对的章节不一致，已停止保存".into());
    }
    Ok(Some(
        serde_json::to_string(&page).map_err(|_| "无法保存版面")?,
    ))
}
pub(super) async fn capture(
    view: &Webview,
    expected: &SiteLayout,
    index: usize,
) -> Result<Option<String>, String> {
    let here = || view.url().is_ok_and(|u| u.as_str() == expected.address);
    if !here() {
        return Ok(None);
    }
    let rendered = super::super::inspect_webview(view, &script(index)?).await?;
    if !here() {
        return Err("保存期间原站地址发生了变化".into());
    }
    valid_payload(&rendered, expected, index)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_one_verified_page_is_returned() {
        let stamp = SiteLayout {
            address: "https://fanqienovel.com/reader/1".into(),
            title: "第一章".into(),
            characters: 34,
            paragraphs: 2,
            layout_check: 41,
        };
        let page = serde_json::json!({"state":"page","index":0,"pages":2,"height":1368,"width":960,"characters":34,"paragraphs":2,"layoutCheck":"41","title":"第一章","image":format!("data:image/png;base64,iVBORw0KGgo{}","a".repeat(200))});
        assert!(valid_payload(&page.to_string(), &stamp, 0)
            .unwrap()
            .is_some());
        for (key, bad) in [
            ("state", "blocked".into()),
            ("image", "javascript:alert(1)".into()),
            ("title", "另一章".into()),
            ("index", 1.into()),
            ("characters", 35.into()),
            ("layoutCheck", "33".into()),
            ("height", 319.into()),
            ("pages", 200.into()),
            ("width", 3000.into()),
            ("html", "<script>".into()),
        ] {
            let mut fake = page.clone();
            fake[key] = bad;
            assert!(
                valid_payload(&fake.to_string(), &stamp, 0).is_err(),
                "{key}"
            );
        }
        assert!(valid_payload(r#"{"state":"fonts"}"#, &stamp, 0)
            .unwrap()
            .is_none());
        assert!(valid_payload(r#"{"state":"denied"}"#, &stamp, 0)
            .unwrap_err()
            .contains("403"));
        assert!(valid_payload(r#"{"state":"limited"}"#, &stamp, 0)
            .unwrap_err()
            .contains("429"));
        let large = SiteLayout {
            layout_check: 3309172096,
            ..stamp.clone()
        };
        let mut unsigned = page.clone();
        unsigned["layoutCheck"] = "3309172096".into();
        assert!(valid_payload(&unsigned.to_string(), &large, 0)
            .unwrap()
            .is_some());
        assert!(script(160).is_err());
        assert!(script(5).unwrap().contains("Number(5)"));
    }
}

// The actual publisher page is opened anonymously in a temporary child view.
// Do not export a file or retain the test pages on disk.
#[cfg(all(windows, test))]
#[test]
#[ignore = "opt-in public-domain Fanqie edition in a transient WebView2 browser"]
fn live_public_book_render() {
    verify_public_book("https://fanqienovel.com/page/7481254683625917464", 1);
}
#[cfg(all(windows, test))]
#[test]
#[ignore = "opt-in, two-volume public-domain edition in one transient guest"]
fn live_two_volume_public_book_render() {
    verify_public_book("https://fanqienovel.com/page/7546435145822112792", 2);
}
#[cfg(all(windows, test))]
#[test]
#[ignore = "opt-in public Chun chapter layout check in a temporary guest, no file export"]
fn live_chun_guest_layout() {
    verify_public_book("https://chun18.com/book/bP6NL/xuan-jian-xian-zu", 2);
}
#[cfg(all(windows, test))]
fn verify_public_book(work: &'static str, total: usize) {
    use std::time::Duration;
    use tauri::{LogicalPosition, LogicalSize, Manager, Url, WebviewUrl, WebviewWindowBuilder};
    let tmp = tempfile::tempdir().unwrap();
    let sample = work.starts_with("https://chun18.com/");
    let domain = if sample {
        "chun18.com"
    } else {
        "fanqienovel.com"
    };
    let root = tmp.path().to_owned();
    let mut context = crate::desktop_context();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "com.meridian.qa.publicbook".into();
    let (tx, rx) = std::sync::mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            let _main = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External("about:blank".parse()?),
            )
            .data_directory(root.join("parent"))
            .inner_size(1200., 860.)
            .visible(false)
            .focused(false)
            .build()?;
            let host = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let run = async {
                    let mut config =
                        meridian_core::CoreConfig::new(root.join("share"), root.join("data"));
                    config.discover_tools = false;
                    let svc = meridian_core::AppService::new(config)
                        .await
                        .map_err(|e| e.to_string())?;
                    let def: &[u8] = if sample {
                        include_bytes!(
                            "../../../../crates/meridian-book-source/examples/chun18.json"
                        )
                    } else {
                        include_bytes!(
                            "../../../../crates/meridian-book-source/examples/fanqie.json"
                        )
                    };
                    svc.import_sources(def.to_vec(), true)
                        .await
                        .map_err(|e| e.to_string())?;
                    let site = svc
                        .book_sources(true)
                        .await
                        .map_err(|e| e.to_string())?
                        .remove(0);
                    svc.switch_source(&site.id, true, site.revision)
                        .await
                        .map_err(|e| e.to_string())?;
                    let preview = svc
                        .source_preview(
                            &site.id,
                            meridian_core::modules::books::online::Entry {
                                url: work.to_owned(),
                                ..Default::default()
                            },
                        )
                        .await
                        .map_err(|e| e.to_string())?;
                    let snapshot = preview.site_catalog.ok_or("no catalog")?;
                    if (!sample && (snapshot.total != total || preview.locked != 0))
                        || preview.site_links.len() < total
                        || preview.site_links.iter().take(total).any(|c| c.locked)
                    {
                        return Err("public edition changed".to_owned());
                    }
                    let parent = host.get_webview("main").ok_or("no host")?.window();
                    let mut rendered: Option<Webview> = None;
                    let (mut chars, mut paras, mut pages, mut bytes) = (0, 0, 0, 0);
                    for (i, link) in preview.site_links.iter().take(total).enumerate() {
                        let req = meridian_core::modules::books::online::ArticleRequest {
                            ticket: snapshot.ticket.clone(),
                            number: i + 1,
                            revision: site.revision,
                            address: link.url.clone(),
                            confirmed: true,
                        };
                        let item = svc
                            .public_site_article(&site.id, &req)
                            .await
                            .map_err(|e| e.to_string())?;
                        if !item.requires_layout || item.text.is_some() {
                            return Err("expected the original font layout".to_string());
                        }
                        let info = svc
                            .site_layout(&site.id, &req)
                            .await
                            .map_err(|e| e.to_string())?;
                        let target = Url::parse(&info.address).map_err(|e| e.to_string())?;
                        if let Some(child) = &rendered {
                            child.navigate(target).map_err(|e| e.to_string())?;
                        } else {
                            let builder = super::public_renderer(
                                "book-website-inline-firstparty",
                                domain,
                                target,
                            )
                            .data_directory(root.join("child"));
                            let child = parent
                                .add_child(
                                    builder,
                                    LogicalPosition::new(0, 60),
                                    LogicalSize::new(1200, 720),
                                )
                                .map_err(|e| e.to_string())?;
                            rendered = Some(child);
                        }
                        let child = rendered.as_ref().unwrap();
                        let mut count = 0;
                        let start = std::time::Instant::now();
                        let until = start + Duration::from_secs(45);
                        loop {
                            let Some(raw) = capture(child, &info, count).await? else {
                                if count != 0 || std::time::Instant::now() >= until {
                                    let state = super::super::page::inspect(
                                        child,
                                        &Url::parse(&info.address).unwrap(),
                                    )
                                    .await?;
                                    return Err(format!("public page not ready: {state:?}"));
                                }
                                tokio::time::sleep(Duration::from_millis(360)).await;
                                continue;
                            };
                            let page: Sheet =
                                serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                            if count == 0 {
                                eprintln!("first sheet ready in {:?}", start.elapsed());
                            }
                            count += 1;
                            bytes += page.image.len();
                            if count == page.pages {
                                break;
                            }
                            if count >= MAX_PAGE {
                                return Err("incomplete page list".into());
                            }
                        }
                        chars += info.characters;
                        paras += info.paragraphs;
                        pages += count;
                        eprintln!("verified section {} / {total}, {} pages", i + 1, count);
                    }
                    rendered.unwrap().close().map_err(|e| e.to_string())?;
                    Ok::<_, String>((chars, paras, pages, bytes))
                };
                let result = tokio::time::timeout(Duration::from_secs(155), run)
                    .await
                    .unwrap_or_else(|_| Err("timeout".into()));
                let _ = tx.send(result);
                host.exit(0);
            });
            Ok(())
        })
        .build(context)
        .unwrap();
    app.run_return(|_, _| {});
    let (chars, paragraphs, pages, bytes) =
        rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
    let scope = if sample {
        "public sample"
    } else {
        "whole public edition"
    };
    eprintln!("verified {domain} {scope}: {chars} characters, {paragraphs} paragraphs, {pages} PNG sheets, {bytes} encoded bytes");
    assert!(chars > 1800 && paragraphs > 80 && pages > 2 && bytes > 10000);
    if total > 1 && !sample {
        assert!(chars > 36000 && pages > 65);
    }
}
