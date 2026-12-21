use anyhow::{Context, Result};
use rusqlite::{
    params_from_iter, types::Value as SqlValue, Connection, OpenFlags, OptionalExtension,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, TryLockError};
use std::time::{Duration, Instant};

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the newest-write timestamp may be reused before the background
/// watcher refreshes it. The probe must never run that aggregate itself.
const NEWEST_WRITE_TTL: Duration = Duration::from_secs(60);
/// Retry gap after a failed refresh (busy/locked store, cold cache).
const NEWEST_WRITE_RETRY: Duration = Duration::from_secs(15);
/// Background-computed newest-write timestamp.
///
/// The aggregate is `MAX(COALESCE(updated_at, created_at))` over
/// `canonical_objects` — measured at **19s** on this deployment's cold page cache.
/// So it is never run on the request path, and a failed refresh must *keep* the
/// last known value instead of replacing it with "unknown" (2026-12-21: a 5s
/// busy_timeout lost the race and health reported `null` forever).
#[derive(Debug, Default)]
struct NewestWriteState {
    value: Option<i64>,
    refreshed_at: Option<Instant>,
    retry_at: Option<Instant>,
}

type NewestWriteCache = Arc<StdMutex<NewestWriteState>>;
/// Wall-clock ceiling for one full-scan list request. SQLite aborts the
/// statement once the deadline passes, so a cold page cache degrades the request
/// instead of pinning a blocking thread for hours (2026-12-21 outage).
pub const DEFAULT_FULL_SCAN_DEADLINE: Duration = Duration::from_secs(20);
/// The delta lane keeps its cursors in `store_metadata`; health reports them.
pub const HEALTH_METADATA_KEYS: &[&str] = &[
    "ostore_cursor",
    "ostore_base",
    "ostore_applied_at_unix_ms",
    "ostore_last_attempt_unix_ms",
    "ostore_last_error",
];

/// A full-scan list request was rejected because another one is already running.
///
/// One scan reads most of the store on a cold cache; letting them pile up starves
/// the disk and every other query behind it.
#[derive(Debug)]
pub struct ScanBusy;

impl std::fmt::Display for ScanBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "another filtered scan is already running")
    }
}

impl std::error::Error for ScanBusy {}

/// A full-scan list request exceeded its wall-clock deadline and was interrupted.
#[derive(Debug)]
pub struct ScanTimeout {
    pub deadline: Duration,
}

impl std::fmt::Display for ScanTimeout {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "filtered scan exceeded {:?}", self.deadline)
    }
}

impl std::error::Error for ScanTimeout {}
const EVENT_RETENTION_LIMIT: i64 = 2000;

/// Relations that express immutable evolution / replacement from a newer memory to an older one.
const SUPERSEDING_RELATIONS: &[&str] = &["replaces", "supersedes", "evolves", "EVOLVES"];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SpaceSummary {
    pub space_id: String,
    pub memory_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TagCount {
    pub label: String,
    pub count: usize,
}

/// Structural metadata inferred from nmem-lint conventions.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LintStructure {
    pub sections: Vec<String>,
    pub profiles: Vec<String>,
    pub has_conclusion: bool,
    pub has_evidence: bool,
    pub has_next_actions: bool,
    pub has_ascii_diagram: bool,
    pub has_latex: bool,
    pub has_metrics_table: bool,
    pub table_count: usize,
    pub code_block_count: usize,
    pub ascii_diagram_count: usize,
    pub schema_tier: String, // "full" | "base" | "freeform"
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EvolutionState {
    pub status: String, // "active" | "superseded" | "disputed"
    pub superseded_by: Vec<RelatedMemoryBrief>,
    pub evolves_from: Vec<RelatedMemoryBrief>,
    pub confirmed_by_count: usize,
    pub disputed_by_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RelatedMemoryBrief {
    pub edge_id: String,
    pub public_id: String,
    pub title: String,
    pub relation_type: String,
    pub unit_type: String,
    pub recorded_at_unix_ms: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MemorySummary {
    pub edge_id: String,
    pub public_id: String,
    pub space_id: String,
    pub title: String,
    pub excerpt: String,
    pub unit_type: String,
    pub labels: Vec<String>,
    pub importance: f64,
    pub source: Option<String>,
    pub origin: String,
    pub generation: i64,
    pub recorded_at_unix_ms: Option<i64>,
    pub event_start: Option<String>,
    pub created_at_unix_ms: i64,
    pub updated_at_unix_ms: i64,
    pub relation_count: usize,
    pub evolution: EvolutionState,
    pub structure: LintStructure,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MemoryDetail {
    pub summary: MemorySummary,
    pub content: String,
    pub canonical_digest: String,
    pub temporal_context: Option<String>,
    pub inbound_relations: Vec<RelatedMemoryBrief>,
    pub outbound_relations: Vec<RelatedMemoryBrief>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MemoryListQuery {
    pub space_id: Option<String>,
    pub q: Option<String>,
    pub tags: Vec<String>,
    pub unit_type: Option<String>,
    pub evolution_status: Option<String>, // "all" | "active" | "superseded" | "disputed"
    pub limit: usize,
    pub offset: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MemoryListResponse {
    pub items: Vec<MemorySummary>,
    pub total: usize,
    pub store_generation: i64,
    /// Newest write in the replica; the UI shows it so a stalled upstream is
    /// visible instead of looking like an empty day.
    pub newest_write_at_unix_ms: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GraphNode {
    pub edge_id: String,
    pub public_id: String,
    pub title: String,
    pub unit_type: String,
    pub labels: Vec<String>,
    pub recorded_at_unix_ms: Option<i64>,
    pub evolution_status: String,
    pub is_focus: bool,
    pub hop: usize,
    pub profiles: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GraphEdge {
    pub relationship_id: String,
    pub from_edge_id: String,
    pub to_edge_id: String,
    pub relation_type: String,
    pub category: String, // "evolution" | "confirmation" | "dispute" | "semantic"
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MemoryGraphResponse {
    pub focus_edge_id: String,
    pub depth: usize,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChangeEvent {
    pub seq: i64,
    pub store_generation: i64,
    pub table_name: String,
    pub op: String,
    pub entity_id: String,
    pub occurred_at_unix_ms: i64,
}

#[derive(Clone, Debug)]
pub struct EdgeDb {
    path: PathBuf,
    readonly: bool,
    triggers_installed: bool,
    search_installed: bool,
    /// Single-flight gate for the expensive full-scan path (see [`ScanBusy`]).
    full_scan_gate: Arc<StdMutex<()>>,
    /// Deadline handed to SQLite's progress handler; `None` disables it.
    full_scan_deadline: Option<Duration>,
    /// vm-step granularity of the deadline check (tests shrink it so a tiny
    /// fixture still trips the interrupt).
    full_scan_progress_ops: i32,
    /// Cached newest-write timestamp: `(refreshed_at, value)`.
    newest_write_cache: NewestWriteCache,
    newest_write_busy: Arc<AtomicBool>,
}

impl EdgeDb {
    pub fn open(path: impl AsRef<Path>, readonly: bool) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        if !path.exists() {
            anyhow::bail!("nmem-edge database not found at {}", path.display());
        }
        let mut db = Self {
            path,
            readonly,
            triggers_installed: false,
            search_installed: false,
            full_scan_gate: Arc::new(StdMutex::new(())),
            full_scan_deadline: Some(DEFAULT_FULL_SCAN_DEADLINE),
            full_scan_progress_ops: 10_000,
            newest_write_cache: Arc::new(StdMutex::new(NewestWriteState::default())),
            newest_write_busy: Arc::new(AtomicBool::new(false)),
        };
        if !readonly {
            match db.install_triggers() {
                Ok(()) => {
                    db.triggers_installed = true;
                    tracing::info!(path = %db.path.display(), "installed nmem-view SQLite change triggers");
                }
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        "could not install SQLite triggers (falling back to read-only generation watcher)"
                    );
                    db.readonly = true;
                }
            }
            if db.triggers_installed {
                match db.install_order_index() {
                    Ok(true) => tracing::info!(
                        path = %db.path.display(),
                        "installed nmem-view list ordering index"
                    ),
                    Ok(false) => {}
                    Err(err) => tracing::warn!(
                        error = %err,
                        "could not install list ordering index (list stays correct but sorts in memory)"
                    ),
                }
                match db.install_search() {
                    Ok(backfilled) => {
                        db.search_installed = true;
                        tracing::info!(
                            path = %db.path.display(),
                            backfilled_rows = backfilled,
                            "installed nmem-view BM25 search index (fts5 trigram)"
                        );
                    }
                    Err(err) => {
                        tracing::warn!(
                            error = %err,
                            "could not install fts5 search index (falling back to LIKE scanning)"
                        );
                    }
                }
            }
        }
        // Verify we can read canonical_objects
        let conn = db.connect_ro()?;
        let _count: i64 = conn
            .query_row("SELECT COUNT(*) FROM canonical_objects", [], |r| r.get(0))
            .context("database does not appear to have nmem-edge canonical_objects table")?;
        Ok(db)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Override the full-scan deadline (tests, or a deployment that wants a
    /// tighter ceiling). `None` lets scans run to completion.
    pub fn with_full_scan_deadline(mut self, deadline: Option<Duration>) -> Self {
        self.full_scan_deadline = deadline;
        self
    }

    /// vm-step granularity of the deadline check (tests only).
    pub fn with_full_scan_progress_ops(mut self, ops: i32) -> Self {
        self.full_scan_progress_ops = ops.max(1);
        self
    }

    /// Everything `/api/health` needs, gathered on **one** read-only connection.
    ///
    /// The previous handler opened a fresh connection per field and ran a
    /// `MAX(updated_at)` aggregate every time; on a cold cache that is a table
    /// scan, and paying it on a tokio worker is what let one slow disk wedge the
    /// whole UI instead of just answering "degraded".
    pub fn health_snapshot(&self) -> Result<HealthSnapshot> {
        let conn = self.connect_ro()?;
        let store_generation = read_store_generation(&conn);
        let event_seq = if self.triggers_installed {
            conn.query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM nmem_view_events",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0)
        } else {
            0
        };
        let mut metadata = HashMap::new();
        for key in HEALTH_METADATA_KEYS {
            if let Some(value) = read_metadata_value(&conn, key) {
                metadata.insert((*key).to_string(), value);
            }
        }
        Ok(HealthSnapshot {
            event_seq,
            store_generation,
            triggers_installed: self.triggers_installed,
            search_installed: self.search_installed,
            // Never the aggregate: on a cold cache that read is what made the
            // probe overshoot its budget. A background refresh keeps it warm.
            newest_write_at_unix_ms: self.newest_write_at_cached(),
            metadata,
        })
    }

    /// Last known newest-write timestamp (never runs a query).
    pub fn newest_write_at_cached(&self) -> Option<i64> {
        self.newest_write_cache
            .lock()
            .ok()
            .and_then(|guard| guard.value)
    }

    /// Refresh the cached timestamp now (blocking; call from a blocking thread).
    pub fn refresh_newest_write_cache(&self) {
        let outcome = self.newest_write_at();
        let Ok(mut guard) = self.newest_write_cache.lock() else {
            return;
        };
        match outcome {
            Ok(value) => {
                guard.value = value;
                guard.refreshed_at = Some(Instant::now());
                guard.retry_at = None;
            }
            Err(error) => {
                // Keep whatever we already knew: "unknown" is worse than "a bit old",
                // and the probe must not oscillate on a busy/locked store.
                tracing::warn!(
                    error = %error,
                    "newest-write refresh failed; keeping the last known value"
                );
                guard.retry_at = Some(Instant::now() + NEWEST_WRITE_RETRY);
            }
        }
    }

    /// Refresh in the background when the cached value is older than the TTL and
    /// no refresh is already running. Never blocks the caller.
    pub fn refresh_newest_write_if_due(&self) {
        let due = match self.newest_write_cache.lock() {
            Ok(guard) => {
                let retry_allowed = guard
                    .retry_at
                    .map(|at| Instant::now() >= at)
                    .unwrap_or(true);
                let fresh = guard
                    .refreshed_at
                    .map(|at| at.elapsed() < NEWEST_WRITE_TTL)
                    .unwrap_or(false);
                retry_allowed && !fresh
            }
            Err(_) => false,
        };
        if !due || self.newest_write_busy.swap(true, Ordering::AcqRel) {
            return;
        }
        let this = self.clone();
        let spawn = tokio::runtime::Handle::try_current().ok().map(|handle| {
            handle.spawn_blocking(move || {
                this.refresh_newest_write_cache();
                this.newest_write_busy.store(false, Ordering::Release);
            });
        });
        if spawn.is_none() {
            // No runtime (CLI/tests): do it inline, the caller is not a reactor.
            self.newest_write_busy.store(true, Ordering::Release);
            self.refresh_newest_write_cache();
            self.newest_write_busy.store(false, Ordering::Release);
        }
    }

    pub fn triggers_installed(&self) -> bool {
        self.triggers_installed
    }

    pub fn search_installed(&self) -> bool {
        self.search_installed
    }

    fn connect_ro(&self) -> Result<Connection> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&self.path, flags)
            .with_context(|| format!("failed to open {} read-only", self.path.display()))?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        conn.pragma_update(None, "query_only", true)?;
        Ok(conn)
    }

    fn connect_rw(&self) -> Result<Connection> {
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&self.path, flags)
            .with_context(|| format!("failed to open {} read-write", self.path.display()))?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        Ok(conn)
    }

    /// Install non-intrusive SQLite triggers on nmem-edge tables so writes immediately
    /// record lightweight change events for SSE push notifications.
    fn install_triggers(&self) -> Result<()> {
        let conn = self.connect_rw()?;
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS nmem_view_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                table_name TEXT NOT NULL,
                op TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                occurred_at_unix_ms INTEGER NOT NULL
            ) STRICT;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_objects_ai
            AFTER INSERT ON canonical_objects
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('canonical_objects', 'insert', NEW.edge_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_objects_au
            AFTER UPDATE ON canonical_objects
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('canonical_objects', 'update', NEW.edge_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_objects_ad
            AFTER DELETE ON canonical_objects
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('canonical_objects', 'delete', OLD.edge_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_rels_ai
            AFTER INSERT ON relationships
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('relationships', 'insert', NEW.relationship_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_rels_au
            AFTER UPDATE ON relationships
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('relationships', 'update', NEW.relationship_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_rels_ad
            AFTER DELETE ON relationships
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('relationships', 'delete', OLD.relationship_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_labels_ai
            AFTER INSERT ON object_labels
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('object_labels', 'insert', NEW.edge_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_labels_ad
            AFTER DELETE ON object_labels
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('object_labels', 'delete', OLD.edge_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_tombstones_ai
            AFTER INSERT ON tombstones
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('tombstones', 'insert', NEW.edge_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_trg_tombstones_ad
            AFTER DELETE ON tombstones
            BEGIN
                INSERT INTO nmem_view_events(table_name, op, entity_id, occurred_at_unix_ms)
                VALUES ('tombstones', 'delete', OLD.edge_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
            END;
            ",
        )?;
        Ok(())
    }

    /// Expression index for the list ordering. Without it every page request
    /// builds a temp B-tree over all memories (measured 23ms of a 120ms request
    /// on a 4.7k store); with it the page query is under a millisecond. The index
    /// is additive and idempotent — nmem-edge rows are never modified.
    fn install_order_index(&self) -> Result<bool> {
        let conn = self.connect_rw()?;
        let existing: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'nmem_view_order_idx')",
            [],
            |r| r.get(0),
        )?;
        if existing {
            return Ok(false);
        }
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS nmem_view_order_idx
             ON canonical_objects(COALESCE(recorded_at_unix_ms, created_at_unix_ms) DESC, edge_id DESC)",
        )?;
        Ok(true)
    }

    /// Build the side-car FTS5 index used for BM25 ranked search. The index is
    /// additive (own virtual table + triggers) and never rewrites nmem-edge rows;
    /// anything it cannot create leaves `search_installed = false` and search
    /// degrades to LIKE scanning.
    fn install_search(&self) -> Result<i64> {
        let conn = self.connect_rw()?;
        conn.execute_batch(
            "CREATE VIRTUAL TABLE IF NOT EXISTS nmem_view_search USING fts5(
                edge_id UNINDEXED,
                title,
                body,
                labels,
                tokenize = 'trigram'
            );",
        )?;
        conn.execute_batch(
            "
            CREATE TRIGGER IF NOT EXISTS nmem_view_fts_ai
            AFTER INSERT ON canonical_objects
            BEGIN
                DELETE FROM nmem_view_search WHERE edge_id = NEW.edge_id;
                INSERT INTO nmem_view_search(edge_id, title, body, labels)
                SELECT NEW.edge_id,
                       COALESCE(json_extract(NEW.canonical_json, '$.title'), ''),
                       COALESCE(json_extract(NEW.canonical_json, '$.content'), ''),
                       COALESCE((SELECT group_concat(l.label, ' ') FROM object_labels l WHERE l.edge_id = NEW.edge_id), '')
                WHERE NEW.object_type IN ('Memory', 'Crystal');
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_fts_au
            AFTER UPDATE ON canonical_objects
            BEGIN
                DELETE FROM nmem_view_search WHERE edge_id = NEW.edge_id;
                INSERT INTO nmem_view_search(edge_id, title, body, labels)
                SELECT NEW.edge_id,
                       COALESCE(json_extract(NEW.canonical_json, '$.title'), ''),
                       COALESCE(json_extract(NEW.canonical_json, '$.content'), ''),
                       COALESCE((SELECT group_concat(l.label, ' ') FROM object_labels l WHERE l.edge_id = NEW.edge_id), '')
                WHERE NEW.object_type IN ('Memory', 'Crystal');
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_fts_ad
            AFTER DELETE ON canonical_objects
            BEGIN
                DELETE FROM nmem_view_search WHERE edge_id = OLD.edge_id;
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_fts_lbl_ai
            AFTER INSERT ON object_labels
            BEGIN
                UPDATE nmem_view_search
                SET labels = COALESCE((SELECT group_concat(l.label, ' ') FROM object_labels l WHERE l.edge_id = NEW.edge_id), '')
                WHERE edge_id = NEW.edge_id;
            END;

            CREATE TRIGGER IF NOT EXISTS nmem_view_fts_lbl_ad
            AFTER DELETE ON object_labels
            BEGIN
                UPDATE nmem_view_search
                SET labels = COALESCE((SELECT group_concat(l.label, ' ') FROM object_labels l WHERE l.edge_id = OLD.edge_id), '')
                WHERE edge_id = OLD.edge_id;
            END;
            ",
        )?;

        // Cheap freshness check (two COUNTs) instead of probing the FTS index per
        // row: triggers keep the index in sync, so only a size mismatch needs a
        // backfill pass.
        let indexed: i64 =
            conn.query_row("SELECT COUNT(*) FROM nmem_view_search", [], |r| r.get(0))?;
        let total: i64 = conn.query_row(
            "SELECT COUNT(*) FROM canonical_objects WHERE object_type IN ('Memory', 'Crystal')",
            [],
            |r| r.get(0),
        )?;
        let missing = (total - indexed).max(0);
        if missing > 0 {
            conn.execute_batch(
                "INSERT INTO nmem_view_search(edge_id, title, body, labels)
                 SELECT o.edge_id,
                        COALESCE(json_extract(o.canonical_json, '$.title'), ''),
                        COALESCE(json_extract(o.canonical_json, '$.content'), ''),
                        COALESCE((SELECT group_concat(l.label, ' ') FROM object_labels l WHERE l.edge_id = o.edge_id), '')
                 FROM canonical_objects AS o
                 WHERE o.object_type IN ('Memory', 'Crystal')
                   AND NOT EXISTS (SELECT 1 FROM nmem_view_search s WHERE s.edge_id = o.edge_id);",
            )?;
        }
        Ok(missing)
    }

    /// One `store_metadata` value (the delta lane keeps its cursors there).
    pub fn metadata_value(&self, key: &str) -> Result<Option<String>> {
        let conn = self.connect_ro()?;
        Ok(read_metadata_value(&conn, key))
    }

    /// Freshness of the replica, for health/UI ("last write N minutes ago").
    pub fn newest_write_at(&self) -> Result<Option<i64>> {
        let conn = self.connect_ro()?;
        Ok(read_newest_write(&conn))
    }

    pub fn current_watermark(&self) -> Result<(i64, i64)> {
        let conn = self.connect_ro()?;
        let store_gen = read_store_generation(&conn);
        let max_seq = if self.triggers_installed {
            conn.query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM nmem_view_events",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0)
        } else {
            0
        };
        Ok((max_seq, store_gen))
    }

    pub fn poll_changes(
        &self,
        last_seq: i64,
        last_gen: i64,
    ) -> Result<(Vec<ChangeEvent>, i64, i64)> {
        let conn = self.connect_ro()?;
        let store_gen = read_store_generation(&conn);
        if self.triggers_installed {
            let mut stmt = conn.prepare(
                "SELECT seq, table_name, op, entity_id, occurred_at_unix_ms
                 FROM nmem_view_events
                 WHERE seq > ?1
                 ORDER BY seq ASC
                 LIMIT 200",
            )?;
            let events: Vec<ChangeEvent> = stmt
                .query_map([last_seq], |row| {
                    Ok(ChangeEvent {
                        seq: row.get(0)?,
                        store_generation: store_gen,
                        table_name: row.get(1)?,
                        op: row.get(2)?,
                        entity_id: row.get(3)?,
                        occurred_at_unix_ms: row.get(4)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;

            let new_seq = events.last().map(|e| e.seq).unwrap_or(last_seq);
            if new_seq > EVENT_RETENTION_LIMIT && !self.readonly {
                let _ = self.prune_events(new_seq - EVENT_RETENTION_LIMIT);
            }
            return Ok((events, new_seq, store_gen));
        }

        // Read-only fallback: detect generation change
        if store_gen != last_gen {
            let now = unix_ms_now();
            let ev = ChangeEvent {
                seq: store_gen,
                store_generation: store_gen,
                table_name: "store_metadata".to_string(),
                op: "generation_advance".to_string(),
                entity_id: String::new(),
                occurred_at_unix_ms: now,
            };
            return Ok((vec![ev], last_seq, store_gen));
        }
        Ok((vec![], last_seq, store_gen))
    }

    fn prune_events(&self, keep_after_seq: i64) -> Result<()> {
        let conn = self.connect_rw()?;
        conn.execute(
            "DELETE FROM nmem_view_events WHERE seq <= ?1",
            [keep_after_seq],
        )?;
        Ok(())
    }

    pub fn list_spaces(&self) -> Result<Vec<SpaceSummary>> {
        let conn = self.connect_ro()?;
        let mut stmt = conn.prepare(
            "SELECT o.space_id, COUNT(*)
             FROM canonical_objects AS o
             WHERE o.object_type IN ('Memory', 'Crystal')
               AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.edge_id = o.edge_id)
             GROUP BY o.space_id
             ORDER BY COUNT(*) DESC, o.space_id ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(SpaceSummary {
                    space_id: row.get(0)?,
                    memory_count: row.get::<_, i64>(1)?.max(0) as usize,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn list_tags(&self, space_id: Option<&str>) -> Result<Vec<TagCount>> {
        let conn = self.connect_ro()?;
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        let sql = if space_id.is_some() {
            "SELECT l.label, COUNT(DISTINCT l.edge_id)
             FROM object_labels AS l
             JOIN canonical_objects AS o ON o.edge_id = l.edge_id
             WHERE o.object_type IN ('Memory', 'Crystal')
               AND o.space_id = ?1
               AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.edge_id = o.edge_id)
             GROUP BY l.label"
        } else {
            "SELECT l.label, COUNT(DISTINCT l.edge_id)
             FROM object_labels AS l
             JOIN canonical_objects AS o ON o.edge_id = l.edge_id
             WHERE o.object_type IN ('Memory', 'Crystal')
               AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.edge_id = o.edge_id)
             GROUP BY l.label"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows: Vec<(String, i64)> = if let Some(sp) = space_id {
            stmt.query_map([sp], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (label, count) in rows {
            if !label.trim().is_empty() {
                counts.insert(label, count.max(0) as usize);
            }
        }
        let mut list: Vec<TagCount> = counts
            .into_iter()
            .map(|(label, count)| TagCount { label, count })
            .collect();
        list.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.label.cmp(&b.label)));
        Ok(list)
    }

    pub fn list_memories(&self, query: &MemoryListQuery) -> Result<MemoryListResponse> {
        let conn = self.connect_ro()?;
        let store_generation = read_store_generation(&conn);

        // unit_type and evolution status are computed from canonical_json and the
        // relationship graph, so they cannot be pushed into SQL. Filtering on them
        // takes the slower full-scan path; the common list/search path stays paged
        // in SQL and only decorates the requested page.
        let needs_post_filter = query
            .unit_type
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
            || query
                .evolution_status
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty() && s != "all");
        if needs_post_filter {
            return self.run_full_scan(&conn, query, store_generation);
        }

        let limit = query.limit.clamp(1, 200) as i64;
        let offset = query.offset as i64;

        let text = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let fts_expr = text.and_then(|q| {
            if self.search_installed {
                fts_query_expr(q)
            } else {
                None
            }
        });

        let mut from_sql = String::from("FROM canonical_objects AS o");
        let mut where_sql = String::from(
            "WHERE o.object_type IN ('Memory', 'Crystal')
               AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.edge_id = o.edge_id)",
        );
        let mut order_sql = String::from(
            "ORDER BY COALESCE(o.recorded_at_unix_ms, o.created_at_unix_ms) DESC, o.edge_id DESC",
        );
        let mut bind: Vec<SqlValue> = Vec::new();

        if let Some(expr) = fts_expr {
            from_sql.push_str(" JOIN nmem_view_search ON nmem_view_search.edge_id = o.edge_id");
            bind.push(SqlValue::Text(expr));
            where_sql.push_str(&format!(" AND nmem_view_search MATCH ?{}", bind.len()));
            order_sql = String::from(
                "ORDER BY bm25(nmem_view_search) ASC, COALESCE(o.recorded_at_unix_ms, o.created_at_unix_ms) DESC",
            );
        } else if let Some(q) = text {
            bind.push(SqlValue::Text(format!("%{}%", q.to_lowercase())));
            let idx = bind.len();
            where_sql.push_str(&format!(
                " AND (LOWER(o.canonical_json) LIKE ?{idx} OR LOWER(o.edge_id) LIKE ?{idx} OR o.edge_id IN (SELECT a.edge_id FROM remote_aliases a WHERE LOWER(a.remote_id) LIKE ?{idx}))"
            ));
        }

        if let Some(space) = query.space_id.as_deref().filter(|s| !s.trim().is_empty()) {
            bind.push(SqlValue::Text(space.to_string()));
            where_sql.push_str(&format!(" AND o.space_id = ?{}", bind.len()));
        }
        for tag in &query.tags {
            let t = tag.trim();
            if !t.is_empty() {
                bind.push(SqlValue::Text(t.to_string()));
                where_sql.push_str(&format!(
                    " AND EXISTS (SELECT 1 FROM object_labels l WHERE l.edge_id = o.edge_id AND l.label = ?{})",
                    bind.len()
                ));
            }
        }

        let total: i64 = conn.query_row(
            &format!("SELECT COUNT(*) {from_sql} {where_sql}"),
            params_from_iter(bind.iter()),
            |r| r.get(0),
        )?;

        let sql = format!(
            "SELECT
                o.edge_id,
                NULL,
                o.space_id,
                o.canonical_json,
                o.origin,
                o.generation,
                o.recorded_at_unix_ms,
                o.event_start,
                o.created_at_unix_ms,
                o.updated_at_unix_ms
             {from_sql}
             {where_sql}
             {order_sql}
             LIMIT {limit} OFFSET {offset}"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(bind.iter()), row_to_raw_object)?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let ids: Vec<String> = rows.iter().map(|r| r.edge_id.clone()).collect();
        let mut rows = rows;
        attach_public_ids(&conn, &mut rows)?;
        let labels_map = load_labels_for(&conn, &ids)?;
        let rel_index = load_relationship_index_bfs(&conn, &ids, 1)?;
        let items = rows
            .iter()
            .map(|row| build_memory_summary(row, &labels_map, &rel_index, text))
            .collect();

        Ok(MemoryListResponse {
            items,
            total: total.max(0) as usize,
            store_generation,
            newest_write_at_unix_ms: read_newest_write(&conn),
        })
    }

    /// Fallback for filters that need the whole result set (unit_type / evolution
    /// status): scan, decorate, filter and page in memory.
    /// Runs the full-scan path under a single-flight gate and a wall-clock
    /// deadline.
    ///
    /// Both guards exist because of the 2026-12-21 outage: a client polling a
    /// filtered list every second started a new multi-hundred-MB scan before the
    /// previous one finished, every scan held a blocking thread on the loop-backed
    /// SQLite file, and the replica stopped answering entirely.
    fn run_full_scan(
        &self,
        conn: &Connection,
        query: &MemoryListQuery,
        store_generation: i64,
    ) -> Result<MemoryListResponse> {
        let _gate = match self.full_scan_gate.try_lock() {
            Ok(guard) => guard,
            // A panic while holding the gate must not disable scans forever.
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {
                tracing::warn!("rejected full-scan list request: another scan is in flight");
                return Err(anyhow::Error::new(ScanBusy));
            }
        };
        let deadline = self.full_scan_deadline;
        if let Some(deadline) = deadline {
            let started = Instant::now();
            // SQLite calls this every 10k vm steps; returning true raises
            // SQLITE_INTERRUPT, which becomes a retryable 503 below.
            conn.progress_handler(
                self.full_scan_progress_ops,
                Some(move || started.elapsed() >= deadline),
            );
        }
        self.list_memories_full_scan(conn, query, store_generation)
            .map_err(|err| full_scan_error(err, deadline))
    }

    fn list_memories_full_scan(
        &self,
        conn: &Connection,
        query: &MemoryListQuery,
        store_generation: i64,
    ) -> Result<MemoryListResponse> {
        let mut sql = String::from(
            "SELECT
                o.edge_id,
                NULL,
                o.space_id,
                o.canonical_json,
                o.origin,
                o.generation,
                o.recorded_at_unix_ms,
                o.event_start,
                o.created_at_unix_ms,
                o.updated_at_unix_ms
             FROM canonical_objects AS o
             WHERE o.object_type IN ('Memory', 'Crystal')
               AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.edge_id = o.edge_id)",
        );
        let mut bind: Vec<SqlValue> = Vec::new();

        if let Some(space) = query.space_id.as_deref().filter(|s| !s.trim().is_empty()) {
            bind.push(SqlValue::Text(space.to_string()));
            sql.push_str(&format!(" AND o.space_id = ?{}", bind.len()));
        }
        for tag in &query.tags {
            let t = tag.trim();
            if !t.is_empty() {
                bind.push(SqlValue::Text(t.to_string()));
                sql.push_str(&format!(
                    " AND EXISTS (SELECT 1 FROM object_labels l WHERE l.edge_id = o.edge_id AND l.label = ?{})",
                    bind.len()
                ));
            }
        }
        if let Some(q) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            bind.push(SqlValue::Text(format!("%{}%", q.to_lowercase())));
            let idx = bind.len();
            sql.push_str(&format!(
                " AND (LOWER(o.canonical_json) LIKE ?{idx} OR LOWER(o.edge_id) LIKE ?{idx} OR o.edge_id IN (SELECT a.edge_id FROM remote_aliases a WHERE LOWER(a.remote_id) LIKE ?{idx}))"
            ));
        }
        sql.push_str(
            " ORDER BY COALESCE(o.recorded_at_unix_ms, o.created_at_unix_ms) DESC, o.edge_id DESC",
        );

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(bind.iter()), row_to_raw_object)?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let ids: Vec<String> = rows.iter().map(|r| r.edge_id.clone()).collect();
        let mut rows = rows;
        attach_public_ids(conn, &mut rows)?;
        let labels_map = load_labels_for(conn, &ids)?;
        let rel_index = load_relationship_index_bfs(conn, &ids, 1)?;

        let mut items = Vec::with_capacity(rows.len());
        for row in &rows {
            let summary = build_memory_summary(row, &labels_map, &rel_index, query.q.as_deref());
            if let Some(ut) = query.unit_type.as_deref().filter(|s| !s.trim().is_empty()) {
                if !summary.unit_type.eq_ignore_ascii_case(ut) {
                    continue;
                }
            }
            if let Some(st) = query
                .evolution_status
                .as_deref()
                .filter(|s| !s.trim().is_empty() && *s != "all")
            {
                if summary.evolution.status != st {
                    continue;
                }
            }
            items.push(summary);
        }

        let total = items.len();
        let limit = query.limit.clamp(1, 200);
        let paged = items.into_iter().skip(query.offset).take(limit).collect();

        Ok(MemoryListResponse {
            items: paged,
            total,
            store_generation,
            newest_write_at_unix_ms: read_newest_write(conn),
        })
    }

    pub fn get_memory(&self, id: &str) -> Result<Option<MemoryDetail>> {
        let conn = self.connect_ro()?;
        let Some(edge_id) = resolve_edge_id(&conn, id)? else {
            return Ok(None);
        };
        let row: Option<(RawObjectRow, String)> = conn
            .query_row(
                "SELECT
                    o.edge_id,
                    NULL,
                    o.space_id,
                    o.canonical_json,
                    o.origin,
                    o.generation,
                    o.recorded_at_unix_ms,
                    o.event_start,
                    o.created_at_unix_ms,
                    o.updated_at_unix_ms,
                    o.canonical_digest
                 FROM canonical_objects AS o
                 WHERE o.edge_id = ?1
                   AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.edge_id = o.edge_id)",
                [&edge_id],
                |r| {
                    Ok((
                        RawObjectRow {
                            edge_id: r.get(0)?,
                            remote_id: r.get(1)?,
                            space_id: r.get(2)?,
                            canonical_json: r.get(3)?,
                            origin: r.get(4)?,
                            generation: r.get(5)?,
                            recorded_at_unix_ms: r.get(6)?,
                            event_start: r.get(7)?,
                            created_at_unix_ms: r.get(8)?,
                            updated_at_unix_ms: r.get(9)?,
                        },
                        r.get::<_, String>(10)?,
                    ))
                },
            )
            .optional()?;

        let Some((row, canonical_digest)) = row else {
            return Ok(None);
        };
        let row = RawObjectRow {
            remote_id: load_public_ids(&conn, std::slice::from_ref(&edge_id))?.remove(&edge_id),
            ..row
        };

        let focus = [edge_id.clone()];
        let labels_map = load_labels_for(&conn, &focus)?;
        let rel_index = load_relationship_index_bfs(&conn, &focus, 1)?;
        let summary = build_memory_summary(&row, &labels_map, &rel_index, None);
        let parsed: Value = serde_json::from_str(&row.canonical_json).unwrap_or(Value::Null);
        let content = parsed
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let temporal_context = parsed
            .get("temporal_context")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        let inbound_relations = rel_index.inbound.get(&edge_id).cloned().unwrap_or_default();
        let outbound_relations = rel_index
            .outbound
            .get(&edge_id)
            .cloned()
            .unwrap_or_default();

        Ok(Some(MemoryDetail {
            summary,
            content,
            canonical_digest,
            temporal_context,
            inbound_relations,
            outbound_relations,
        }))
    }

    pub fn get_memory_graph(
        &self,
        id: &str,
        max_depth: usize,
    ) -> Result<Option<MemoryGraphResponse>> {
        let conn = self.connect_ro()?;
        let Some(focus_edge_id) = resolve_edge_id(&conn, id)? else {
            return Ok(None);
        };
        let depth = max_depth.clamp(1, 4);
        let focus = [focus_edge_id.clone()];
        let rel_index = load_relationship_index_bfs(&conn, &focus, depth)?;

        let mut visited: HashMap<String, usize> = HashMap::new();
        let mut queue: VecDeque<(String, usize)> = VecDeque::new();
        visited.insert(focus_edge_id.clone(), 0);
        queue.push_back((focus_edge_id.clone(), 0));

        let mut collected_edge_ids: BTreeSet<String> = BTreeSet::new();
        collected_edge_ids.insert(focus_edge_id.clone());

        while let Some((curr, hop)) = queue.pop_front() {
            if hop >= depth {
                continue;
            }
            for neighbor in rel_index.neighbors(&curr) {
                if visited.len() >= 80 {
                    break;
                }
                if !visited.contains_key(&neighbor) {
                    visited.insert(neighbor.clone(), hop + 1);
                    collected_edge_ids.insert(neighbor.clone());
                    queue.push_back((neighbor, hop + 1));
                }
            }
        }

        let label_ids: Vec<String> = collected_edge_ids.iter().cloned().collect();
        let labels_map = load_labels_for(&conn, &label_ids)?;

        let mut nodes = Vec::new();
        for eid in &collected_edge_ids {
            if let Some(meta) = rel_index.node_meta.get(eid) {
                let evolution = compute_evolution(eid, &rel_index);
                let labels = labels_map.get(eid).cloned().unwrap_or_default();
                nodes.push(GraphNode {
                    edge_id: eid.clone(),
                    public_id: meta.public_id.clone(),
                    title: meta.title.clone(),
                    unit_type: meta.unit_type.clone(),
                    labels,
                    recorded_at_unix_ms: meta.recorded_at_unix_ms,
                    evolution_status: evolution.status,
                    is_focus: eid == &focus_edge_id,
                    hop: *visited.get(eid).unwrap_or(&0),
                    profiles: meta.profiles.clone(),
                });
            }
        }

        let mut edges = Vec::new();
        let mut seen_edges = HashSet::new();
        for edge in &rel_index.all_edges {
            if collected_edge_ids.contains(&edge.from_edge_id)
                && collected_edge_ids.contains(&edge.to_edge_id)
                && seen_edges.insert(edge.relationship_id.clone())
            {
                edges.push(GraphEdge {
                    relationship_id: edge.relationship_id.clone(),
                    from_edge_id: edge.from_edge_id.clone(),
                    to_edge_id: edge.to_edge_id.clone(),
                    relation_type: edge.relation_type.clone(),
                    category: classify_relation(&edge.relation_type).to_string(),
                });
            }
        }

        nodes.sort_by(|a, b| a.hop.cmp(&b.hop).then_with(|| a.edge_id.cmp(&b.edge_id)));

        Ok(Some(MemoryGraphResponse {
            focus_edge_id,
            depth,
            nodes,
            edges,
        }))
    }
}

struct RawObjectRow {
    edge_id: String,
    remote_id: Option<String>,
    space_id: String,
    canonical_json: String,
    origin: String,
    generation: i64,
    recorded_at_unix_ms: Option<i64>,
    event_start: Option<String>,
    created_at_unix_ms: i64,
    updated_at_unix_ms: i64,
}

#[derive(Clone)]
struct NodeMeta {
    edge_id: String,
    public_id: String,
    title: String,
    unit_type: String,
    recorded_at_unix_ms: Option<i64>,
    profiles: Vec<String>,
}

#[derive(Clone)]
struct RawEdge {
    relationship_id: String,
    from_edge_id: String,
    to_edge_id: String,
    relation_type: String,
}

struct RelationshipIndex {
    node_meta: HashMap<String, NodeMeta>,
    inbound: HashMap<String, Vec<RelatedMemoryBrief>>,
    outbound: HashMap<String, Vec<RelatedMemoryBrief>>,
    all_edges: Vec<RawEdge>,
}

impl RelationshipIndex {
    fn neighbors(&self, edge_id: &str) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(list) = self.inbound.get(edge_id) {
            for r in list {
                out.push(r.edge_id.clone());
            }
        }
        if let Some(list) = self.outbound.get(edge_id) {
            for r in list {
                out.push(r.edge_id.clone());
            }
        }
        out
    }
}

/// One-connection view of everything `/api/health` reports.
#[derive(Clone, Debug, Default)]
pub struct HealthSnapshot {
    pub event_seq: i64,
    pub store_generation: i64,
    pub triggers_installed: bool,
    pub search_installed: bool,
    pub newest_write_at_unix_ms: Option<i64>,
    pub metadata: HashMap<String, String>,
}

impl HealthSnapshot {
    pub fn metadata(&self, key: &str) -> Option<&str> {
        self.metadata.get(key).map(String::as_str)
    }
}

/// Map SQLite's `SQLITE_INTERRUPT` (raised by our progress handler) to a typed
/// timeout so the handler can answer a retryable 503 instead of a 500.
fn full_scan_error(err: anyhow::Error, deadline: Option<Duration>) -> anyhow::Error {
    if let Some(rusqlite::Error::SqliteFailure(code, _)) = err.downcast_ref::<rusqlite::Error>() {
        if code.code == rusqlite::ErrorCode::OperationInterrupted {
            return anyhow::Error::new(ScanTimeout {
                deadline: deadline.unwrap_or_default(),
            });
        }
    }
    err
}

/// Newest write timestamp across memories (cheap: one aggregate, 26k rows).
fn read_newest_write(conn: &Connection) -> Option<i64> {
    conn.query_row(
        "SELECT MAX(COALESCE(o.updated_at_unix_ms, o.created_at_unix_ms))
         FROM canonical_objects AS o
         WHERE o.object_type IN ('Memory', 'Crystal')",
        [],
        |r| r.get::<_, Option<i64>>(0),
    )
    .ok()
    .flatten()
}

fn read_metadata_value(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM store_metadata WHERE key = ?1",
        [key],
        |r| r.get::<_, String>(0),
    )
    .ok()
}

fn read_store_generation(conn: &Connection) -> i64 {
    conn.query_row(
        "SELECT value FROM store_metadata WHERE key = 'store_generation'",
        [],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .and_then(|s| s.parse::<i64>().ok())
    .unwrap_or(0)
}

fn resolve_edge_id(conn: &Connection, id: &str) -> Result<Option<String>> {
    let direct: Option<String> = conn
        .query_row(
            "SELECT edge_id FROM canonical_objects WHERE edge_id = ?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    if direct.is_some() {
        return Ok(direct);
    }
    let aliased: Option<String> = conn
        .query_row(
            "SELECT edge_id FROM remote_aliases WHERE remote_id = ?1 LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(aliased)
}

fn chunk_placeholders(len: usize) -> String {
    std::iter::repeat_n("?", len).collect::<Vec<_>>().join(",")
}

fn row_to_raw_object(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawObjectRow> {
    Ok(RawObjectRow {
        edge_id: row.get(0)?,
        remote_id: row.get(1)?,
        space_id: row.get(2)?,
        canonical_json: row.get(3)?,
        origin: row.get(4)?,
        generation: row.get(5)?,
        recorded_at_unix_ms: row.get(6)?,
        event_start: row.get(7)?,
        created_at_unix_ms: row.get(8)?,
        updated_at_unix_ms: row.get(9)?,
    })
}

/// Resolve nmem-edge remote ids (public memory ids) for a bounded set of edge ids.
/// `remote_aliases` has no index on `edge_id`, so the correlated subquery used
/// per SELECT row costs a full scan of the alias table: bulk resolve instead.
fn load_public_ids(conn: &Connection, ids: &[String]) -> Result<HashMap<String, String>> {
    let mut map: HashMap<String, String> = HashMap::new();
    for chunk in ids.chunks(400) {
        if chunk.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT edge_id, remote_id FROM remote_aliases WHERE edge_id IN ({}) ORDER BY remote_identity, remote_id",
            chunk_placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (edge_id, remote_id) in rows {
            map.entry(edge_id).or_insert(remote_id);
        }
    }
    Ok(map)
}

fn attach_public_ids(conn: &Connection, rows: &mut [RawObjectRow]) -> Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = rows.iter().map(|r| r.edge_id.clone()).collect();
    let mut aliases = load_public_ids(conn, &ids)?;
    for row in rows.iter_mut() {
        row.remote_id = aliases.remove(&row.edge_id);
    }
    Ok(())
}

/// Labels for a bounded set of memories (never the whole table).
fn load_labels_for(conn: &Connection, ids: &[String]) -> Result<HashMap<String, Vec<String>>> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for chunk in ids.chunks(400) {
        if chunk.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT edge_id, label FROM object_labels WHERE edge_id IN ({}) ORDER BY label ASC",
            chunk_placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (edge_id, label) in rows {
            map.entry(edge_id).or_default().push(label);
        }
    }
    Ok(map)
}

fn load_node_meta(conn: &Connection, ids: &[String]) -> Result<HashMap<String, NodeMeta>> {
    let mut meta: HashMap<String, NodeMeta> = HashMap::new();
    let aliases = load_public_ids(conn, ids)?;
    for chunk in ids.chunks(400) {
        if chunk.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT
                o.edge_id,
                o.canonical_json,
                o.recorded_at_unix_ms
             FROM canonical_objects AS o
             WHERE o.edge_id IN ({})
               AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.edge_id = o.edge_id)",
            chunk_placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (edge_id, json_str, recorded_at) in rows {
            let remote_id = aliases.get(&edge_id).cloned();
            let parsed: Value = serde_json::from_str(&json_str).unwrap_or(Value::Null);
            let content = parsed
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let title = extract_title(&parsed, content, &edge_id);
            let unit_type = parsed
                .get("unit_type")
                .and_then(Value::as_str)
                .unwrap_or("memory")
                .to_string();
            let structure = infer_lint_structure(content, &unit_type);
            let public_id = remote_id.unwrap_or_else(|| edge_id.clone());
            meta.insert(
                edge_id.clone(),
                NodeMeta {
                    edge_id,
                    public_id,
                    title,
                    unit_type,
                    recorded_at_unix_ms: recorded_at,
                    profiles: structure.profiles,
                },
            );
        }
    }
    Ok(meta)
}

/// Walk the relationship graph outward from `focus` for `depth` hops and return
/// only that subgraph: the whole store is never loaded for a list page or one
/// memory's history panel.
fn load_relationship_index_bfs(
    conn: &Connection,
    focus: &[String],
    depth: usize,
) -> Result<RelationshipIndex> {
    let mut visited: BTreeSet<String> = focus.iter().cloned().collect();
    let mut frontier: Vec<String> = focus.to_vec();
    let mut all_edges: Vec<RawEdge> = Vec::new();
    let mut seen_rels: HashSet<String> = HashSet::new();

    for _ in 0..depth.max(1) {
        if frontier.is_empty() {
            break;
        }
        let mut next: Vec<String> = Vec::new();
        for chunk in frontier.chunks(400) {
            let ph = chunk_placeholders(chunk.len());
            let sql = format!(
                "SELECT relationship_id, from_edge_id, to_edge_id,
                    CASE WHEN relation_type = 'MEMORY_RELATES_TO' AND json_valid(canonical_json)
                         THEN COALESCE(NULLIF(json_extract(canonical_json, '$.properties.relation_type'), ''), relation_type)
                         ELSE relation_type END
                 FROM relationships
                 WHERE (from_edge_id IN ({ph}) OR to_edge_id IN ({ph}))
                   AND CASE WHEN relation_type = 'MEMORY_RELATES_TO' AND json_valid(canonical_json)
                            THEN COALESCE(json_extract(canonical_json, '$.properties.status'), 'active') = 'active'
                            ELSE 1 END"
            );
            let mut binds: Vec<&String> = chunk.iter().collect();
            binds.extend(chunk.iter());
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params_from_iter(binds), |r| {
                    Ok(RawEdge {
                        relationship_id: r.get(0)?,
                        from_edge_id: r.get(1)?,
                        to_edge_id: r.get(2)?,
                        relation_type: r.get(3)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for edge in rows {
                if !seen_rels.insert(edge.relationship_id.clone()) {
                    continue;
                }
                for id in [&edge.from_edge_id, &edge.to_edge_id] {
                    if visited.insert(id.clone()) {
                        next.push(id.clone());
                    }
                }
                all_edges.push(edge);
            }
        }
        frontier = next;
    }

    let node_ids: Vec<String> = visited.into_iter().collect();
    let node_meta = load_node_meta(conn, &node_ids)?;

    let mut inbound: HashMap<String, Vec<RelatedMemoryBrief>> = HashMap::new();
    let mut outbound: HashMap<String, Vec<RelatedMemoryBrief>> = HashMap::new();
    for edge in &all_edges {
        if let Some(from_meta) = node_meta.get(&edge.from_edge_id) {
            inbound
                .entry(edge.to_edge_id.clone())
                .or_default()
                .push(related_brief(from_meta, &edge.relation_type));
        }
        if let Some(to_meta) = node_meta.get(&edge.to_edge_id) {
            outbound
                .entry(edge.from_edge_id.clone())
                .or_default()
                .push(related_brief(to_meta, &edge.relation_type));
        }
    }

    Ok(RelationshipIndex {
        node_meta,
        inbound,
        outbound,
        all_edges,
    })
}

fn related_brief(meta: &NodeMeta, relation_type: &str) -> RelatedMemoryBrief {
    RelatedMemoryBrief {
        edge_id: meta.edge_id.clone(),
        public_id: meta.public_id.clone(),
        title: meta.title.clone(),
        relation_type: relation_type.to_string(),
        unit_type: meta.unit_type.clone(),
        recorded_at_unix_ms: meta.recorded_at_unix_ms,
    }
}

/// Translate a user query into an fts5 MATCH expression. The trigram tokenizer
/// needs at least three characters per term; shorter terms return `None` so the
/// caller falls back to LIKE scanning instead of silently matching nothing.
fn fts_query_expr(raw: &str) -> Option<String> {
    let mut terms: Vec<String> = Vec::new();
    for term in raw.split_whitespace() {
        let cleaned: String = term
            .chars()
            .filter(|c| !matches!(c, '"' | '\'' | '*' | '(' | ')' | ':' | '^' | '-'))
            .collect();
        if cleaned.chars().count() < 3 {
            return None;
        }
        terms.push(format!("\"{cleaned}\""));
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" AND "))
    }
}

fn build_memory_summary(
    row: &RawObjectRow,
    labels_map: &HashMap<String, Vec<String>>,
    rel_index: &RelationshipIndex,
    highlight: Option<&str>,
) -> MemorySummary {
    let parsed: Value = serde_json::from_str(&row.canonical_json).unwrap_or(Value::Null);
    let content = parsed
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let title = extract_title(&parsed, content, &row.edge_id);
    let unit_type = parsed
        .get("unit_type")
        .and_then(Value::as_str)
        .unwrap_or("memory")
        .to_string();
    let importance = parsed
        .get("importance")
        .and_then(Value::as_f64)
        .unwrap_or(0.5);
    let source = parsed
        .get("source")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    let mut labels = labels_map.get(&row.edge_id).cloned().unwrap_or_default();
    if labels.is_empty() {
        if let Some(arr) = parsed.get("labels").and_then(Value::as_array) {
            for v in arr {
                if let Some(s) = v.as_str() {
                    labels.push(s.to_string());
                }
            }
        }
    }

    let structure = infer_lint_structure(content, &unit_type);
    let evolution = compute_evolution(&row.edge_id, rel_index);
    let inbound_len = rel_index.inbound.get(&row.edge_id).map_or(0, Vec::len);
    let outbound_len = rel_index.outbound.get(&row.edge_id).map_or(0, Vec::len);
    // When a search term is present, prefer an excerpt that actually contains it
    // so the list can show why the memory matched.
    let excerpt = highlight
        .and_then(|needle| extract_match_snippet(content, needle))
        .unwrap_or_else(|| extract_excerpt(content));

    MemorySummary {
        edge_id: row.edge_id.clone(),
        public_id: row.remote_id.clone().unwrap_or_else(|| row.edge_id.clone()),
        space_id: row.space_id.clone(),
        title,
        excerpt,
        unit_type,
        labels,
        importance,
        source,
        origin: row.origin.clone(),
        generation: row.generation,
        recorded_at_unix_ms: row.recorded_at_unix_ms,
        event_start: row.event_start.clone(),
        created_at_unix_ms: row.created_at_unix_ms,
        updated_at_unix_ms: row.updated_at_unix_ms,
        relation_count: inbound_len + outbound_len,
        evolution,
        structure,
    }
}

fn compute_evolution(edge_id: &str, rel_index: &RelationshipIndex) -> EvolutionState {
    let inbound = rel_index.inbound.get(edge_id).cloned().unwrap_or_default();
    let outbound = rel_index.outbound.get(edge_id).cloned().unwrap_or_default();

    let superseded_by: Vec<RelatedMemoryBrief> = inbound
        .iter()
        .filter(|r| is_superseding_relation(&r.relation_type))
        .cloned()
        .collect();

    let evolves_from: Vec<RelatedMemoryBrief> = outbound
        .iter()
        .filter(|r| is_superseding_relation(&r.relation_type))
        .cloned()
        .collect();

    let confirmed_by_count = inbound
        .iter()
        .filter(|r| {
            matches!(
                r.relation_type.to_ascii_lowercase().as_str(),
                "confirms" | "supports"
            )
        })
        .count();

    let disputed_by_count = inbound
        .iter()
        .filter(|r| {
            matches!(
                r.relation_type.to_ascii_lowercase().as_str(),
                "contradicts" | "challenges"
            )
        })
        .count();

    let status = if !superseded_by.is_empty() {
        "superseded"
    } else if disputed_by_count > 0 {
        "disputed"
    } else {
        "active"
    }
    .to_string();

    EvolutionState {
        status,
        superseded_by,
        evolves_from,
        confirmed_by_count,
        disputed_by_count,
    }
}

fn is_superseding_relation(rel: &str) -> bool {
    SUPERSEDING_RELATIONS
        .iter()
        .any(|r| r.eq_ignore_ascii_case(rel))
}

pub fn classify_relation(rel: &str) -> &'static str {
    match rel.to_ascii_lowercase().as_str() {
        "evolves" | "replaces" | "supersedes" => "evolution",
        "confirms" | "supports" => "confirmation",
        "contradicts" | "challenges" => "dispute",
        _ => "semantic",
    }
}

fn extract_title(parsed: &Value, content: &str, fallback_id: &str) -> String {
    if let Some(t) = parsed.get("title").and_then(Value::as_str) {
        let trimmed = t.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("# ") {
            let t = rest.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    fallback_id.to_string()
}

/// Excerpt window centred on the first case-insensitive occurrence of `needle`,
/// with a leading ellipsis when the match is not at the start of the body.
fn extract_match_snippet(content: &str, needle: &str) -> Option<String> {
    let needle = needle.trim();
    if needle.is_empty() {
        return None;
    }
    let haystack = content.to_lowercase();
    let lower = needle.to_lowercase();
    let byte_pos = haystack.find(&lower)?;
    // byte offset in the lowercased string == byte offset in the original for
    // ASCII-preserving lowercasing of CJK/ASCII content
    let mut start = byte_pos.saturating_sub(60);
    while start > 0 && !content.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (byte_pos + lower.len() + 120).min(content.len());
    while end < content.len() && !content.is_char_boundary(end) {
        end += 1;
    }
    let window = content[start..end].trim();
    // strip markdown scaffolding so the snippet reads like prose
    let cleaned = window
        .lines()
        .map(|line| line.trim_start_matches('#').trim())
        .collect::<Vec<_>>()
        .join(" ")
        .replace('`', "")
        .replace("**", "")
        .replace("  ", " ");
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.push_str(&cleaned);
    if end < content.len() {
        out.push('…');
    }
    Some(truncate_chars(&out, 200))
}

fn extract_excerpt(content: &str) -> String {
    let mut in_conclusion = false;
    let mut in_fence = false;
    let mut fallback_line: Option<String> = None;

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.is_empty() {
            continue;
        }
        if let Some(h2) = trimmed.strip_prefix("## ") {
            let h = h2.trim();
            if h == "一句话结论" || h.eq_ignore_ascii_case("conclusion") {
                in_conclusion = true;
                continue;
            } else if in_conclusion {
                break;
            }
            continue;
        }
        if trimmed.starts_with('#') || trimmed.starts_with('|') {
            continue;
        }
        if in_conclusion {
            return truncate_chars(trimmed, 180);
        }
        if fallback_line.is_none() {
            fallback_line = Some(truncate_chars(trimmed, 180));
        }
    }
    fallback_line.unwrap_or_default()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}...")
    } else {
        taken
    }
}

/// Infers nmem-lint structural properties directly from the Markdown content.
pub fn infer_lint_structure(content: &str, unit_type: &str) -> LintStructure {
    let mut sections = Vec::new();
    let mut profiles = BTreeSet::new();
    let mut in_fence = false;
    let mut fence_lang = String::new();
    let mut fence_buf = String::new();
    let mut code_block_count = 0usize;
    let mut ascii_diagram_count = 0usize;
    let mut table_count = 0usize;
    let mut prev_was_table = false;

    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("```") {
            if !in_fence {
                in_fence = true;
                fence_lang = rest.trim().to_ascii_lowercase();
                fence_buf.clear();
                code_block_count += 1;
            } else {
                in_fence = false;
                if (fence_lang.is_empty() || fence_lang == "text" || fence_lang == "ascii")
                    && looks_like_ascii_graph(&fence_buf)
                {
                    ascii_diagram_count += 1;
                }
                fence_buf.clear();
            }
            prev_was_table = false;
            continue;
        }
        if in_fence {
            fence_buf.push_str(line);
            fence_buf.push('\n');
            continue;
        }
        if let Some(h2) = trimmed.strip_prefix("## ") {
            let name = h2.trim().to_string();
            match name.as_str() {
                "设计图" | "设计" | "架构图" | "架构" => {
                    profiles.insert("design".to_string());
                }
                "归因图" | "归因" | "故障链" => {
                    profiles.insert("attribution".to_string());
                }
                "方案图" | "方案" | "修复方案" => {
                    profiles.insert("solution".to_string());
                }
                "流程图" | "流程" | "路径与机制" => {
                    profiles.insert("procedure".to_string());
                }
                _ => {}
            }
            sections.push(name);
            prev_was_table = false;
            continue;
        }
        let is_table_line = trimmed.starts_with('|') && trimmed.ends_with('|') && trimmed.len() > 2;
        if is_table_line && !prev_was_table {
            table_count += 1;
        }
        prev_was_table = is_table_line;
    }

    if unit_type.eq_ignore_ascii_case("decision") {
        profiles.insert("design".to_string());
    } else if unit_type.eq_ignore_ascii_case("procedure") {
        profiles.insert("procedure".to_string());
    }
    if profiles.is_empty() {
        profiles.insert("general".to_string());
    }

    let has_sec = |names: &[&str]| {
        sections
            .iter()
            .any(|s| names.iter().any(|n| s.eq_ignore_ascii_case(n)))
    };

    let has_conclusion = has_sec(&["一句话结论", "Conclusion"]);
    let has_evidence = has_sec(&["证据", "Evidence"]);
    let has_next_actions = has_sec(&["后续动作", "Next Actions"]);
    let has_metrics_table = has_sec(&["关键指标口径", "Key Metric Calculations"]);
    let has_full = has_sec(&["背景与范围"])
        && has_sec(&["不变量与边界"])
        && has_sec(&["替代方案"])
        && has_sec(&["影响与风险"])
        && has_sec(&["验证与复核"])
        && has_sec(&["剩余未知与演进条件"]);

    let schema_tier = if has_conclusion && has_evidence && has_next_actions && has_full {
        "full"
    } else if has_conclusion && has_evidence && has_next_actions {
        "base"
    } else {
        "freeform"
    }
    .to_string();

    let has_latex = content.contains("$$")
        || content.split('$').enumerate().any(|(idx, seg)| {
            idx % 2 == 1 && !seg.trim().is_empty() && seg.len() < 120 && !seg.contains('\n')
        });

    LintStructure {
        sections,
        profiles: profiles.into_iter().collect(),
        has_conclusion,
        has_evidence,
        has_next_actions,
        has_ascii_diagram: ascii_diagram_count > 0,
        has_latex,
        has_metrics_table,
        table_count,
        code_block_count,
        ascii_diagram_count,
        schema_tier,
    }
}

fn looks_like_ascii_graph(content: &str) -> bool {
    let mut bracket_nodes = 0usize;
    let mut box_borders = 0usize;
    let mut connectors = 0usize;
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('+')
            && line.ends_with('+')
            && line.len() >= 5
            && line[1..line.len() - 1].chars().all(|c| c == '-')
        {
            box_borders += 1;
        }
        let mut rest = line;
        while let Some(open) = rest.find('[') {
            let after = &rest[open + 1..];
            if let Some(close) = after.find(']') {
                if !after[..close].trim().is_empty() {
                    bracket_nodes += 1;
                }
                rest = &after[close + 1..];
            } else {
                break;
            }
        }
        connectors += line.matches("->").count()
            + line.matches("<-").count()
            + usize::from(matches!(line, "|" | "v" | "^"));
    }
    (bracket_nodes >= 2 || box_borders >= 4) && connectors >= 2
}

pub fn unix_ms_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
