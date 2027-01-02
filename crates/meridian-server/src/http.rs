//! Router assembly, route-level state and HTTP unit tests.

use crate::assets::static_handler;
use crate::middleware::{cors_layer, inject_access_scope, require_token, AuthState};
#[cfg(feature = "clipboard")]
use crate::routes::clipboard;
#[cfg(feature = "library")]
use crate::routes::library;
#[cfg(feature = "videos")]
use crate::routes::media;
#[cfg(any(feature = "library", feature = "videos"))]
use crate::routes::sources;
#[cfg(feature = "downloads")]
use crate::routes::{downloads, history, parse};
use crate::routes::{files, system};
use axum::extract::DefaultBodyLimit;
use axum::http::header::{CONTENT_ENCODING, CONTENT_TYPE};
use axum::http::{Extensions, HeaderMap, StatusCode, Version};
use axum::middleware;
#[cfg(feature = "downloads")]
use axum::routing::delete;
#[cfg(feature = "clipboard")]
use axum::routing::patch;
use axum::routing::{get, post};
use axum::Router;
use meridian_core::models::AccessScope;
use meridian_core::models::ServerMeta;
use meridian_core::modules::files::manage::MAX_TEXT_EDIT_BYTES;
use meridian_core::platform::share::ShareDeviceStore;
use meridian_core::AppService;
use std::sync::Arc;
use tower_http::compression::CompressionLayer;

#[derive(Clone)]
pub struct AppState {
    pub service: AppService,
    pub(crate) auth: AuthState,
    pub(crate) meta: ServerMeta,
    #[cfg(feature = "vision")]
    pub(crate) vision: crate::vision::Vision,
}

#[derive(Clone)]
pub(crate) struct DirectoryView(pub Arc<Vec<meridian_core::modules::files::access::RemoteRoot>>);

/// Extract the request's file service, never changing the global service or other requests.
pub(crate) struct FileState(pub AppState);

impl axum::extract::FromRequestParts<AppState> for FileState {
    type Rejection = std::convert::Infallible;
    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let mut scoped = state.clone();
        if let Some(view) = parts.extensions.get::<DirectoryView>() {
            scoped.service = state.service.with_directory_roots(view.0.clone());
        }
        Ok(Self(scoped))
    }
}

#[cfg(feature = "vision")]
impl axum::extract::FromRef<AppState> for crate::vision::VisionState {
    fn from_ref(state: &AppState) -> Self {
        crate::vision::VisionState::new(state.vision.clone(), state.service.vision_shutdown())
    }
}

/// Compress static assets and JSON responses only. SSE (`text/event-stream`),
/// range/partial responses, media streams, already-encoded bodies and errors
/// are left untouched.
pub(crate) fn should_compress(
    status: StatusCode,
    _version: Version,
    headers: &HeaderMap,
    _extensions: &Extensions,
) -> bool {
    if !status.is_success()
        || status == StatusCode::PARTIAL_CONTENT
        || status == StatusCode::NO_CONTENT
    {
        return false;
    }
    if headers.contains_key(CONTENT_ENCODING) {
        return false;
    }
    let Some(content_type) = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        mime.as_str(),
        "application/json"
            | "application/javascript"
            | "application/manifest+json"
            | "text/javascript"
            | "text/css"
            | "text/html"
            | "text/xml"
            | "application/xml"
            | "image/svg+xml"
    )
}

pub fn build_router(
    service: AppService,
    token: Option<String>,
    share_devices: Option<Arc<ShareDeviceStore>>,
    access_mode: Option<AccessScope>,
    meta: ServerMeta,
    cors_origins: Vec<String>,
) -> Router {
    #[cfg(feature = "vision")]
    let vision = crate::vision::Vision::new(&service);
    let state = AppState {
        service,
        auth: AuthState {
            token: token.clone(),
            share_devices,
        },
        meta,
        #[cfg(feature = "vision")]
        vision,
    };
    let api = Router::new()
        .merge(crate::sync::routes())
        .route("/api/health", get(system::health))
        .route("/api/capabilities", get(system::capabilities))
        .route("/api/system", get(system::system))
        .route("/api/share-groups", get(crate::groups::list))
        .route(
            "/api/share-groups/launch",
            axum::routing::post(crate::groups::launch),
        )
        .route("/api/system/dirs", get(system::list_dirs))
        .route("/api/events", get(system::events))
        .route(
            "/api/settings",
            get(system::get_settings).patch(system::patch_settings),
        )
        .route(
            "/api/files",
            get(files::list_files).delete(files::delete_entry),
        )
        .route("/api/files/mkdir", post(files::create_folder))
        .route("/api/files/upload", post(files::upload_file))
        .route("/api/files/uploads", post(files::start_upload))
        .route(
            "/api/files/uploads/{id}",
            axum::routing::put(files::upload_chunk).delete(files::cancel_upload),
        )
        .route(
            "/api/files/uploads/{id}/complete",
            post(files::finish_upload),
        )
        .route("/api/files/rename", post(files::rename_entry))
        .route(
            "/api/files/text",
            get(files::read_text_file)
                .post(files::write_text_file)
                // A JSON-escaped control character can occupy six bytes.
                .layer(DefaultBodyLimit::max(MAX_TEXT_EDIT_BYTES * 6 + 32 * 1024)),
        )
        .route("/api/files/search", get(files::search_files))
        .route(
            "/api/search/index",
            get(files::search_index_status).post(files::search_index_command),
        )
        .route(
            "/api/search/index/cover-cache",
            get(files::search_index_cover_cache),
        )
        .route("/api/files/facets", get(files::file_facets))
        .route("/api/files/raw", get(files::raw_file))
        .route("/api/media/info", get(files::media_info))
        .route("/api/files/thumb", get(files::file_thumbnail))
        .route("/api/files/tags/add", post(files::add_file_tag))
        .route("/api/files/tags/remove", post(files::remove_file_tag));
    #[cfg(feature = "books")]
    let api = api.merge(crate::routes::books::routes());
    #[cfg(feature = "music")]
    let api = api.merge(crate::routes::music::routes(&state.service));
    #[cfg(feature = "videos")]
    let (live_api, live_media) = crate::routes::live::routes(&state.service);
    #[cfg(feature = "videos")]
    let api = api.merge(live_api);
    #[cfg(feature = "videos")]
    let (vod_api, vod_media) = crate::routes::vod::routes(&state.service);
    #[cfg(feature = "videos")]
    let api = api.merge(vod_api);
    #[cfg(any(feature = "downloads", feature = "library"))]
    let api = api.route("/api/videos/{id}/thumb", get(files::video_thumbnail));
    #[cfg(feature = "downloads")]
    let api = api
        .route("/api/overview", get(system::overview))
        .route("/api/tools/detect", post(system::detect_tools))
        .route("/api/tools/install", post(system::install_tool))
        .route(
            "/api/parse-items",
            get(parse::list_parses).post(parse::enqueue_parses),
        )
        .route(
            "/api/parse-items/clear-finished",
            post(parse::clear_finished_parses),
        )
        .route("/api/parse-items/{id}/attempts", get(parse::attempts))
        .route("/api/parse-items/{id}/retry", post(parse::retry_parse))
        .route("/api/parse-items/{id}/cancel", post(parse::cancel_parse))
        .route("/api/parse-items/{id}", delete(parse::remove_parse))
        .route("/api/downloads", get(downloads::list_downloads))
        .route(
            "/api/downloads/policy",
            get(downloads::policy).put(downloads::save_policy),
        )
        .route(
            "/api/downloads/storage",
            get(downloads::storage).delete(downloads::clean_storage),
        )
        .route(
            "/api/downloads/{id}/control/{action}",
            post(downloads::control),
        )
        .route("/api/downloads/check", post(downloads::check_duplicates))
        .route("/api/downloads/start", post(downloads::start_download))
        .route(
            "/api/downloads/duplicates/refresh",
            post(downloads::refresh_duplicate),
        )
        .route(
            "/api/downloads/duplicates/replace",
            post(downloads::replace_duplicate),
        )
        .route(
            "/api/downloads/{id}/cancel",
            post(downloads::cancel_download),
        )
        .route("/api/downloads/{id}/retry", post(downloads::retry_download))
        .route(
            "/api/history/parse",
            get(history::parse_history).delete(history::clear_parse_history),
        )
        .route(
            "/api/history/parse/{id}",
            delete(history::remove_parse_history),
        )
        .route(
            "/api/history/downloads",
            get(history::download_history).delete(history::clear_download_history),
        )
        .route(
            "/api/history/downloads/{id}",
            delete(history::remove_download_history),
        );
    #[cfg(feature = "library")]
    let api = api
        .route("/api/library", get(library::list_library))
        .route(
            "/api/library/scan",
            get(library::scan_status).post(library::scan_library),
        )
        .route("/api/library/{id}", get(library::get_library));
    #[cfg(feature = "videos")]
    let api = api
        .route("/api/media/videos", get(media::list_videos))
        .route("/api/media/folder", get(media::list_folder));
    #[cfg(any(feature = "library", feature = "videos"))]
    let api = api
        .route(
            "/api/media/sources",
            get(sources::media_source_status).put(sources::save_media_sources),
        )
        .route("/api/media/index", post(sources::media_index_action));
    #[cfg(feature = "clipboard")]
    let api = api
        .route(
            "/api/clipboard",
            get(clipboard::list_clipboard)
                .post(clipboard::create_clipboard_item)
                .delete(clipboard::clear_clipboard),
        )
        .route(
            "/api/clipboard/settings",
            get(clipboard::clipboard_settings).patch(clipboard::patch_clipboard_settings),
        )
        .route(
            "/api/clipboard/{id}",
            patch(clipboard::update_clipboard_item).delete(clipboard::delete_clipboard_item),
        );
    #[cfg(feature = "vision")]
    let api = api.merge(crate::vision::router::<AppState>());
    let api = api
        .layer(middleware::from_fn_with_state(
            state.service.clone(),
            crate::middleware::workspace_precondition,
        ))
        .layer(middleware::from_fn_with_state(
            state.auth.clone(),
            require_token,
        ))
        .layer(middleware::from_fn_with_state(
            access_mode,
            inject_access_scope,
        ));

    // Native video elements cannot attach a bearer to every HLS subrequest.
    // Only capability-scoped, short-lived media reads have their own authentication.
    #[cfg(feature = "videos")]
    let api = api.merge(live_media);
    #[cfg(feature = "videos")]
    let api = api.merge(vod_media);
    Router::new()
        .merge(api)
        .merge(crate::groups::pairing())
        .merge(crate::sync::exchange_routes())
        .fallback(static_handler)
        .layer(cors_layer(cors_origins))
        .layer(
            CompressionLayer::new()
                .gzip(true)
                .br(true)
                .compress_when(should_compress),
        )
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routes::files::{content_disposition, parse_range_header, RangePlan};

    #[test]
    fn range_parser_handles_common_forms_and_rejects_invalid() {
        assert!(matches!(parse_range_header(None, 100), RangePlan::Full));
        assert!(matches!(
            parse_range_header(Some("bytes=0-9"), 100),
            RangePlan::Partial(0, 9)
        ));
        assert!(matches!(
            parse_range_header(Some("bytes=90-"), 100),
            RangePlan::Partial(90, 99)
        ));
        assert!(matches!(
            parse_range_header(Some("bytes=-10"), 100),
            RangePlan::Partial(90, 99)
        ));
        assert!(matches!(
            parse_range_header(Some("bytes=50-200"), 100),
            RangePlan::Partial(50, 99)
        ));
        for bad in [
            "items=0-1",
            "bytes=100-101",
            "bytes=9-2",
            "bytes=0-1,4-5",
            "bytes=-0",
            "nonsense",
        ] {
            assert!(
                matches!(parse_range_header(Some(bad), 100), RangePlan::Invalid),
                "{bad}"
            );
        }
        assert!(matches!(
            parse_range_header(Some("bytes=0-0"), 0),
            RangePlan::Invalid
        ));
    }

    #[test]
    fn content_disposition_encodes_unicode_names() {
        let header = content_disposition("attachment", "作者 - 视频 [abc].mp4");
        assert!(header.starts_with("attachment; filename=\""));
        assert!(header.contains("filename*=UTF-8''"));
        assert!(!header.contains('\n'));
        let header = content_disposition("inline", "a\"b.mp4");
        assert!(
            !header[..header.find("filename*=").unwrap()].contains('"')
                || header.contains("filename=\"a_b.mp4\"")
        );
    }

    #[test]
    fn compression_predicate_targets_assets_and_json_only() {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, "application/json".parse().unwrap());
        assert!(should_compress(
            StatusCode::OK,
            Version::HTTP_11,
            &headers,
            &Extensions::new()
        ));
        headers.insert(CONTENT_TYPE, "text/event-stream".parse().unwrap());
        assert!(!should_compress(
            StatusCode::OK,
            Version::HTTP_11,
            &headers,
            &Extensions::new()
        ));
        headers.insert(CONTENT_TYPE, "video/mp4".parse().unwrap());
        assert!(!should_compress(
            StatusCode::OK,
            Version::HTTP_11,
            &headers,
            &Extensions::new()
        ));
        headers.insert(CONTENT_TYPE, "application/json".parse().unwrap());
        assert!(!should_compress(
            StatusCode::PARTIAL_CONTENT,
            Version::HTTP_11,
            &headers,
            &Extensions::new()
        ));
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        assert!(!should_compress(
            StatusCode::OK,
            Version::HTTP_11,
            &headers,
            &Extensions::new()
        ));
    }
}
