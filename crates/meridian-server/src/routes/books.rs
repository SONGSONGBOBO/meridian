use crate::{
    error::{ApiError, ApiJson, ApiQuery, ApiResult, ApiScope},
    http::AppState,
};
use axum::{
    body::Body,
    extract::{Path, State},
    http::HeaderMap,
    response::Response,
    routing::{get, patch, post},
    Json, Router,
};
use futures_util::TryStreamExt;
use meridian_core::models::AccessScope;
use meridian_core::{modules::books::*, CoreError};
use online::{Entry, Preview, Report, SourceRow};
use serde::Deserialize;
use serde_json::Value;
use tokio_util::io::StreamReader;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/books/sources", get(sources))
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
        .route("/api/books/sources/{id}/search", post(search))
        .route("/api/books/sources/{id}/preview", post(preview))
        .route("/api/books/excerpt/{token}", post(excerpt))
        .route("/api/books/collect", post(collect))
        .route("/api/books/{id}/refresh", post(refresh))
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

async fn original(
    State(s): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let info = s.service.book(&id).await?;
    if let Some(state) = info.online {
        if state.cached != info.sections {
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
    Path(id): Path<String>,
    ApiJson(body): ApiJson<Search>,
) -> ApiResult<Vec<Entry>> {
    Ok(Json(
        s.service.source_search(&id, &body.q, body.page).await?,
    ))
}
async fn preview(
    State(s): State<AppState>,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<Entry>,
) -> ApiResult<Preview> {
    Ok(Json(s.service.source_preview(&id, body).await?))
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
