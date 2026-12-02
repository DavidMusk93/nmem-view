use crate::edge_db::unix_ms_now;
use anyhow::{Context, Result};
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const DEFAULT_SESSION_RENEW_THROTTLE_MS: i64 = 5 * 60 * 1000;

/// Result of validating a session cookie.
#[derive(Clone, Copy, Debug, Default)]
pub struct SessionTouch {
    pub valid: bool,
    /// Activity was recorded and the client should get a refreshed cookie.
    pub renewed: bool,
}

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ShareLinkRecord {
    pub token: String,
    pub edge_id: String,
    pub label: Option<String>,
    pub created_at_unix_ms: i64,
    pub expires_at_unix_ms: i64,
    pub max_views: Option<i64>,
    pub view_count: i64,
    pub revoked: bool,
    pub include_graph: bool,
}

#[derive(Clone, Debug)]
pub struct StateDb {
    path: PathBuf,
}

impl StateDb {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let db = Self { path };
        db.init_schema()?;
        Ok(db)
    }

    fn connect(&self) -> Result<Connection> {
        let conn = Connection::open(&self.path)
            .with_context(|| format!("failed to open state DB {}", self.path.display()))?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        Ok(conn)
    }

    fn init_schema(&self) -> Result<()> {
        let conn = self.connect()?;
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                created_at_unix_ms INTEGER NOT NULL,
                expires_at_unix_ms INTEGER NOT NULL,
                last_seen_unix_ms INTEGER NOT NULL
            ) STRICT;

            CREATE TABLE IF NOT EXISTS share_links (
                token TEXT PRIMARY KEY,
                edge_id TEXT NOT NULL,
                label TEXT,
                created_at_unix_ms INTEGER NOT NULL,
                expires_at_unix_ms INTEGER NOT NULL,
                max_views INTEGER,
                view_count INTEGER NOT NULL DEFAULT 0,
                revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0, 1)),
                include_graph INTEGER NOT NULL DEFAULT 1 CHECK(include_graph IN (0, 1))
            ) STRICT;
            CREATE INDEX IF NOT EXISTS share_links_edge_idx ON share_links(edge_id, created_at_unix_ms DESC);

            CREATE TABLE IF NOT EXISTS otp_state (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            ) STRICT;
            ",
        )?;
        Ok(())
    }

    /// Enforces TOTP single-use per 30s time step. Returns Ok(true) if step is fresh and recorded,
    /// or Ok(false) if this step (or a newer one) was already consumed.
    pub fn consume_totp_step(&self, step: u64) -> Result<bool> {
        let conn = self.connect()?;
        let last: Option<u64> = conn
            .query_row(
                "SELECT value FROM otp_state WHERE key = 'last_used_step'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .and_then(|s| s.parse().ok());

        if let Some(prev) = last {
            if step <= prev {
                return Ok(false);
            }
        }
        conn.execute(
            "INSERT INTO otp_state(key, value) VALUES ('last_used_step', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [step.to_string()],
        )?;
        Ok(true)
    }

    pub fn create_session(&self, ttl_hours: u64) -> Result<String> {
        self.create_session_with_idle(ttl_hours, None)
    }

    /// Create a session whose own `expires_at` may be shorter than the absolute
    /// cap (an idle window), so a browser that goes away cannot keep it alive.
    pub fn create_session_with_idle(&self, ttl_hours: u64, idle_ms: Option<i64>) -> Result<String> {
        let token = generate_random_token(32);
        let token_hash = sha256_hex(token.as_bytes());
        let now = unix_ms_now();
        let absolute = now + (ttl_hours.clamp(1, 24 * 365) as i64) * 3_600_000;
        let expires = match idle_ms {
            Some(idle) if idle > 0 => absolute.min(now + idle),
            _ => absolute,
        };
        let conn = self.connect()?;
        conn.execute(
            "INSERT INTO sessions(token_hash, created_at_unix_ms, expires_at_unix_ms, last_seen_unix_ms)
             VALUES (?1, ?2, ?3, ?2)",
            params![token_hash, now, expires],
        )?;
        // Opportunistic cleanup of expired sessions
        let _ = conn.execute("DELETE FROM sessions WHERE expires_at_unix_ms <= ?1", [now]);
        Ok(token)
    }

    /// Validate a session against both the idle window and the absolute cap.
    ///
    /// Activity extends `last_seen`, so an operator who keeps using the UI stays
    /// signed in; an idle session dies after `idle_ms`. The absolute cap keeps a
    /// sliding session from living forever. Writes are throttled to once per
    /// `SESSION_RENEW_THROTTLE_MS` so a busy client does not write on every call.
    pub fn touch_session(
        &self,
        token: &str,
        idle_ms: i64,
        absolute_hours: u64,
    ) -> Result<SessionTouch> {
        self.touch_session_throttled(
            token,
            idle_ms,
            absolute_hours,
            DEFAULT_SESSION_RENEW_THROTTLE_MS,
        )
    }

    pub fn touch_session_throttled(
        &self,
        token: &str,
        idle_ms: i64,
        absolute_hours: u64,
        renew_throttle_ms: i64,
    ) -> Result<SessionTouch> {
        if token.trim().is_empty() {
            return Ok(SessionTouch::default());
        }
        let token_hash = sha256_hex(token.as_bytes());
        let now = unix_ms_now();
        let conn = self.connect()?;
        let row: Option<(i64, i64, i64)> = conn
            .query_row(
                "SELECT expires_at_unix_ms, last_seen_unix_ms, created_at_unix_ms
                 FROM sessions WHERE token_hash = ?1",
                [&token_hash],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;

        let Some((expires_at, last_seen, created_at)) = row else {
            return Ok(SessionTouch::default());
        };
        let absolute_cap = created_at + (absolute_hours.clamp(1, 24 * 365) as i64) * 3_600_000;

        if now >= expires_at || now >= absolute_cap || now - last_seen > idle_ms {
            let _ = conn.execute("DELETE FROM sessions WHERE token_hash = ?1", [&token_hash]);
            return Ok(SessionTouch::default());
        }

        let stale_for = now - last_seen;
        let renew = stale_for >= renew_throttle_ms.max(0);
        if renew {
            let _ = conn.execute(
                "UPDATE sessions SET last_seen_unix_ms = ?2, expires_at_unix_ms = MIN(expires_at_unix_ms, ?3)
                 WHERE token_hash = ?1",
                params![token_hash, now, absolute_cap],
            );
        }
        Ok(SessionTouch {
            valid: true,
            renewed: renew,
        })
    }

    pub fn validate_session(&self, token: &str) -> Result<bool> {
        Ok(self.touch_session(token, i64::MAX, 24 * 365)?.valid)
    }

    pub fn delete_session(&self, token: &str) -> Result<()> {
        let token_hash = sha256_hex(token.as_bytes());
        let conn = self.connect()?;
        conn.execute("DELETE FROM sessions WHERE token_hash = ?1", [token_hash])?;
        Ok(())
    }

    pub fn create_share(
        &self,
        edge_id: &str,
        ttl_seconds: u64,
        label: Option<String>,
        max_views: Option<i64>,
        include_graph: bool,
    ) -> Result<ShareLinkRecord> {
        let ttl = ttl_seconds.clamp(60, 90 * 86_400);
        let token = generate_random_token(24);
        let now = unix_ms_now();
        let expires = now + (ttl as i64) * 1000;
        let clean_label = label
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let clean_max_views = max_views.filter(|v| *v > 0);
        let conn = self.connect()?;
        conn.execute(
            "INSERT INTO share_links(
                token, edge_id, label, created_at_unix_ms, expires_at_unix_ms,
                max_views, view_count, revoked, include_graph
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, ?7)",
            params![
                token,
                edge_id,
                clean_label,
                now,
                expires,
                clean_max_views,
                if include_graph { 1 } else { 0 }
            ],
        )?;
        Ok(ShareLinkRecord {
            token,
            edge_id: edge_id.to_string(),
            label: clean_label,
            created_at_unix_ms: now,
            expires_at_unix_ms: expires,
            max_views: clean_max_views,
            view_count: 0,
            revoked: false,
            include_graph,
        })
    }

    pub fn list_shares_for_memory(&self, edge_id: &str) -> Result<Vec<ShareLinkRecord>> {
        let conn = self.connect()?;
        let mut stmt = conn.prepare(
            "SELECT token, edge_id, label, created_at_unix_ms, expires_at_unix_ms,
                    max_views, view_count, revoked, include_graph
             FROM share_links
             WHERE edge_id = ?1
             ORDER BY created_at_unix_ms DESC
             LIMIT 50",
        )?;
        let rows = stmt
            .query_map([edge_id], |r| {
                Ok(ShareLinkRecord {
                    token: r.get(0)?,
                    edge_id: r.get(1)?,
                    label: r.get(2)?,
                    created_at_unix_ms: r.get(3)?,
                    expires_at_unix_ms: r.get(4)?,
                    max_views: r.get(5)?,
                    view_count: r.get(6)?,
                    revoked: r.get::<_, i64>(7)? != 0,
                    include_graph: r.get::<_, i64>(8)? != 0,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn revoke_share(&self, token: &str) -> Result<bool> {
        let conn = self.connect()?;
        let changed = conn.execute(
            "UPDATE share_links SET revoked = 1 WHERE token = ?1",
            [token],
        )?;
        Ok(changed > 0)
    }

    /// Validates a share token, checks TTL, revocation, and max_views, and atomically increments view_count.
    pub fn consume_share(&self, token: &str) -> Result<ShareConsumeOutcome> {
        let now = unix_ms_now();
        let mut conn = self.connect()?;
        let tx = conn.transaction()?;
        let rec: Option<ShareLinkRecord> = tx
            .query_row(
                "SELECT token, edge_id, label, created_at_unix_ms, expires_at_unix_ms,
                        max_views, view_count, revoked, include_graph
                 FROM share_links
                 WHERE token = ?1",
                [token],
                |r| {
                    Ok(ShareLinkRecord {
                        token: r.get(0)?,
                        edge_id: r.get(1)?,
                        label: r.get(2)?,
                        created_at_unix_ms: r.get(3)?,
                        expires_at_unix_ms: r.get(4)?,
                        max_views: r.get(5)?,
                        view_count: r.get(6)?,
                        revoked: r.get::<_, i64>(7)? != 0,
                        include_graph: r.get::<_, i64>(8)? != 0,
                    })
                },
            )
            .optional()?;

        let Some(mut rec) = rec else {
            return Ok(ShareConsumeOutcome::NotFound);
        };
        if rec.revoked {
            return Ok(ShareConsumeOutcome::Revoked);
        }
        if rec.expires_at_unix_ms <= now {
            return Ok(ShareConsumeOutcome::Expired);
        }
        if let Some(max_v) = rec.max_views {
            if rec.view_count >= max_v {
                return Ok(ShareConsumeOutcome::ViewLimitReached);
            }
        }
        tx.execute(
            "UPDATE share_links SET view_count = view_count + 1 WHERE token = ?1",
            [token],
        )?;
        tx.commit()?;
        rec.view_count += 1;
        Ok(ShareConsumeOutcome::Valid(rec))
    }
}

pub enum ShareConsumeOutcome {
    Valid(ShareLinkRecord),
    NotFound,
    Revoked,
    Expired,
    ViewLimitReached,
}

fn generate_random_token(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(byte_len * 2);
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}
