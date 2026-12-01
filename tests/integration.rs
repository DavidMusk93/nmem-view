use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use http_body_util::BodyExt;
use nmem_view::auth::{
    compute_totp_for_step, decode_base32_secret, generate_totp_secret, TOTP_PERIOD_SECS,
};
use nmem_view::demo::seed_demo_db;
use nmem_view::edge_db::{unix_ms_now, ChangeEvent, EdgeDb};
use nmem_view::server::{build_router, normalize_base_path, AppState};
use nmem_view::state_db::StateDb;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tempfile::tempdir;
use tokio::sync::broadcast;
use tower::ServiceExt;

fn setup_test_app(
    auth_secret: Option<String>,
    readonly: bool,
) -> (tempfile::TempDir, axum::Router, EdgeDb, std::path::PathBuf) {
    setup_test_app_with_base(auth_secret, readonly, "")
}

fn setup_test_app_with_base(
    auth_secret: Option<String>,
    readonly: bool,
    base_path: &str,
) -> (tempfile::TempDir, axum::Router, EdgeDb, std::path::PathBuf) {
    let dir = tempdir().unwrap();
    let edge_path = dir.path().join("store.sqlite3");
    let state_path = dir.path().join("state.sqlite3");
    seed_demo_db(&edge_path, true).unwrap();

    let edge_db = EdgeDb::open(&edge_path, readonly).unwrap();
    let state_db = StateDb::open(&state_path).unwrap();
    let (events_tx, _) = broadcast::channel::<ChangeEvent>(64);

    let app_state = AppState {
        edge_db: edge_db.clone(),
        state_db,
        totp_secret: auth_secret,
        session_ttl_hours: 24,
        secure_cookie: false,
        public_url: Some("https://view.example.test".to_string()),
        events_tx,
        failed_logins: Arc::new(Mutex::new(VecDeque::new())),
    };
    let router = build_router(app_state, base_path);
    (dir, router, edge_db, edge_path)
}

async fn json_body(resp: axum::response::Response) -> Value {
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn triggers_capture_edge_writes_and_readonly_falls_back() {
    let (_dir, _app, edge_db, edge_path) = setup_test_app(None, false);
    assert!(edge_db.triggers_installed());
    let (seq0, gen0) = edge_db.current_watermark().unwrap();

    // Simulate nmem-edge writing a new memory directly into store.sqlite3
    let conn = Connection::open(&edge_path).unwrap();
    let digest = "a".repeat(64);
    conn.execute(
        "INSERT INTO canonical_objects(
            edge_id, space_id, object_type, canonical_json, canonical_digest,
            origin, generation, recorded_at_unix_ms, event_start, created_at_unix_ms, updated_at_unix_ms
         ) VALUES ('mem_live_1', 'default', 'Memory', '{\"title\":\"Live Test\",\"content\":\"# Live\\n\\n## 一句话结论\\nOK\"}', ?1, 'local', 99, 1700000000000, NULL, 1700000000000, 1700000000000)",
        [digest],
    )
    .unwrap();

    let (events, seq1, _gen1) = edge_db.poll_changes(seq0, gen0).unwrap();
    assert!(seq1 > seq0);
    assert!(events
        .iter()
        .any(|e| e.table_name == "canonical_objects" && e.entity_id == "mem_live_1"));

    // Verify read-only mode detects store_generation bump without installing triggers
    let (_dir2, _app2, ro_db, ro_path) = setup_test_app(None, true);
    assert!(!ro_db.triggers_installed());
    let (rseq0, rgen0) = ro_db.current_watermark().unwrap();
    let conn2 = Connection::open(&ro_path).unwrap();
    conn2
        .execute(
            "UPDATE store_metadata SET value = '999' WHERE key = 'store_generation'",
            [],
        )
        .unwrap();
    let (revents, _rseq1, rgen1) = ro_db.poll_changes(rseq0, rgen0).unwrap();
    assert_eq!(rgen1, 999);
    assert_eq!(revents.len(), 1);
    assert_eq!(revents[0].op, "generation_advance");
}

#[tokio::test]
async fn totp_auth_replay_guard_and_ttl_share_flow() {
    let secret = generate_totp_secret();
    let (_dir, app, _edge_db, _edge_path) = setup_test_app(Some(secret.clone()), false);

    // 1. Unauthenticated API call is rejected
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/memories")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

    // 2. Login with valid TOTP code
    let now_secs = (unix_ms_now() / 1000) as u64;
    let step = now_secs / TOTP_PERIOD_SECS;
    let secret_bytes = decode_base32_secret(&secret).unwrap();
    let code = compute_totp_for_step(&secret_bytes, step).unwrap();

    let login_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(r#"{{"code":"{code}"}}"#)))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(login_resp.status(), StatusCode::OK);
    let cookie = login_resp
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();

    // 3. Replaying the same TOTP code in the same 30s window is rejected
    let replay_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(r#"{{"code":"{code}"}}"#)))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), StatusCode::UNAUTHORIZED);

    // 4. Authenticated memory list + structure inference + evolution status
    let list_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/memories")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(list_resp.status(), StatusCode::OK);
    let list_json = json_body(list_resp).await;
    assert_eq!(list_json["total"], 5);

    // Check mem_lint_v1 is marked superseded by mem_lint_v2
    let items = list_json["items"].as_array().unwrap();
    let lint_v1 = items
        .iter()
        .find(|i| i["edge_id"] == "mem_lint_v1")
        .unwrap();
    assert_eq!(lint_v1["evolution"]["status"], "superseded");
    let edge_arch = items
        .iter()
        .find(|i| i["edge_id"] == "mem_edge_arch_v1")
        .unwrap();
    assert_eq!(edge_arch["structure"]["schema_tier"], "full");
    assert_eq!(edge_arch["structure"]["has_ascii_diagram"], true);
    assert_eq!(edge_arch["structure"]["has_latex"], true);

    // 5. Single-memory relation graph
    let graph_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/memories/mem_view_design_v1/graph?depth=2")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(graph_resp.status(), StatusCode::OK);
    let graph_json = json_body(graph_resp).await;
    assert!(graph_json["nodes"].as_array().unwrap().len() >= 4);
    assert!(graph_json["edges"].as_array().unwrap().len() >= 3);

    // 6. Create TTL share link with max_views = 1
    let share_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/memories/mem_view_design_v1/shares")
                .header(header::COOKIE, &cookie)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"ttl_seconds":3600,"label":"review","max_views":1,"include_graph":true}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(share_resp.status(), StatusCode::CREATED);
    let share_json = json_body(share_resp).await;
    let share_token = share_json["token"].as_str().unwrap().to_string();
    assert!(share_json["url"]
        .as_str()
        .unwrap()
        .starts_with("https://view.example.test/s/"));

    // 7. Public share access works WITHOUT auth cookie (1st view succeeds)
    let pub_resp1 = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/shares/public/{share_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pub_resp1.status(), StatusCode::OK);
    let pub_json = json_body(pub_resp1).await;
    assert_eq!(
        pub_json["memory"]["summary"]["edge_id"],
        "mem_view_design_v1"
    );
    assert_eq!(pub_json["share"]["view_count"], 1);
    assert!(pub_json["graph"]["nodes"].as_array().unwrap().len() >= 2);

    // 8. 2nd view hits max_views limit -> 410 Gone
    let pub_resp2 = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/shares/public/{share_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pub_resp2.status(), StatusCode::GONE);
}

#[test]
fn normalizes_configured_base_paths() {
    assert_eq!(normalize_base_path(""), "");
    assert_eq!(normalize_base_path("   "), "");
    assert_eq!(normalize_base_path("/"), "");
    assert_eq!(normalize_base_path("nmem-view"), "/nmem-view");
    assert_eq!(normalize_base_path("/nmem-view/"), "/nmem-view");
    assert_eq!(normalize_base_path("/a/b/"), "/a/b");
}

#[tokio::test]
async fn sub_path_deployment_routes_under_prefix_only() {
    let (_dir, app, _edge_db, _edge_path) = setup_test_app_with_base(None, false, "/nmem-view");

    let prefixed = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/nmem-view/api/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(prefixed.status(), StatusCode::OK);
    assert_eq!(
        prefixed
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/json")
    );

    let prefixed_spa = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/nmem-view/")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(prefixed_spa.status(), StatusCode::OK);
    assert_eq!(
        prefixed_spa
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/html; charset=utf-8")
    );

    let unprefixed = app
        .oneshot(
            Request::builder()
                .uri("/api/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unprefixed.status(), StatusCode::NOT_FOUND);
}
