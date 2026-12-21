use crate::auth::verify_totp;
use crate::edge_db::{unix_ms_now, ChangeEvent, EdgeDb, MemoryListQuery, ScanBusy, ScanTimeout};
use crate::state_db::{ShareConsumeOutcome, ShareLinkRecord, StateDb};
use crate::upgrade::{self, UpgradeRuntime};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::Extension;
use axum::{Json, Router};
use rust_embed::Embed;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_stream::wrappers::{errors::BroadcastStreamRecvError, BroadcastStream};
use tokio_stream::StreamExt;
use tower_http::compression::CompressionLayer;
use tower_http::trace::TraceLayer;

const SESSION_COOKIE_NAME: &str = "nmem_view_session";
const MAX_LOGIN_ATTEMPTS_PER_WINDOW: usize = 8;
const LOGIN_WINDOW: Duration = Duration::from_secs(300);
/// A health probe must always answer. The UI polls it, the d2 watchdog treats it
/// as the liveness signal, and a replica stuck on a slow disk must look
/// "degraded" instead of hanging (2026-12-21: 9 tokio workers wedged in SQLite
/// page faults left the process `active` but unreachable for 41h).
const HEALTH_DB_BUDGET: Duration = Duration::from_secs(2);

#[derive(Embed)]
#[folder = "web/dist"]
struct WebAssets;

#[derive(Clone)]
pub struct AppState {
    pub edge_db: EdgeDb,
    pub state_db: StateDb,
    pub totp_secret: Option<String>,
    pub session_ttl_hours: u64,
    /// Idle window: activity renews the session, inactivity expires it.
    pub session_idle_minutes: u64,
    /// Minimum gap between cookie refreshes while active.
    pub session_renew_secs: u64,
    pub secure_cookie: bool,
    pub public_url: Option<String>,
    pub events_tx: broadcast::Sender<ChangeEvent>,
    pub failed_logins: Arc<Mutex<VecDeque<Instant>>>,
    pub upgrade: UpgradeRuntime,
    /// Serve SSE at all; when false the stream endpoint answers 204 so clients
    /// degrade to the poll/pull path instead of reconnecting forever.
    pub sse_enabled: bool,
}

impl AppState {
    pub fn auth_enabled(&self) -> bool {
        self.totp_secret.is_some()
    }

    fn extract_session_token(&self, headers: &HeaderMap) -> Option<String> {
        let cookie_header = headers.get(header::COOKIE)?.to_str().ok()?;
        for part in cookie_header.split(';') {
            let trimmed = part.trim();
            if let Some(val) = trimmed.strip_prefix(&format!("{SESSION_COOKIE_NAME}=")) {
                let v = val.trim();
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
        None
    }

    fn is_authenticated(&self, headers: &HeaderMap) -> bool {
        if !self.auth_enabled() {
            return true;
        }
        let Some(token) = self.extract_session_token(headers) else {
            return false;
        };
        self.state_db
            .touch_session_throttled(
                &token,
                self.session_idle_ms(),
                self.session_ttl_hours,
                self.session_renew_ms(),
            )
            .map(|touch| touch.valid)
            .unwrap_or(false)
    }

    fn session_renew_ms(&self) -> i64 {
        (self.session_renew_secs as i64) * 1000
    }

    fn session_idle_ms(&self) -> i64 {
        (self.session_idle_minutes.clamp(1, 24 * 365) as i64) * 60_000
    }

    fn session_cookie(&self, token: &str) -> String {
        let max_age = self.session_idle_minutes.clamp(1, 24 * 365) * 60;
        let secure_attr = if self.secure_cookie { "; Secure" } else { "" };
        format!(
            "{SESSION_COOKIE_NAME}={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{secure_attr}"
        )
    }

    fn check_login_rate_limit(&self) -> bool {
        let mut guard = self.failed_logins.lock().unwrap_or_else(|e| e.into_inner());
        let cutoff = Instant::now() - LOGIN_WINDOW;
        while guard.front().is_some_and(|t| *t < cutoff) {
            guard.pop_front();
        }
        guard.len() < MAX_LOGIN_ATTEMPTS_PER_WINDOW
    }

    fn record_failed_login(&self) {
        let mut guard = self.failed_logins.lock().unwrap_or_else(|e| e.into_inner());
        guard.push_back(Instant::now());
    }
}

/// Normalize a configured URL prefix into `""` or `/segment[/segment...]`.
/// Warn when the embedded bundle cannot work under the configured prefix.
///
/// `vite build` bakes the deployment path into `index.html` (`NMEM_VIEW_BASE_PATH`).
/// A bundle built without it references `/assets/...`, so behind a reverse proxy at
/// `/nmem-view` every script and stylesheet 404s and the page stays blank while the
/// HTML itself answers 200 — exactly the failure this check exists for.
pub fn bundle_prefix_warning(base_path: &str) -> Option<String> {
    let base = normalize_base_path(base_path);
    if base.is_empty() {
        return None;
    }
    let index = WebAssets::get("index.html")?;
    let html = std::str::from_utf8(index.data.as_ref()).ok()?;
    let broken = html.contains("src=\"/assets/")
        || html.contains("href=\"/assets/")
        || html.contains("href=\"/logo.svg\"");
    broken.then(|| {
        format!(
            "the embedded SPA was built without NMEM_VIEW_BASE_PATH={base}: its asset \
             URLs point at the server root and will 404 behind the prefix. Rebuild with \
             `(cd web && NMEM_VIEW_BASE_PATH={base} npm run build)`."
        )
    })
}

pub fn normalize_base_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    format!("/{trimmed}")
}

pub fn build_router(state: AppState, base_path: &str) -> Router {
    let base = normalize_base_path(base_path);
    let mount = |path: &str| format!("{base}{path}");
    let compressed = Router::new()
        .route(&mount("/api/health"), get(health))
        .route(&mount("/api/auth/status"), get(auth_status))
        .route(&mount("/api/auth/login"), post(auth_login))
        .route(&mount("/api/auth/logout"), post(auth_logout))
        .route(&mount("/api/shares/public/:token"), get(get_public_share))
        .route(&mount("/api/spaces"), get(list_spaces))
        .route(&mount("/api/tags"), get(list_tags))
        .route(&mount("/api/memories"), get(list_memories))
        .route(&mount("/api/memories/:id"), get(get_memory))
        .route(&mount("/api/memories/:id/graph"), get(get_memory_graph))
        .route(
            &mount("/api/memories/:id/live-relations"),
            get(get_live_relations),
        )
        .route(
            &mount("/api/memories/:id/shares"),
            get(list_memory_shares).post(create_memory_share),
        )
        .route(&mount("/api/shares/:token"), delete(revoke_share))
        .fallback(serve_spa)
        .layer(Extension(base.clone()))
        .layer(CompressionLayer::new());

    // Keep SSE route outside CompressionLayer so proxies & browsers receive
    // unbuffered chunks immediately without gzip flush stalls.
    let renewal_state = state.clone();
    Router::new()
        .route(
            &mount("/api/admin/upgrade"),
            get(upgrade_status).post(upgrade_apply),
        )
        .route(&mount("/api/events"), get(sse_events))
        .merge(compressed)
        .layer(axum::middleware::from_fn_with_state(
            renewal_state,
            renew_session_cookie,
        ))
        .layer(axum::middleware::from_fn(security_headers))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// Cheap hardening for a service that is also exposed through a tunnel/CDN.
async fn security_headers(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let live_relations = req.uri().path().ends_with("/live-relations");
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    if live_relations {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    for (name, value) in [
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_FRAME_OPTIONS, "DENY"),
    ] {
        if let Ok(value) = HeaderValue::from_str(value) {
            headers.insert(name, value);
        }
    }
    resp
}

/// Sliding session: every authenticated request records activity, and when the
/// throttle window has passed the client gets a refreshed cookie so an active
/// operator never sees a re-login. Idle sessions are dropped by the state DB.
async fn renew_session_cookie(
    State(state): State<AppState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let skip = req.uri().path().ends_with("/api/auth/logout");
    let token = if skip {
        None
    } else {
        state.extract_session_token(req.headers())
    };
    let touch = token.as_deref().and_then(|t| {
        state
            .state_db
            .touch_session_throttled(
                t,
                state.session_idle_ms(),
                state.session_ttl_hours,
                state.session_renew_ms(),
            )
            .ok()
    });

    let mut resp = next.run(req).await;
    if let (Some(token), Some(touch)) = (token.as_deref(), touch) {
        if touch.renewed {
            if let Ok(value) = HeaderValue::from_str(&state.session_cookie(token)) {
                resp.headers_mut().append(header::SET_COOKIE, value);
            }
        }
    }
    resp
}

fn require_auth(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, Json<ErrorBody>)> {
    if state.is_authenticated(headers) {
        Ok(())
    } else {
        Err((
            StatusCode::UNAUTHORIZED,
            Json(ErrorBody {
                error: "authentication required".to_string(),
            }),
        ))
    }
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

fn api_err(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<ErrorBody>) {
    (status, Json(ErrorBody { error: msg.into() }))
}

async fn health(State(state): State<AppState>) -> Response {
    // Everything the probe reads happens on one blocking connection, off the
    // reactor, under a hard budget. The old body opened ~8 read-only connections
    // inline and ran a table-scanning aggregate per request.
    let db = state.edge_db.clone();
    let snapshot = tokio::time::timeout(
        HEALTH_DB_BUDGET,
        tokio::task::spawn_blocking(move || db.health_snapshot()),
    )
    .await;

    let snapshot = match snapshot {
        Ok(Ok(Ok(snapshot))) => Some(snapshot),
        Ok(Ok(Err(err))) => {
            tracing::warn!(error = %err, "health: replica snapshot failed");
            None
        }
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "health: replica snapshot task failed");
            None
        }
        Err(_) => {
            tracing::warn!(
                budget_ms = HEALTH_DB_BUDGET.as_millis(),
                "health: replica snapshot exceeded its budget"
            );
            None
        }
    };

    let Some(snapshot) = snapshot else {
        let mut resp = (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({
                "status": "degraded",
                "db": "unavailable",
                "db_budget_ms": HEALTH_DB_BUDGET.as_millis(),
                "auth_enabled": state.auth_enabled(),
                "version": upgrade::installed_version(),
                "upgrade_watching": state.upgrade.dir.is_some(),
            })),
        )
            .into_response();
        resp.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
        return resp;
    };

    let delta_lane = crate::delta_lane::status(
        snapshot.metadata("ostore_cursor").map(str::to_string),
        snapshot.metadata("ostore_base").map(str::to_string),
        snapshot
            .metadata("ostore_applied_at_unix_ms")
            .and_then(|value| value.parse::<i64>().ok()),
        snapshot
            .metadata("ostore_last_attempt_unix_ms")
            .and_then(|value| value.parse::<i64>().ok()),
        snapshot.metadata("ostore_last_error").map(str::to_string),
        crate::delta_lane::now_unix(),
    );
    let mut edge_sync = crate::edge_sync::status().await;
    if delta_lane.as_ref().is_some_and(|lane| lane.fresh) {
        if let Some(sync) = edge_sync.as_mut() {
            sync.degraded = false;
        }
    }
    Json(serde_json::json!({
        "status": "ok",
        "db": "ok",
        "db_budget_ms": HEALTH_DB_BUDGET.as_millis(),
        "triggers_installed": snapshot.triggers_installed,
        "search_installed": snapshot.search_installed,
        "event_seq": snapshot.event_seq,
        "store_generation": snapshot.store_generation,
        "newest_write_at_unix_ms": snapshot.newest_write_at_unix_ms,
        "auth_enabled": state.auth_enabled(),
        "version": upgrade::installed_version(),
        "session_idle_minutes": state.session_idle_minutes,
        "session_renew_seconds": state.session_renew_secs,
        "session_absolute_hours": state.session_ttl_hours,
        "upgrade_watching": state.upgrade.dir.is_some(),
        "edge_sync": edge_sync,
        "delta_lane": delta_lane,
    }))
    .into_response()
}

/// Map the guarded full-scan outcomes to a retryable 503: the client should back
/// off, not queue more scans behind a slow disk.
fn full_scan_response(err: anyhow::Error) -> Response {
    let message = if err.downcast_ref::<ScanTimeout>().is_some() {
        "filtered scan exceeded its time budget; narrow the filters or retry shortly"
    } else if err.downcast_ref::<ScanBusy>().is_some() {
        "another filtered scan is already running; retry in a few seconds"
    } else {
        "could not run the filtered scan"
    };
    tracing::warn!(error = %err, "list_memories: full scan did not complete");
    let mut resp = (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(ErrorBody {
            error: message.into(),
        }),
    )
        .into_response();
    resp.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("3"));
    resp
}

async fn auth_status(State(state): State<AppState>, headers: HeaderMap) -> impl IntoResponse {
    let authenticated = state.is_authenticated(&headers);
    Json(serde_json::json!({
        "auth_enabled": state.auth_enabled(),
        "authenticated": authenticated,
        "triggers_installed": state.edge_db.triggers_installed(),
        "search_installed": state.edge_db.search_installed(),
        "public_url": state.public_url,
    }))
}

#[derive(Deserialize)]
struct LoginRequest {
    code: String,
}

async fn auth_login(
    State(state): State<AppState>,
    Json(body): Json<LoginRequest>,
) -> Result<Response, (StatusCode, Json<ErrorBody>)> {
    let Some(secret) = state.totp_secret.clone() else {
        return Ok(
            Json(serde_json::json!({ "authenticated": true, "auth_enabled": false }))
                .into_response(),
        );
    };
    if !state.check_login_rate_limit() {
        return Err(api_err(
            StatusCode::TOO_MANY_REQUESTS,
            "too many failed OTP attempts; please wait a few minutes",
        ));
    }
    let now_secs = (unix_ms_now() / 1000) as u64;
    let matched_step = verify_totp(&secret, &body.code, now_secs)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let Some(step) = matched_step else {
        state.record_failed_login();
        return Err(api_err(StatusCode::UNAUTHORIZED, "invalid OTP code"));
    };

    let fresh = state
        .state_db
        .consume_totp_step(step)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if !fresh {
        return Err(api_err(
            StatusCode::UNAUTHORIZED,
            "OTP code already used; wait for the next 30-second code",
        ));
    }

    let token = state
        .state_db
        .create_session_with_idle(state.session_ttl_hours, Some(state.session_idle_ms()))
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let cookie = state.session_cookie(&token);

    let mut resp = Json(serde_json::json!({
        "authenticated": true,
        "idle_timeout_minutes": state.session_idle_minutes,
    }))
    .into_response();
    resp.headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    Ok(resp)
}

async fn auth_logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(token) = state.extract_session_token(&headers) {
        let _ = state.state_db.delete_session(&token);
    }
    let secure_attr = if state.secure_cookie { "; Secure" } else { "" };
    let clear_cookie =
        format!("{SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0{secure_attr}");
    let mut resp = Json(serde_json::json!({ "authenticated": false })).into_response();
    resp.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&clear_cookie).unwrap(),
    );
    resp
}

async fn list_spaces(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    let db = state.edge_db.clone();
    let spaces = tokio::task::spawn_blocking(move || db.list_spaces())
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(spaces))
}

#[derive(Deserialize)]
struct TagQuery {
    space_id: Option<String>,
}

async fn list_tags(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TagQuery>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    let db = state.edge_db.clone();
    let tags = tokio::task::spawn_blocking(move || db.list_tags(q.space_id.as_deref()))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(tags))
}

#[derive(Deserialize)]
struct MemoriesQueryParams {
    space_id: Option<String>,
    q: Option<String>,
    tags: Option<String>,
    unit_type: Option<String>,
    status: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

async fn list_memories(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<MemoriesQueryParams>,
) -> Result<Response, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    let tags = params
        .tags
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let query = MemoryListQuery {
        space_id: params.space_id,
        q: params.q,
        tags,
        unit_type: params.unit_type,
        evolution_status: params.status,
        limit: params.limit.unwrap_or(50),
        offset: params.offset.unwrap_or(0),
    };
    let db = state.edge_db.clone();
    let outcome = tokio::task::spawn_blocking(move || db.list_memories(&query)).await;
    let result = match outcome {
        Ok(Ok(result)) => result,
        Ok(Err(err)) => return Ok(full_scan_response(err)),
        Err(join) => return Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, join.to_string())),
    };
    let store_generation = result.store_generation;
    let mut resp = Json(result).into_response();
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=30, must-revalidate"),
    );
    if let Ok(value) = HeaderValue::from_str(&format!("\"gen-{store_generation}\"")) {
        resp.headers_mut().insert(header::ETAG, value);
    }
    Ok(resp)
}

async fn get_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    let db = state.edge_db.clone();
    let detail = tokio::task::spawn_blocking(move || db.get_memory(&id))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    match detail {
        Some(d) => {
            // The representation also contains mutable relations, labels and
            // evolution metadata. Its validator must cover the whole response.
            let bytes = serde_json::to_vec(&d)
                .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            let etag = format!("\"{:x}\"", Sha256::digest(&bytes));
            if headers
                .get(header::IF_NONE_MATCH)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.split(',').any(|candidate| candidate.trim() == etag))
            {
                return Ok(StatusCode::NOT_MODIFIED.into_response());
            }
            let mut resp = Json(d).into_response();
            let hdrs = resp.headers_mut();
            if let Ok(value) = HeaderValue::from_str(&etag) {
                hdrs.insert(header::ETAG, value);
            }
            hdrs.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=86400, must-revalidate"),
            );
            Ok(resp)
        }
        None => Err(api_err(StatusCode::NOT_FOUND, "memory not found")),
    }
}

async fn get_live_relations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    if std::env::var("NMEM_VIEW_LIVE_RELATIONS").as_deref() != Ok("true") {
        return Ok(Json(
            serde_json::json!({"source":"disabled", "relations": []}),
        ));
    }
    let db = state.edge_db.clone();
    let detail = tokio::task::spawn_blocking(move || db.get_memory(&id))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "memory not found"))?;
    if detail.summary.space_id != "default" {
        return Ok(Json(
            serde_json::json!({"source":"disabled", "relations": []}),
        ));
    }
    static LIVE_REQUESTS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    let _permit = LIVE_REQUESTS
        .get_or_init(|| tokio::sync::Semaphore::new(2))
        .try_acquire()
        .map_err(|_| api_err(StatusCode::SERVICE_UNAVAILABLE, "live relations busy"))?;
    let relations = tokio::time::timeout(
        Duration::from_secs(50),
        crate::live_relations::fetch_owner_relations(
            &detail.summary.public_id,
            &detail.summary.space_id,
        ),
    )
    .await
    .map_err(|_| api_err(StatusCode::SERVICE_UNAVAILABLE, "live relations timed out"))?
    .map_err(|error| {
        tracing::warn!(%error, "live relationship lookup failed");
        api_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "live relations unavailable",
        )
    })?;
    Ok(Json(
        serde_json::json!({"source":"owner", "relations": relations}),
    ))
}

#[derive(Deserialize)]
struct GraphQuery {
    depth: Option<usize>,
}

async fn get_memory_graph(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<GraphQuery>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    let depth = q.depth.unwrap_or(2);
    let db = state.edge_db.clone();
    let graph = tokio::task::spawn_blocking(move || db.get_memory_graph(&id, depth))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    match graph {
        Some(g) => Ok(Json(g)),
        None => Err(api_err(StatusCode::NOT_FOUND, "memory not found")),
    }
}

#[derive(Deserialize)]
struct CreateShareRequest {
    ttl_seconds: u64,
    label: Option<String>,
    max_views: Option<i64>,
    include_graph: Option<bool>,
}

#[derive(Serialize)]
struct ShareLinkResponse {
    #[serde(flatten)]
    record: ShareLinkRecord,
    url: String,
    active: bool,
}

fn format_share_response(record: ShareLinkRecord, public_url: Option<&str>) -> ShareLinkResponse {
    let now = unix_ms_now();
    let active = !record.revoked
        && record.expires_at_unix_ms > now
        && record.max_views.is_none_or(|m| record.view_count < m);
    let url = match public_url {
        Some(base) => format!("{}/s/{}", base.trim_end_matches('/'), record.token),
        None => format!("/s/{}", record.token),
    };
    ShareLinkResponse {
        record,
        url,
        active,
    }
}

async fn create_memory_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<CreateShareRequest>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    let db = state.edge_db.clone();
    let mem = tokio::task::spawn_blocking(move || db.get_memory(&id))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let Some(mem) = mem else {
        return Err(api_err(StatusCode::NOT_FOUND, "memory not found"));
    };

    let state_db = state.state_db.clone();
    let edge_id = mem.summary.edge_id.clone();
    let include_graph = body.include_graph.unwrap_or(true);
    let rec = tokio::task::spawn_blocking(move || {
        state_db.create_share(
            &edge_id,
            body.ttl_seconds,
            body.label,
            body.max_views,
            include_graph,
        )
    })
    .await
    .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    Ok((
        StatusCode::CREATED,
        Json(format_share_response(rec, state.public_url.as_deref())),
    ))
}

async fn list_memory_shares(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    let db = state.edge_db.clone();
    let mem = tokio::task::spawn_blocking(move || db.get_memory(&id))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let Some(mem) = mem else {
        return Err(api_err(StatusCode::NOT_FOUND, "memory not found"));
    };

    let state_db = state.state_db.clone();
    let edge_id = mem.summary.edge_id.clone();
    let list = tokio::task::spawn_blocking(move || state_db.list_shares_for_memory(&edge_id))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let resp: Vec<ShareLinkResponse> = list
        .into_iter()
        .map(|r| format_share_response(r, state.public_url.as_deref()))
        .collect();
    Ok(Json(resp))
}

async fn revoke_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    let state_db = state.state_db.clone();
    let revoked = tokio::task::spawn_blocking(move || state_db.revoke_share(&token))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if revoked {
        Ok(Json(serde_json::json!({ "revoked": true })))
    } else {
        Err(api_err(StatusCode::NOT_FOUND, "share link not found"))
    }
}

async fn get_public_share(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    let state_db = state.state_db.clone();
    let outcome = tokio::task::spawn_blocking(move || state_db.consume_share(&token))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let record = match outcome {
        ShareConsumeOutcome::Valid(r) => r,
        ShareConsumeOutcome::NotFound => {
            return Err(api_err(StatusCode::NOT_FOUND, "share link not found"));
        }
        ShareConsumeOutcome::Revoked => {
            return Err(api_err(StatusCode::GONE, "share link has been revoked"));
        }
        ShareConsumeOutcome::Expired => {
            return Err(api_err(StatusCode::GONE, "share link has expired"));
        }
        ShareConsumeOutcome::ViewLimitReached => {
            return Err(api_err(StatusCode::GONE, "share link view limit reached"));
        }
    };

    let db = state.edge_db.clone();
    let edge_id = record.edge_id.clone();
    let include_graph = record.include_graph;
    let (memory, graph) = tokio::task::spawn_blocking(move || {
        let m = db.get_memory(&edge_id)?;
        let g = if include_graph {
            db.get_memory_graph(&edge_id, 2)?
        } else {
            None
        };
        Ok::<_, anyhow::Error>((m, g))
    })
    .await
    .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let Some(memory) = memory else {
        return Err(api_err(
            StatusCode::NOT_FOUND,
            "shared memory no longer exists",
        ));
    };

    let remaining_seconds = ((record.expires_at_unix_ms - unix_ms_now()).max(0)) / 1000;
    Ok(Json(serde_json::json!({
        "memory": memory,
        "graph": graph,
        "share": {
            "label": record.label,
            "created_at_unix_ms": record.created_at_unix_ms,
            "expires_at_unix_ms": record.expires_at_unix_ms,
            "remaining_seconds": remaining_seconds,
            "view_count": record.view_count,
            "max_views": record.max_views,
            "include_graph": record.include_graph,
        }
    })))
}

async fn sse_events(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<ErrorBody>)> {
    require_auth(&state, &headers)?;
    if !state.sse_enabled {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let rx = state.events_tx.subscribe();
    // Connection setup reads the replica twice; keep it off the reactor and
    // bounded so a slow disk cannot pin a worker per SSE client.
    let db = state.edge_db.clone();
    let (watermark_seq, store_gen, newest_write_at) = tokio::time::timeout(
        HEALTH_DB_BUDGET,
        tokio::task::spawn_blocking(move || {
            let (seq, store_gen) = db.current_watermark().unwrap_or((0, 0));
            let newest = db.newest_write_at().unwrap_or(None);
            (seq, store_gen, newest)
        }),
    )
    .await
    .map(|joined| joined.unwrap_or((0, 0, None)))
    .unwrap_or((0, 0, None));
    let last_event_id = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok());

    let mut initial_events: Vec<Result<Event, Infallible>> = vec![Ok(Event::default()
        .event("ready")
        .id(watermark_seq.to_string())
        .retry(Duration::from_secs(3))
        .data(
            serde_json::json!({
                    "seq": watermark_seq,
                    "store_generation": store_gen,
            "newest_write_at_unix_ms": newest_write_at,
                })
            .to_string(),
        ))];

    if let Some(prev_id) = last_event_id {
        if watermark_seq > prev_id {
            initial_events.push(Ok(Event::default()
                .event("resync_required")
                .id(watermark_seq.to_string())
                .data(
                    serde_json::json!({
                                    "reason": "missed_events_on_reconnect",
                                    "seq": watermark_seq,
                                    "store_generation": store_gen,
                    "newest_write_at_unix_ms": newest_write_at,
                                })
                    .to_string(),
                )));
        }
    }

    let initial_stream = futures_util::stream::iter(initial_events);
    let live_stream = BroadcastStream::new(rx).filter_map(|item| match item {
        Ok(ev) => {
            let payload = serde_json::to_string(&ev).unwrap_or_else(|_| "{}".to_string());
            Some(Ok(Event::default()
                .event("change")
                .id(ev.seq.to_string())
                .data(payload)))
        }
        Err(BroadcastStreamRecvError::Lagged(skipped)) => {
            Some(Ok(Event::default().event("resync_required").data(
                serde_json::json!({
                    "reason": "lagged",
                    "skipped": skipped,
                })
                .to_string(),
            )))
        }
    });

    let stream = initial_stream.chain(live_stream);
    let sse = Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("ping"),
    );

    let mut resp = sse.into_response();
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-transform"),
    );
    resp.headers_mut().insert(
        header::HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    Ok(resp)
}

/// `POST /api/admin/upgrade` and `GET /api/admin/upgrade` accept either the
/// upgrade bearer token (for an external agent that has no TOTP) or a logged-in
/// session.
fn authorize_upgrade(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, Json<ErrorBody>)> {
    let Some(expected) = state.upgrade.token.as_deref().filter(|t| !t.is_empty()) else {
        return Err(api_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "upgrade endpoint disabled: NMEM_VIEW_UPGRADE_TOKEN is not set",
        ));
    };
    if let Some(bearer) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    {
        use subtle::ConstantTimeEq;
        let provided = bearer.trim().as_bytes();
        let wanted = expected.as_bytes();
        if provided.len() == wanted.len() && bool::from(provided.ct_eq(wanted)) {
            return Ok(());
        }
    }
    if state.is_authenticated(headers) {
        return Ok(());
    }
    Err(api_err(
        StatusCode::UNAUTHORIZED,
        "upgrade requires `Authorization: Bearer <NMEM_VIEW_UPGRADE_TOKEN>` or a session",
    ))
}

async fn upgrade_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<ErrorBody>)> {
    authorize_upgrade(&state, &headers)?;
    let dir = state.upgrade.dir.clone();
    let poll = state.upgrade.poll_seconds;
    let status =
        tokio::task::spawn_blocking(move || upgrade::status_blocking(dir.as_deref(), poll))
            .await
            .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(status).into_response())
}

async fn upgrade_apply(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<ErrorBody>)> {
    authorize_upgrade(&state, &headers)?;
    let Some(dir) = state.upgrade.dir.clone() else {
        return Err(api_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "no upgrade directory configured (NMEM_VIEW_UPGRADE_DIR)",
        ));
    };
    let target = state.upgrade.target.clone();

    let pending = tokio::task::spawn_blocking(move || upgrade::read_pending(&dir))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, e.to_string()))?
        .ok_or_else(|| api_err(StatusCode::CONFLICT, "no upgrade staged (MANIFEST missing)"))?;

    let staged_version = pending.version.clone();
    let applied = tokio::task::spawn_blocking(move || upgrade::apply(&pending, &target))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, e.to_string()))?;

    tracing::warn!(
        from = upgrade::installed_version(),
        to = %applied,
        "staged upgrade installed; exiting so the service manager restarts it"
    );
    // Let the response flush before the process goes away.
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        std::process::exit(0);
    });

    Ok(Json(serde_json::json!({
        "upgraded": true,
        "from": upgrade::installed_version(),
        "to": applied,
        "staged_version": staged_version,
        "restarting": true,
    }))
    .into_response())
}

async fn serve_spa(uri: Uri, Extension(base): Extension<String>) -> Response {
    let Some(rest) = uri.path().strip_prefix(base.as_str()) else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let raw_path = rest.trim_start_matches('/');
    if !raw_path.is_empty() && !raw_path.starts_with("api/") {
        if let Some(file) = WebAssets::get(raw_path) {
            let mime = mime_guess::from_path(raw_path).first_or_octet_stream();
            let mut resp = (
                StatusCode::OK,
                [(header::CONTENT_TYPE, mime.as_ref())],
                file.data,
            )
                .into_response();
            // vite emits content-hashed file names under assets/, so they can be
            // cached forever; anything else must revalidate.
            let cache_control = if raw_path.starts_with("assets/") {
                "public, max-age=31536000, immutable"
            } else {
                "public, max-age=300, must-revalidate"
            };
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static(cache_control),
            );
            return resp;
        }
    }
    match WebAssets::get("index.html") {
        Some(index) => {
            let mut resp = (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                index.data,
            )
                .into_response();
            // index.html names the current bundle: always revalidate.
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            resp
        }
        None => (
            StatusCode::SERVICE_UNAVAILABLE,
            "frontend bundle not built; run `npm run build` in web/",
        )
            .into_response(),
    }
}

#[cfg(test)]
mod bundle_prefix_tests {
    use super::bundle_prefix_warning;

    #[test]
    fn a_root_build_is_fine_without_a_prefix() {
        assert_eq!(bundle_prefix_warning(""), None);
        assert_eq!(bundle_prefix_warning("/"), None);
    }

    #[test]
    fn the_committed_bundle_matches_a_prefixed_deployment() {
        // CI builds web/dist with NMEM_VIEW_BASE_PATH=/nmem-view, so the embedded
        // bundle must reference the prefix (this is the regression that made every
        // asset 404 in production while the HTML still answered 200).
        assert_eq!(bundle_prefix_warning("/nmem-view"), None);
    }
}
