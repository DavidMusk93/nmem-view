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
        session_idle_minutes: 60,
        session_renew_secs: 300,
        secure_cookie: false,
        public_url: Some("https://view.example.test".to_string()),
        events_tx,
        failed_logins: Arc::new(Mutex::new(VecDeque::new())),
        upgrade: nmem_view::upgrade::UpgradeRuntime {
            dir: None,
            token: None,
            poll_seconds: 0,
            target: std::path::PathBuf::from("/tmp/nmem-view-test-binary"),
        },
        sse_enabled: true,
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
async fn detail_validator_changes_when_relationships_change() {
    let (_dir, app, _edge_db, edge_path) = setup_test_app(None, false);
    let conn = Connection::open(&edge_path).unwrap();
    let ids: Vec<String> = conn
        .prepare("SELECT edge_id FROM canonical_objects WHERE object_type = 'Memory' LIMIT 2")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let uri = format!("/api/memories/{}", ids[0]);
    let before = app
        .clone()
        .oneshot(Request::builder().uri(&uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let etag = before.headers()[header::ETAG].clone();
    let initial = json_body(before).await;
    let unchanged = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(&uri)
                .header(header::IF_NONE_MATCH, etag.clone())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
    conn.execute(
        "INSERT INTO relationships (relationship_id, remote_identity, from_edge_id, to_edge_id, relation_type, canonical_json, canonical_digest, generation) VALUES ('test-new-relation', 'test', ?1, ?2, 'depends_on', '{}', ?3, 1)",
        rusqlite::params![ids[0], ids[1], "a".repeat(64)],
    ).unwrap();
    let after = app
        .oneshot(
            Request::builder()
                .uri(&uri)
                .header(header::IF_NONE_MATCH, etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(after.status(), StatusCode::OK);
    let updated = json_body(after).await;
    assert_eq!(
        updated["outbound_relations"].as_array().unwrap().len(),
        initial["outbound_relations"].as_array().unwrap().len() + 1
    );
}

#[tokio::test]
async fn live_relations_are_never_http_cached() {
    let (_dir, app, _edge_db, _edge_path) = setup_test_app(None, false);
    let response = app
        .oneshot(
            Request::builder()
                .uri("/api/memories/any/live-relations")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
}

#[tokio::test]
async fn semantic_relation_uses_owner_type_and_ignores_deleted_links() {
    let (_dir, _app, edge_db, edge_path) = setup_test_app(None, false);
    let conn = Connection::open(&edge_path).unwrap();
    let ids: Vec<String> = conn
        .prepare("SELECT edge_id FROM canonical_objects WHERE object_type = 'Memory' LIMIT 2")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    for (id, status) in [
        ("semantic-active", "active"),
        ("semantic-deleted", "deleted"),
    ] {
        let payload =
            serde_json::json!({"properties": {"relation_type": "depends_on", "status": status}})
                .to_string();
        conn.execute(
            "INSERT INTO relationships (relationship_id, remote_identity, from_edge_id, to_edge_id, relation_type, canonical_json, canonical_digest, generation) VALUES (?1, 'test', ?2, ?3, 'MEMORY_RELATES_TO', ?4, ?5, 1)",
            rusqlite::params![id, ids[0], ids[1], payload, "a".repeat(64)],
        ).unwrap();
    }
    let detail = edge_db.get_memory(&ids[0]).unwrap().unwrap();
    assert_eq!(
        detail
            .outbound_relations
            .iter()
            .filter(|r| r.edge_id == ids[1] && r.relation_type == "depends_on")
            .count(),
        1
    );
    let graph = edge_db.get_memory_graph(&ids[0], 1).unwrap().unwrap();
    assert!(graph
        .edges
        .iter()
        .any(|e| e.relationship_id == "semantic-active" && e.relation_type == "depends_on"));
    assert!(!graph
        .edges
        .iter()
        .any(|e| e.relationship_id == "semantic-deleted"));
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

#[tokio::test]
async fn filtered_scan_budget_answers_retryable_503() {
    // A filtered list needs the full-scan path; on a cold page cache that reads
    // most of the store (2026-12-21: this is what wedged the replica). The scan
    // now has a deadline and answers 503 + Retry-After instead of hanging.
    let dir = tempdir().unwrap();
    let edge_path = dir.path().join("store.sqlite3");
    let state_path = dir.path().join("state.sqlite3");
    seed_demo_db(&edge_path, true).unwrap();
    let edge_db = EdgeDb::open(&edge_path, false)
        .unwrap()
        .with_full_scan_deadline(Some(std::time::Duration::ZERO))
        .with_full_scan_progress_ops(1);
    let state_db = StateDb::open(&state_path).unwrap();
    let (events_tx, _) = broadcast::channel::<ChangeEvent>(64);
    let app = build_router(
        AppState {
            edge_db: edge_db.clone(),
            state_db,
            totp_secret: None,
            session_ttl_hours: 24,
            session_idle_minutes: 60,
            session_renew_secs: 300,
            secure_cookie: false,
            public_url: None,
            events_tx,
            failed_logins: Arc::new(Mutex::new(VecDeque::new())),
            upgrade: nmem_view::upgrade::UpgradeRuntime {
                dir: None,
                token: None,
                poll_seconds: 0,
                target: std::path::PathBuf::from("/tmp/nmem-view-test-binary"),
            },
            sse_enabled: false,
        },
        "",
    );

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/memories?unit_type=fact")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        resp.headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok()),
        Some("3")
    );
    let body = json_body(resp).await;
    assert!(
        body["error"]
            .as_str()
            .unwrap_or_default()
            .contains("budget"),
        "unexpected error body: {body}"
    );

    // The paged path is untouched by the gate.
    let paged = app
        .oneshot(
            Request::builder()
                .uri("/api/memories?limit=1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(paged.status(), StatusCode::OK);
}

#[tokio::test]
async fn idle_session_expires_and_activity_renews_it() {
    use nmem_view::edge_db::unix_ms_now;
    use nmem_view::state_db::StateDb;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("state.sqlite3");
    let state_db = StateDb::open(&db_path).unwrap();
    let idle_ms = 30 * 60 * 1000i64; // 30 minute idle window

    let token = state_db
        .create_session_with_idle(24, Some(idle_ms))
        .unwrap();
    let first = state_db.touch_session(&token, idle_ms, 24).unwrap();
    assert!(first.valid, "brand new session must be valid");
    assert!(
        !first.renewed,
        "a just-created session needs no cookie refresh"
    );

    // Activity 10 minutes later is inside the idle window but past the renewal
    // throttle (5 minutes), so the client must get a refreshed cookie.
    let boot = |last_seen: i64, expires_at: i64| {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE sessions SET last_seen_unix_ms = ?1, expires_at_unix_ms = ?2",
            rusqlite::params![last_seen, expires_at],
        )
        .unwrap();
    };
    boot(
        unix_ms_now() - 10 * 60 * 1000,
        unix_ms_now() + 60 * 60 * 1000,
    );
    let renewed = state_db.touch_session(&token, idle_ms, 24).unwrap();
    assert!(renewed.valid, "active session stays valid");
    assert!(renewed.renewed, "activity should refresh the cookie");

    // Idle past the window: rejected, and the row is dropped.
    boot(
        unix_ms_now() - idle_ms - 500,
        unix_ms_now() + 60 * 60 * 1000,
    );
    assert!(
        !state_db.touch_session(&token, idle_ms, 24).unwrap().valid,
        "idle session must be rejected"
    );
    let remaining: i64 = rusqlite::Connection::open(&db_path)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(remaining, 0, "expired session row must be deleted");

    // Absolute cap still applies to a continuously active session.
    let capped = state_db
        .create_session_with_idle(24, Some(idle_ms))
        .unwrap();
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let created = unix_ms_now() - 25 * 60 * 60 * 1000;
        conn.execute(
            "UPDATE sessions SET created_at_unix_ms = ?1, last_seen_unix_ms = ?2, expires_at_unix_ms = ?3 WHERE token_hash = ?4",
            rusqlite::params![created, unix_ms_now(), unix_ms_now() + 60 * 60 * 1000, {
                use sha2::{Digest, Sha256};
                Sha256::digest(capped.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()
            }],
        )
        .unwrap();
    }
    assert!(
        !state_db.touch_session(&capped, idle_ms, 24).unwrap().valid,
        "absolute session cap must win over activity"
    );
}
#[tokio::test]
async fn health_snapshot_reads_the_cached_freshness_only() {
    // The newest-write aggregate is a table scan on a cold cache; the probe must
    // read the cache and never run it. `refresh_newest_write_cache` is what the
    // background watcher calls.
    let dir = tempdir().unwrap();
    let edge_path = dir.path().join("store.sqlite3");
    seed_demo_db(&edge_path, true).unwrap();
    let edge_db = EdgeDb::open(&edge_path, false).unwrap();

    let before = edge_db.health_snapshot().unwrap();
    assert_eq!(
        before.newest_write_at_unix_ms, None,
        "the snapshot must not run the aggregate itself"
    );

    edge_db.refresh_newest_write_cache();
    let after = edge_db.health_snapshot().unwrap();
    assert!(
        after.newest_write_at_unix_ms.is_some(),
        "the cached value should be served once warmed"
    );
    assert_eq!(
        after.newest_write_at_unix_ms,
        edge_db.newest_write_at_cached()
    );
}

#[tokio::test]
async fn reapplying_a_consumed_artifact_is_idempotent() {
    // The upgrade poller and the admin API can race on the same staged artifact.
    // The loser must report success for the version the winner installed, not a
    // chmod/rename error for a file that no longer exists.
    use nmem_view::upgrade;

    let dir = tempdir().unwrap();
    let target = dir.path().join("nmem-view");
    std::fs::write(&target, b"old-binary").unwrap();
    let staged = dir.path().join("nmem-view-abc");
    std::fs::write(&staged, b"new-binary").unwrap();
    let digest: String = {
        use sha2::{Digest, Sha256};
        Sha256::digest(b"new-binary")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    };
    std::fs::write(
        dir.path().join("MANIFEST"),
        format!("version=abc\nsha256={digest}\nbinary=nmem-view-abc\n"),
    )
    .unwrap();

    let pending = upgrade::read_pending(dir.path()).unwrap().unwrap();
    assert_eq!(upgrade::apply(&pending, &target).unwrap(), "abc");
    // Same PendingUpgrade, applied twice (the poller lost the race).
    assert_eq!(upgrade::apply(&pending, &target).unwrap(), "abc");
    assert_eq!(std::fs::read(&target).unwrap(), b"new-binary");
}

#[test]
fn upgrade_manifest_is_verified_before_replacing_the_binary() {
    use nmem_view::upgrade;

    let dir = tempdir().unwrap();
    let target = dir.path().join("nmem-view");
    std::fs::write(&target, b"old-binary").unwrap();

    let staged = dir.path().join("nmem-view-abc");
    std::fs::write(&staged, b"new-binary").unwrap();
    let digest: String = {
        use sha2::{Digest, Sha256};
        Sha256::digest(b"new-binary")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    };
    let manifest = dir.path().join("MANIFEST");
    std::fs::write(
        &manifest,
        format!("version=abc\nsha256={digest}\nbinary=nmem-view-abc\n"),
    )
    .unwrap();

    let pending = upgrade::read_pending(dir.path()).unwrap().unwrap();
    assert_eq!(pending.version, "abc");
    upgrade::apply(&pending, &target).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"new-binary");
    assert!(
        !manifest.exists(),
        "a successful upgrade must consume the staging area"
    );

    // tampered artifact is rejected and the installed binary is untouched
    std::fs::write(&staged, b"evil-binary").unwrap();
    std::fs::write(
        &manifest,
        format!("version=abc\nsha256={digest}\nbinary=nmem-view-abc\n"),
    )
    .unwrap();
    let pending = upgrade::read_pending(dir.path()).unwrap().unwrap();
    assert!(upgrade::apply(&pending, &target).is_err());
    assert_eq!(std::fs::read(&target).unwrap(), b"new-binary");

    // path traversal in the manifest is refused
    std::fs::write(
        &manifest,
        format!("version=abc\nsha256={digest}\nbinary=../evil\n"),
    )
    .unwrap();
    assert!(upgrade::read_pending(dir.path()).is_err());
}
