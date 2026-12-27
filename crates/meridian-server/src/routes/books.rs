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
use meridian_core::{modules::books::*, CoreError};
use serde::Deserialize;
use tokio_util::io::StreamReader;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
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
