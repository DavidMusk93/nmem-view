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

    /// Session TTL in hours
    #[arg(long, env = "NMEM_VIEW_SESSION_TTL_HOURS", default_value_t = 168)]
    pub session_ttl_hours: u64,

    /// Set Secure flag on session cookies (enable when served behind HTTPS)
    #[arg(long, env = "NMEM_VIEW_SECURE_COOKIE", default_value_t = false)]
    pub secure_cookie: bool,

    /// Public base URL used to format share links (e.g. https://memory.example.com)
    #[arg(long, env = "NMEM_VIEW_PUBLIC_URL")]
    pub public_url: Option<String>,

    /// Fallback poll interval in milliseconds for DB change detection
    #[arg(long, env = "NMEM_VIEW_POLL_MS", default_value_t = 1000)]
    pub poll_ms: u64,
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
