use clap::{Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(
    name = "nmem-view",
    version,
    about = "Read-only interactive web UI for nmem-edge immutable memories"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Start the nmem-view HTTP server
    Serve(ServeConfig),
    /// Generate a new TOTP secret, otpauth:// URI, and terminal QR code
    InitOtp {
        /// Issuer name shown in authenticator apps
        #[arg(long, env = "NMEM_VIEW_OTP_ISSUER", default_value = "nmem-view")]
        issuer: String,
        /// Account label shown in authenticator apps
        #[arg(long, env = "NMEM_VIEW_OTP_ACCOUNT", default_value = "owner")]
        account: String,
        /// Optional path to write the Base32 secret (chmod 0600 on Unix)
        #[arg(long)]
        write_secret_file: Option<PathBuf>,
    },
    /// Install a staged upgrade (MANIFEST + binary) from a directory
    Upgrade {
        /// Directory holding MANIFEST and the staged binary
        #[arg(long, env = "NMEM_VIEW_UPGRADE_DIR")]
        dir: PathBuf,
        /// Executable to replace (defaults to the running binary)
        #[arg(long)]
        binary: Option<PathBuf>,
        /// Only verify and report the staged artifact
        #[arg(long, default_value_t = false)]
        check: bool,
    },
    /// Seed a standalone demo nmem-edge SQLite database with rich nmem-lint memories
    SeedDemo {
        /// Destination SQLite database file path
        #[arg(long, default_value = "./demo-edge.sqlite3")]
        db: PathBuf,
        /// Overwrite existing database file if present
        #[arg(long, default_value_t = false)]
        force: bool,
    },
}

#[derive(Parser, Debug, Clone)]
pub struct ServeConfig {
    /// Path to nmem-edge SQLite database (e.g. /var/lib/nmem-edge/store.sqlite3)
    #[arg(long, env = "NMEM_VIEW_DB_PATH")]
    pub db_path: PathBuf,

    /// Path to nmem-view's own state SQLite DB (sessions, TTL share links, OTP replay guard)
    #[arg(
        long,
        env = "NMEM_VIEW_STATE_DB",
        default_value = "./nmem-view-state.sqlite3"
    )]
    pub state_db: PathBuf,

    /// Listen address (host:port)
    #[arg(long, env = "NMEM_VIEW_LISTEN", default_value = "127.0.0.1:8787")]
    pub listen: String,

    /// URL path prefix for sub-path deployments behind a reverse proxy (e.g. /nmem-view).
    /// Build the SPA with the same NMEM_VIEW_BASE_PATH value.
    #[arg(long, env = "NMEM_VIEW_BASE_PATH", default_value = "")]
    pub base_path: String,

    /// Open nmem-edge DB strictly read-only (disables SQLite trigger installation; uses generation polling)
    #[arg(long, env = "NMEM_VIEW_DB_READONLY", default_value_t = false)]
    pub db_readonly: bool,

    /// Base32-encoded TOTP secret for login (RFC 6238, SHA1, 6 digits, 30s period)
    #[arg(long, env = "NMEM_VIEW_TOTP_SECRET")]
    pub totp_secret: Option<String>,

    /// Path to file containing the Base32-encoded TOTP secret
    #[arg(long, env = "NMEM_VIEW_TOTP_SECRET_FILE")]
    pub totp_secret_file: Option<PathBuf>,

    /// Disable TOTP login (for local development only)
    #[arg(long, env = "NMEM_VIEW_DISABLE_AUTH", default_value_t = false)]
    pub disable_auth: bool,

    /// Absolute session cap in hours (a sliding session still dies eventually)
    #[arg(long, env = "NMEM_VIEW_SESSION_TTL_HOURS", default_value_t = 168)]
    pub session_ttl_hours: u64,

    /// Idle session timeout in minutes: activity extends the session, an idle
    /// tab expires it and the browser drops the cookie
    #[arg(long, env = "NMEM_VIEW_SESSION_IDLE_MINUTES", default_value_t = 60)]
    pub session_idle_minutes: u64,

    /// Minimum gap between session cookie refreshes (seconds)
    #[arg(long, env = "NMEM_VIEW_SESSION_RENEW_SECS", default_value_t = 300)]
    pub session_renew_secs: u64,

    /// Directory where an external agent can stage an upgrade (MANIFEST + binary)
    #[arg(long, env = "NMEM_VIEW_UPGRADE_DIR")]
    pub upgrade_dir: Option<std::path::PathBuf>,

    /// Bearer token required by POST /api/admin/upgrade
    #[arg(long, env = "NMEM_VIEW_UPGRADE_TOKEN")]
    pub upgrade_token: Option<String>,

    /// How often to look for a staged upgrade (0 disables the watcher)
    #[arg(long, env = "NMEM_VIEW_UPGRADE_POLL_SECS", default_value_t = 60)]
    pub upgrade_poll_secs: u64,

    /// Set Secure flag on session cookies (enable when served behind HTTPS)
    #[arg(long, env = "NMEM_VIEW_SECURE_COOKIE", default_value_t = false)]
    pub secure_cookie: bool,

    /// Public base URL used to format share links (e.g. https://memory.example.com)
    #[arg(long, env = "NMEM_VIEW_PUBLIC_URL")]
    pub public_url: Option<String>,

    /// Disable the SSE stream (clients fall back to manual refresh; useful when a
    /// proxy/terminal cannot stream, or for static previews)
    #[arg(long, env = "NMEM_VIEW_DISABLE_SSE", default_value_t = false)]
    pub disable_sse: bool,

    /// Fallback poll interval in milliseconds for DB change detection
    #[arg(long, env = "NMEM_VIEW_POLL_MS", default_value_t = 1000)]
    pub poll_ms: u64,

    /// Wall-clock ceiling in seconds for one filtered (full-scan) list request.
    /// SQLite interrupts the statement when it passes, so the API answers a
    /// retryable 503 instead of holding a thread on a cold page cache. `0`
    /// disables the deadline.
    #[arg(long, env = "NMEM_VIEW_FULL_SCAN_DEADLINE_SECS", default_value_t = 20)]
    pub full_scan_deadline_secs: u64,
}

impl ServeConfig {
    pub fn resolve_totp_secret(&self) -> anyhow::Result<Option<String>> {
        if self.disable_auth {
            return Ok(None);
        }
        if let Some(secret) = &self.totp_secret {
            let trimmed = secret.trim().to_string();
            if !trimmed.is_empty() {
                return Ok(Some(trimmed));
            }
        }
        if let Some(path) = &self.totp_secret_file {
            let content = std::fs::read_to_string(path)?;
            let trimmed = content.trim().to_string();
            if !trimmed.is_empty() {
                return Ok(Some(trimmed));
            }
        }
        Ok(None)
    }
}
