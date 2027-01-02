use crate::{
    error::{ApiError, ApiJson, ApiQuery, ApiResult, ApiScope},
    http::AppState,
};
use axum::{
    body::Body,
    extract::{Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use futures_util::TryStreamExt;
use meridian_core::models::AccessScope;
use meridian_core::{modules::books::*, CoreError};
use online::catalog::{CatalogQuery, CatalogStatus};
use online::{Entry, Preview, Report, SourceRow};
use serde::Deserialize;
use serde_json::Value;
use tokio_util::io::StreamReader;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/books/sources", get(sources))
        .route("/api/books/source-examples", get(source_examples))
        .route(
            "/api/books/sources/import",
            post(import_sources).layer(axum::extract::DefaultBodyLimit::max(online::IMPORT_LIMIT)),
        )
        .route("/api/books/sources/remote", post(remote))
        .route("/api/books/sources/suggest", post(suggest))
        .route(
            "/api/books/sources/{id}",
            get(raw).patch(enable).delete(remove_source),
        )
        .route("/api/books/sources/{id}/menu", get(menu))
        .route("/api/books/sources/{id}/cover", get(cover))
        .route("/api/books/sources/{id}/explore", post(explore))
        .route("/api/books/sources/{id}/priority", patch(priority))
        .route("/api/books/sources/{id}/search", post(search))
        .route("/api/books/sources/{id}/preview", post(preview))
        .route("/api/books/sources/{id}/catalog", post(site_page))
        .route("/api/books/sources/{id}/article", post(public_article))
        .route("/api/books/sources/{id}/versions", post(reading_versions))
        .route("/api/books/catalog", delete(clear_book_catalog))
        .route("/api/books/catalog/status", get(book_catalog_status))
        .route("/api/books/catalog/search", post(search_book_catalog))
        .route(
            "/api/books/{id}/association",
            axum::routing::put(associate_version),
        )
        .route("/api/books/excerpt/{token}", post(excerpt))
        .route("/api/books/collect", post(collect))
        .route("/api/books/{id}/refresh", post(refresh))
        .route(
            "/api/books/{id}/editions",
            get(editions).post(change_edition),
        )
        .route("/api/books/{id}/editions/{other}", get(edition_plan))
        .route("/api/books/{id}/range", post(range))
        .route("/api/books/{id}/auto-download", post(auto_download))
        .route("/api/books/{id}/follow", post(follow))
        .route("/api/books/{id}/cache", post(cache).delete(clear))
        .route("/api/books/{id}/pause", post(pause))
        .route("/api/books", get(shelf).post(upload))
        .route("/api/books/from-file", post(from_file))
        .route("/api/books/move", post(move_books))
        .route("/api/books/groups", post(create_group))
        .route(
            "/api/books/groups/{id}",
            patch(rename_group).delete(delete_group),
        )
        .route("/api/books/{id}", get(book).patch(edit).delete(remove))
        .route("/api/books/{id}/original", get(original))
        .route("/api/books/{id}/export/{format}", get(export_file))
        .route("/api/books/{id}/device", get(device_copy))
        .route(
            "/api/books/{id}/sync-position",
            axum::routing::put(merge_position),
        )
        .route("/api/books/device/import/{format}", post(parse_device_book))
        .route("/api/books/{id}/contents", get(contents))
        .route("/api/books/{id}/chapters/{section}", get(chapter))
        .route("/api/books/{id}/position", axum::routing::put(position))
        .route(
            "/api/books/{id}/marks",
            get(marks).post(mark).delete(unmark),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Upload {
    name: String,
    group_id: Option<i64>,
}

#[derive(Deserialize)]
struct Name {
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Move {
    ids: Vec<String>,
    group_id: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    path: String,
    group_id: Option<i64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Contents {
    start: u32,
    q: String,
}

async fn shelf(State(s): State<AppState>, ApiQuery(q): ApiQuery<ShelfQuery>) -> ApiResult<Shelf> {
    Ok(Json(s.service.shelf(q).await?))
}

async fn upload(
    State(s): State<AppState>,
    ApiQuery(q): ApiQuery<Upload>,
    body: Body,
) -> ApiResult<Imported> {
    let reader = StreamReader::new(body.into_data_stream().map_err(std::io::Error::other));
    Ok(Json(
        s.service.import_book(&q.name, q.group_id, reader).await?,
    ))
}

async fn from_file(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(body): ApiJson<Source>,
) -> ApiResult<Imported> {
    let (_, path) = s
        .service
        .resolve_file_for_read_scoped(scope, &body.path)
        .await?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| CoreError::bad_request("文件名无效"))?;
    let file = tokio::fs::File::open(&path).await?;
    Ok(Json(
        s.service.import_book(name, body.group_id, file).await?,
    ))
}

async fn move_books(State(s): State<AppState>, ApiJson(body): ApiJson<Move>) -> ApiResult<()> {
    s.service.move_books(&body.ids, body.group_id).await?;
    Ok(Json(()))
}

async fn create_group(State(s): State<AppState>, ApiJson(body): ApiJson<Name>) -> ApiResult<i64> {
    Ok(Json(s.service.save_book_group(None, &body.name).await?))
}

async fn rename_group(
    State(s): State<AppState>,
    Path(id): Path<i64>,
    ApiJson(body): ApiJson<Name>,
) -> ApiResult<i64> {
    Ok(Json(s.service.save_book_group(Some(id), &body.name).await?))
}

async fn delete_group(State(s): State<AppState>, Path(id): Path<i64>) -> ApiResult<()> {
    s.service.delete_book_group(id).await?;
    Ok(Json(()))
}

async fn book(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<Book> {
    Ok(Json(s.service.book(&id).await?))
}

async fn edit(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<BookEdit>,
) -> ApiResult<()> {
    s.service.edit_book(&id, body).await?;
    Ok(Json(()))
}

async fn remove(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<()> {
    s.service.remove_book(&id).await?;
    Ok(Json(()))
}

async fn export_file(
    State(s): State<AppState>,
    Path((id, format)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let output = s.service.export_book_file(&id, &format).await?;
    let stream = tokio_util::io::ReaderStream::with_capacity(output.file, 64 * 1024);
    Ok(Response::builder()
        .header("content-type", output.content_type)
        .header(
            "content-disposition",
            super::files::content_disposition("attachment", &output.name),
        )
        .header("content-length", output.length)
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .body(Body::from_stream(stream))
        .expect("valid response"))
}
async fn device_copy(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiQuery(input): ApiQuery<BookWindow>,
) -> ApiResult<Vec<Chapter>> {
    Ok(Json(s.service.device_chapters(&id, input).await?))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncPosition {
    position: Position,
    expected_read_at: Option<i64>,
}
async fn merge_position(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<SyncPosition>,
) -> ApiResult<i64> {
    Ok(Json(
        s.service
            .merge_book_position(&id, input.position, input.expected_read_at)
            .await?,
    ))
}
async fn parse_device_book(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(format): Path<String>,
    body: Body,
) -> Result<Response, ApiError> {
    if scope != AccessScope::Local {
        return Err(CoreError::not_found("仅支持本机文件").into());
    }
    let reader = StreamReader::new(body.into_data_stream().map_err(std::io::Error::other));
    let book = s.service.temporary_reading_copy(&format, reader).await?;
    let stream = futures_util::stream::try_unfold((book, true), |(mut book, header)| async move {
        let mut line = if header {
            serde_json::to_vec(&book.header())?
        } else {
            let batch = book.next_batch().await?;
            if batch.is_empty() {
                return Ok::<_, CoreError>(None);
            }
            serde_json::to_vec(&batch)?
        };
        line.push(b'\n');
        Ok(Some((line, (book, false))))
    });
    Ok(Response::builder()
        .header("content-type", "application/x-ndjson; charset=utf-8")
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .body(Body::from_stream(stream))
        .expect("valid stream"))
}
async fn original(
    State(s): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let info = s.service.book(&id).await?;
    if let Some(state) = info.online {
        if !state.download_allowed || !state.export_txt || state.locked > 0 {
            return Err(CoreError::bad_request("书源未开放离线保存").into());
        }
        if state.saved != info.sections {
            return Err(CoreError::conflict("请先下载全部章节").into());
        }
        let stream = futures_util::stream::try_unfold((s.service, 0_i64), move |(app, i)| {
            let id = id.clone();
            async move {
                if i >= info.sections {
                    return Ok::<_, CoreError>(None);
                }
                let chapter = app.export_chapter(&id, i).await?;
                Ok(Some((chapter, (app, i + 1))))
            }
        });
        return Response::builder()
            .header("content-type", "text/plain; charset=utf-8")
            .header(
                "content-disposition",
                super::files::content_disposition("attachment", &info.original_name),
            )
            .header("cache-control", "private, no-store")
            .header("x-content-type-options", "nosniff")
            .body(Body::from_stream(stream))
            .map_err(|_| CoreError::bad_request("生成文本失败").into());
    }
    let (name, path) = s.service.book_original(&id).await?;
    super::files::stream_file(path, name, "application/octet-stream", false, headers).await
}

async fn contents(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiQuery(q): ApiQuery<Contents>,
) -> ApiResult<Vec<Heading>> {
    Ok(Json(s.service.book_contents(&id, q.start, &q.q).await?))
}

async fn chapter(
    State(s): State<AppState>,
    Path((id, section)): Path<(String, i64)>,
) -> ApiResult<Chapter> {
    Ok(Json(s.service.book_chapter(&id, section).await?))
}

async fn position(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<Position>,
) -> ApiResult<()> {
    s.service.save_position(&id, body).await?;
    Ok(Json(()))
}

async fn marks(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<Vec<Mark>> {
    Ok(Json(s.service.book_marks(&id).await?))
}

async fn mark(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<Bookmark>,
) -> ApiResult<()> {
    s.service.add_book_mark(&id, body).await?;
    Ok(Json(()))
}

async fn unmark(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<Position>,
) -> ApiResult<()> {
    s.service.delete_book_mark(&id, body).await?;
    Ok(Json(()))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Flags {
    previous: bool,
    commit: bool,
    #[serde(rename = "compatibleOnly")]
    compatible_only: bool,
}

#[derive(Deserialize)]
struct Switch {
    enabled: bool,
    revision: i64,
}
#[derive(Deserialize)]
struct Search {
    q: String,
    page: u32,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Collect {
    token: String,
    group_id: Option<i64>,
    file: Option<usize>,
}

async fn source_examples(
    State(s): State<AppState>,
    axum::Extension(who): axum::Extension<meridian_core::models::ClientIdentity>,
) -> ApiResult<Vec<Value>> {
    let local = who.local && who.device_id.is_none() && s.auth.share_devices.is_none();
    Ok(Json(
        crate::sync::templates::books(&s.service, local).await?,
    ))
}
async fn sources(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
) -> ApiResult<Vec<SourceRow>> {
    Ok(Json(
        s.service.book_sources(scope == AccessScope::Local).await?,
    ))
}
async fn import_sources(
    State(s): State<AppState>,
    ApiQuery(flags): ApiQuery<Flags>,
    body: axum::body::Bytes,
) -> ApiResult<Report> {
    Ok(Json(
        s.service
            .import_book_rules(body.to_vec(), flags.commit, flags.compatible_only)
            .await?,
    ))
}
async fn remote(
    State(s): State<AppState>,
    ApiJson(body): ApiJson<Source>,
) -> ApiResult<Vec<Value>> {
    Ok(Json(s.service.remote_source_json(&body.path).await?))
}
async fn suggest(State(s): State<AppState>, ApiJson(body): ApiJson<Source>) -> ApiResult<Value> {
    Ok(Json(s.service.suggest_book_source(&body.path).await?))
}
async fn raw(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiQuery(flags): ApiQuery<Flags>,
) -> ApiResult<Value> {
    uuid::Uuid::parse_str(&id).map_err(|_| CoreError::bad_request("无效书源 ID"))?;
    Ok(Json(s.service.source_json(&id, flags.previous).await?))
}
async fn enable(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<Switch>,
) -> ApiResult<()> {
    s.service
        .switch_source(&id, body.enabled, body.revision)
        .await?;
    Ok(Json(()))
}
async fn remove_source(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<()> {
    s.service.remove_source(&id).await?;
    Ok(Json(()))
}
async fn search(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<Search>,
) -> ApiResult<Vec<Entry>> {
    s.service
        .check_book_source_access(&id, scope == AccessScope::Local)
        .await?;
    Ok(Json(
        s.service.source_search(&id, &body.q, body.page).await?,
    ))
}

fn require_catalog_admin(
    who: &meridian_core::models::ClientIdentity,
    scope: AccessScope,
) -> Result<(), CoreError> {
    if who.local && who.device_id.is_none() && scope == AccessScope::Local {
        Ok(())
    } else {
        Err(CoreError::forbidden("仅限本机管理员管理公开书目索引"))
    }
}

async fn search_book_catalog(
    State(s): State<AppState>,
    ApiJson(query): ApiJson<CatalogQuery>,
) -> Result<Response, ApiError> {
    let source = validate_catalog_query(&query)?;
    if let Some(source) = source {
        s.service.check_book_source_access(&source, false).await?;
    }
    let page = s.service.search_book_catalog(query).await?;
    Ok(([("cache-control", "private, no-store")], Json(page)).into_response())
}

// Keep parameter errors ahead of source visibility checks, in the same order
// and shape as the public search contract.
fn validate_catalog_query(query: &CatalogQuery) -> Result<Option<String>, CoreError> {
    let q = query.q.trim();
    let chars = q.chars().count();
    if !(1..=128).contains(&chars) || q.chars().any(|c| c.is_control() && !c.is_whitespace()) {
        return Err(CoreError::bad_request(
            "搜索词需为 1 到 128 个字符，不含控制字符",
        ));
    }
    if !(1..=60).contains(&query.limit.unwrap_or(30)) {
        return Err(CoreError::bad_request("每页数量需在 1 到 60 之间"));
    }
    let source = optional_catalog_filter(query.source_id.as_deref(), "书源筛选参数不正确")?;
    optional_catalog_filter(query.group.as_deref(), "分组筛选参数不正确")?;
    Ok(source)
}

fn optional_catalog_filter(
    value: Option<&str>,
    message: &str,
) -> Result<Option<String>, CoreError> {
    match value {
        None => Ok(None),
        Some(raw) => {
            let value = raw.trim();
            if value.is_empty()
                || value.chars().count() > 128
                || value.chars().any(char::is_control)
            {
                Err(CoreError::bad_request(message))
            } else {
                Ok(Some(value.to_owned()))
            }
        }
    }
}

async fn book_catalog_status(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    axum::Extension(who): axum::Extension<meridian_core::models::ClientIdentity>,
) -> Result<Response, ApiError> {
    require_catalog_admin(&who, scope)?;
    let status: CatalogStatus = s.service.book_catalog_status().await?;
    Ok(([("cache-control", "private, no-store")], Json(status)).into_response())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct CatalogClear {
    source_id: Option<String>,
}

async fn clear_book_catalog(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    axum::Extension(who): axum::Extension<meridian_core::models::ClientIdentity>,
    ApiQuery(input): ApiQuery<CatalogClear>,
) -> Result<Response, ApiError> {
    require_catalog_admin(&who, scope)?;
    let removed = s
        .service
        .clear_book_catalog(input.source_id.as_deref())
        .await?;
    Ok((
        [("cache-control", "private, no-store")],
        Json(serde_json::json!({ "removed": removed })),
    )
        .into_response())
}

async fn preview(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<Entry>,
) -> ApiResult<Preview> {
    s.service
        .check_book_source_access(&id, scope == AccessScope::Local)
        .await?;
    Ok(Json(s.service.source_preview(&id, body).await?))
}
#[derive(Deserialize)]
struct SiteQuery {
    ticket: String,
    page: usize,
}
async fn site_page(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<SiteQuery>,
) -> ApiResult<online::SitePage> {
    s.service
        .check_book_source_access(&id, scope == AccessScope::Local)
        .await?;
    Ok(Json(
        s.service.site_page(&id, &input.ticket, input.page).await?,
    ))
}
async fn public_article(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<online::ArticleRequest>,
) -> Result<Response, ApiError> {
    s.service
        .check_book_source_access(&id, scope == AccessScope::Local)
        .await?;
    let data = s.service.public_site_article(&id, &input).await?;
    Ok(([("cache-control", "private, no-store")], Json(data)).into_response())
}
#[derive(Deserialize)]
struct MatchQuery {
    ticket: String,
    chapter: Option<String>,
}
async fn reading_versions(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<MatchQuery>,
) -> ApiResult<Vec<online::ReadingVersion>> {
    s.service
        .check_book_source_access(&id, scope == AccessScope::Local)
        .await?;
    Ok(Json(
        s.service
            .readable_versions(&id, &input.ticket, input.chapter.as_deref())
            .await?,
    ))
}
#[derive(Deserialize)]
struct VersionQuery {
    source: String,
    ticket: String,
    #[serde(default)]
    remove: bool,
}
async fn associate_version(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<VersionQuery>,
) -> ApiResult<()> {
    s.service
        .check_book_source_access(&input.source, scope == AccessScope::Local)
        .await?;
    s.service
        .set_reading_version(&input.source, &input.ticket, &id, input.remove)
        .await?;
    Ok(Json(()))
}

async fn excerpt(State(s): State<AppState>, Path(token): Path<String>) -> ApiResult<String> {
    Ok(Json(s.service.source_excerpt(&token).await?))
}
async fn collect(
    State(s): State<AppState>,
    ApiJson(body): ApiJson<Collect>,
) -> ApiResult<Imported> {
    Ok(Json(
        s.service
            .collect_online(&body.token, body.group_id, body.file)
            .await?,
    ))
}
async fn refresh(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<usize> {
    Ok(Json(s.service.refresh_online(&id).await?))
}
async fn cache(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<()> {
    s.service.start_book_download(&id).await?;
    Ok(Json(()))
}
async fn pause(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<()> {
    s.service.pause_book_download(&id).await?;
    Ok(Json(()))
}
async fn follow(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(enabled): ApiJson<bool>,
) -> ApiResult<()> {
    s.service.follow_book(&id, enabled).await?;
    Ok(Json(()))
}
async fn clear(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<()> {
    s.service.clear_book_cache(&id).await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
struct Browse {
    channel: usize,
    page: u32,
    revision: i64,
    #[serde(default)]
    refresh: bool,
}
#[derive(Deserialize)]
struct Cover {
    key: String,
}
#[derive(Deserialize)]
struct Priority {
    priority: i64,
    revision: i64,
}
#[derive(Deserialize)]
struct Chapters {
    first: i64,
    last: i64,
}

async fn menu(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
) -> ApiResult<online::SourceMenu> {
    s.service
        .check_book_source_access(&id, scope == AccessScope::Local)
        .await?;
    Ok(Json(s.service.source_menu(&id).await?))
}
async fn explore(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<Browse>,
) -> ApiResult<online::BrowseFeed> {
    s.service
        .check_book_source_access(&id, scope == AccessScope::Local)
        .await?;
    Ok(Json(
        s.service
            .browse_source(
                &id,
                input.channel,
                input.page,
                input.revision,
                input.refresh,
            )
            .await?,
    ))
}
async fn cover(
    State(s): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiQuery(input): ApiQuery<Cover>,
) -> Result<Response, ApiError> {
    s.service
        .check_book_source_access(&id, scope == AccessScope::Local)
        .await?;
    let (mime, data) = s.service.book_cover(&id, &input.key).await?;
    Response::builder()
        .header("content-type", mime)
        .header("cache-control", "private, max-age=1200")
        .header("vary", "Authorization")
        .header("x-content-type-options", "nosniff")
        .body(Body::from(data))
        .map_err(|_| CoreError::bad_request("封面响应生成失败").into())
}
async fn priority(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<Priority>,
) -> ApiResult<()> {
    s.service
        .prioritize_source(&id, input.revision, input.priority)
        .await?;
    Ok(Json(()))
}
async fn range(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<Chapters>,
) -> ApiResult<()> {
    s.service
        .download_book_range(&id, Some((input.first, input.last)))
        .await?;
    Ok(Json(()))
}
async fn auto_download(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(on): ApiJson<bool>,
) -> ApiResult<()> {
    s.service.auto_download_follow(&id, on).await?;
    Ok(Json(()))
}
async fn editions(
    State(s): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Vec<online::Edition>> {
    Ok(Json(s.service.book_editions(&id).await?))
}
async fn edition_plan(
    State(s): State<AppState>,
    Path((id, to)): Path<(String, String)>,
) -> ApiResult<online::TransferPlan> {
    Ok(Json(s.service.plan_edition(&id, &to).await?))
}
async fn change_edition(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(input): ApiJson<online::TransferPlan>,
) -> ApiResult<()> {
    s.service.switch_edition(&id, input).await?;
    Ok(Json(()))
}
