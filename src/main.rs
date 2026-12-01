use anyhow::Result;
use clap::Parser;
use nmem_view::auth::{build_otpauth_uri, generate_totp_secret, render_terminal_qr};
use nmem_view::config::{Cli, Command};
use nmem_view::demo::seed_demo_db;
use nmem_view::edge_db::{ChangeEvent, EdgeDb};
use nmem_view::server::{build_router, AppState};
use nmem_view::state_db::StateDb;
use nmem_view::watcher::spawn_db_watcher;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("nmem_view=info")),
        )
        .init();

    let cli = Cli::parse();
    match cli.command {
        Command::InitOtp {
            issuer,
            account,
            write_secret_file,
        } => {
            let secret = generate_totp_secret();
            let uri = build_otpauth_uri(&issuer, &account, &secret);
            let qr = render_terminal_qr(&uri)?;
            if let Some(path) = write_secret_file {
                if let Some(parent) = path.parent() {
                    if !parent.as_os_str().is_empty() {
                        std::fs::create_dir_all(parent)?;
                    }
                }
                std::fs::write(&path, format!("{secret}\n"))?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
                }
                println!("Saved secret to {} (mode 0600)", path.display());
            }
            println!("\nScan this QR code with Google Authenticator / 1Password / Bitwarden:\n");
            println!("{qr}");
            println!("Base32 Secret : {secret}");
            println!("otpauth URI   : {uri}");
            println!("\nStart server with:\n  NMEM_VIEW_TOTP_SECRET={secret} nmem-view serve --db-path /path/to/store.sqlite3\n");
            Ok(())
        }
        Command::SeedDemo { db, force } => {
            seed_demo_db(&db, force)?;
            println!("Seeded demo nmem-edge database at {}", db.display());
            Ok(())
        }
        Command::Serve(cfg) => {
            let totp_secret = cfg.resolve_totp_secret()?;
            if !cfg.disable_auth && totp_secret.is_none() {
                anyhow::bail!(
                    "TOTP authentication is enabled by default. Provide --totp-secret / NMEM_VIEW_TOTP_SECRET / --totp-secret-file (run `nmem-view init-otp` to generate one), or pass --disable-auth for local development."
                );
            }
            if let Some(ref sec) = totp_secret {
                nmem_view::auth::decode_base32_secret(sec)?;
            }

            let edge_db = EdgeDb::open(&cfg.db_path, cfg.db_readonly)?;
            let state_db = StateDb::open(&cfg.state_db)?;
            let (events_tx, _) = broadcast::channel::<ChangeEvent>(256);
            let _watcher_handle = spawn_db_watcher(edge_db.clone(), cfg.poll_ms, events_tx.clone());

            let app_state = AppState {
                edge_db,
                state_db,
                totp_secret,
                session_ttl_hours: cfg.session_ttl_hours,
                secure_cookie: cfg.secure_cookie,
                public_url: cfg.public_url,
                events_tx,
                failed_logins: Arc::new(Mutex::new(VecDeque::new())),
            };

            let app = build_router(app_state, &cfg.base_path);
            let listener = tokio::net::TcpListener::bind(&cfg.listen).await?;
            tracing::info!(
                listen = %cfg.listen,
                db = %cfg.db_path.display(),
                auth_enabled = !cfg.disable_auth,
                base_path = %nmem_view::server::normalize_base_path(&cfg.base_path),
                "nmem-view listening"
            );
            axum::serve(listener, app).await?;
            Ok(())
        }
    }
}
