use anyhow::{Context, Result};
use rusqlite::{
    params_from_iter, types::Value as SqlValue, Connection, OpenFlags, OptionalExtension,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::time::Duration;

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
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

    pub fn triggers_installed(&self) -> bool {
        self.triggers_installed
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

        let mut sql = String::from(
            "SELECT
                o.edge_id,
                (SELECT a.remote_id FROM remote_aliases a WHERE a.edge_id = o.edge_id ORDER BY a.remote_identity, a.remote_id LIMIT 1),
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
            let pattern = format!("%{}%", q.to_lowercase());
            bind.push(SqlValue::Text(pattern));
            let idx = bind.len();
            sql.push_str(&format!(
                " AND (LOWER(o.canonical_json) LIKE ?{idx} OR LOWER(o.edge_id) LIKE ?{idx} OR EXISTS (SELECT 1 FROM remote_aliases a WHERE a.edge_id = o.edge_id AND LOWER(a.remote_id) LIKE ?{idx}))"
            ));
        }

        sql.push_str(
            " ORDER BY COALESCE(o.recorded_at_unix_ms, o.created_at_unix_ms) DESC, o.edge_id DESC",
        );

        let mut stmt = conn.prepare(&sql)?;
        let raw_rows: Vec<RawObjectRow> = stmt
            .query_map(params_from_iter(bind), |row| {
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
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let labels_map = load_all_labels(&conn)?;
        let rel_index = load_relationship_index(&conn)?;

        let mut items = Vec::with_capacity(raw_rows.len());
        for row in raw_rows {
            let summary = build_memory_summary(&row, &labels_map, &rel_index);
            if let Some(ut) = query.unit_type.as_deref().filter(|s| !s.is_empty()) {
                if !summary.unit_type.eq_ignore_ascii_case(ut) {
                    continue;
                }
            }
            if let Some(st) = query
                .evolution_status
                .as_deref()
                .filter(|s| !s.is_empty() && *s != "all")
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
                    (SELECT a.remote_id FROM remote_aliases a WHERE a.edge_id = o.edge_id ORDER BY a.remote_identity, a.remote_id LIMIT 1),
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

        let labels_map = load_all_labels(&conn)?;
        let rel_index = load_relationship_index(&conn)?;
        let summary = build_memory_summary(&row, &labels_map, &rel_index);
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
        let rel_index = load_relationship_index(&conn)?;
        let labels_map = load_all_labels(&conn)?;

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

fn load_all_labels(conn: &Connection) -> Result<HashMap<String, Vec<String>>> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    let mut stmt = conn.prepare("SELECT edge_id, label FROM object_labels ORDER BY label ASC")?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (edge_id, label) in rows {
        map.entry(edge_id).or_default().push(label);
    }
    Ok(map)
}

fn load_relationship_index(conn: &Connection) -> Result<RelationshipIndex> {
    let mut node_meta = HashMap::new();
    let mut obj_stmt = conn.prepare(
        "SELECT
            o.edge_id,
            (SELECT a.remote_id FROM remote_aliases a WHERE a.edge_id = o.edge_id ORDER BY a.remote_identity, a.remote_id LIMIT 1),
            o.canonical_json,
            o.recorded_at_unix_ms
         FROM canonical_objects AS o
         WHERE o.object_type IN ('Memory', 'Crystal')
           AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.edge_id = o.edge_id)",
    )?;
    let objs = obj_stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<i64>>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    for (edge_id, remote_id, json_str, recorded_at) in objs {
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
        node_meta.insert(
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

    let mut rel_stmt = conn.prepare(
        "SELECT relationship_id, from_edge_id, to_edge_id, relation_type FROM relationships",
    )?;
    let all_edges: Vec<RawEdge> = rel_stmt
        .query_map([], |r| {
            Ok(RawEdge {
                relationship_id: r.get(0)?,
                from_edge_id: r.get(1)?,
                to_edge_id: r.get(2)?,
                relation_type: r.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut inbound: HashMap<String, Vec<RelatedMemoryBrief>> = HashMap::new();
    let mut outbound: HashMap<String, Vec<RelatedMemoryBrief>> = HashMap::new();

    for edge in &all_edges {
        if let Some(from_meta) = node_meta.get(&edge.from_edge_id) {
            inbound
                .entry(edge.to_edge_id.clone())
                .or_default()
                .push(RelatedMemoryBrief {
                    edge_id: from_meta.edge_id.clone(),
                    public_id: from_meta.public_id.clone(),
                    title: from_meta.title.clone(),
                    relation_type: edge.relation_type.clone(),
                    unit_type: from_meta.unit_type.clone(),
                    recorded_at_unix_ms: from_meta.recorded_at_unix_ms,
                });
        }
        if let Some(to_meta) = node_meta.get(&edge.to_edge_id) {
            outbound
                .entry(edge.from_edge_id.clone())
                .or_default()
                .push(RelatedMemoryBrief {
                    edge_id: to_meta.edge_id.clone(),
                    public_id: to_meta.public_id.clone(),
                    title: to_meta.title.clone(),
                    relation_type: edge.relation_type.clone(),
                    unit_type: to_meta.unit_type.clone(),
                    recorded_at_unix_ms: to_meta.recorded_at_unix_ms,
                });
        }
    }

    Ok(RelationshipIndex {
        node_meta,
        inbound,
        outbound,
        all_edges,
    })
}

fn build_memory_summary(
    row: &RawObjectRow,
    labels_map: &HashMap<String, Vec<String>>,
    rel_index: &RelationshipIndex,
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
    let excerpt = extract_excerpt(content);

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
