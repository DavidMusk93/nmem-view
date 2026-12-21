use anyhow::Result;
use clap::Parser;
use nmem_view::auth::{build_otpauth_uri, generate_totp_secret, render_terminal_qr};
use nmem_view::config::{Cli, Command};
use nmem_view::demo::seed_demo_db;
use nmem_view::edge_db::{ChangeEvent, EdgeDb};
use nmem_view::server::{build_router, AppState};
use nmem_view::state_db::StateDb;
use nmem_view::upgrade::{self, UpgradeRuntime};
use nmem_view::watcher::spawn_db_watcher;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;
use tracing_subscriber::EnvFilter;

/// Poll the upgrade directory and install a staged artifact without any HTTP
/// call, then exit so the service manager restarts the new binary.
fn spawn_upgrade_watcher(dir: std::path::PathBuf, target: std::path::PathBuf, poll_secs: u64) {
    if poll_secs == 0 {
        tracing::info!("upgrade watcher disabled (NMEM_VIEW_UPGRADE_POLL_SECS=0)");
        return;
    }
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(poll_secs));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let dir = dir.clone();
            let target = target.clone();
            let applied = tokio::task::spawn_blocking(move || -> Result<Option<String>> {
                let Some(pending) = upgrade::read_pending(&dir)? else {
                    return Ok(None);
                };
                Ok(Some(upgrade::apply(&pending, &target)?))
            })
            .await;
            match applied {
                Ok(Ok(Some(version))) => {
                    tracing::warn!(
                        from = upgrade::installed_version(),
                        to = %version,
                        "staged upgrade installed; exiting so the service manager restarts it"
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                    std::process::exit(0);
                }
                Ok(Ok(None)) => {}
                Ok(Err(err)) => tracing::warn!(error = %err, "staged upgrade rejected"),
                Err(err) => tracing::warn!(error = %err, "upgrade watcher task failed"),
            }
        }
    });
}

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
        Command::Upgrade { dir, binary, check } => {
            let Some(pending) = upgrade::read_pending(&dir)? else {
                println!("no upgrade staged in {}", dir.display());
                return Ok(());
            };
            if check {
                println!(
                    "staged version {} (sha256 {}) at {}",
                    pending.version,
                    pending.sha256,
                    pending.binary.display()
                );
                return Ok(());
            }
            let target = binary.unwrap_or(upgrade::running_exe()?);
            let version = upgrade::apply(&pending, &target)?;
            println!(
                "installed version {version} over {} (was {}); restart the service to activate",
                target.display(),
                upgrade::installed_version()
            );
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

            let edge_db = EdgeDb::open(&cfg.db_path, cfg.db_readonly)?.with_full_scan_deadline(
                (cfg.full_scan_deadline_secs > 0)
                    .then(|| Duration::from_secs(cfg.full_scan_deadline_secs)),
            );
            let state_db = StateDb::open(&cfg.state_db)?;
            let (events_tx, _) = broadcast::channel::<ChangeEvent>(256);
            // Warm the newest-write cache the health probe reads.
            edge_db.refresh_newest_write_if_due();
            let _watcher_handle = spawn_db_watcher(edge_db.clone(), cfg.poll_ms, events_tx.clone());

            let upgrade_runtime = UpgradeRuntime {
                dir: cfg.upgrade_dir.clone(),
                token: cfg.upgrade_token.clone(),
                poll_seconds: cfg.upgrade_poll_secs,
                target: upgrade::running_exe()?,
            };
            if let Some(dir) = cfg.upgrade_dir.as_ref() {
                spawn_upgrade_watcher(
                    dir.clone(),
                    upgrade_runtime.target.clone(),
                    cfg.upgrade_poll_secs,
                );
            }

            let app_state = AppState {
                edge_db,
                state_db,
                totp_secret,
                session_ttl_hours: cfg.session_ttl_hours,
                session_idle_minutes: cfg.session_idle_minutes,
                session_renew_secs: cfg.session_renew_secs,
                secure_cookie: cfg.secure_cookie,
                public_url: cfg.public_url,
                events_tx,
                failed_logins: Arc::new(Mutex::new(VecDeque::new())),
                upgrade: upgrade_runtime,
                sse_enabled: !cfg.disable_sse,
            };

            if let Some(warning) = nmem_view::server::bundle_prefix_warning(&cfg.base_path) {
                tracing::warn!("{warning}");
                eprintln!("nmem-view: WARNING: {warning}");
            }
            let app = build_router(app_state, &cfg.base_path);
            let listener = tokio::net::TcpListener::bind(&cfg.listen).await?;
            tracing::info!(
                listen = %cfg.listen,
                db = %cfg.db_path.display(),
                auth_enabled = !cfg.disable_auth,
                base_path = %nmem_view::server::normalize_base_path(&cfg.base_path),
                version = upgrade::installed_version(),
                session_idle_minutes = cfg.session_idle_minutes,
                session_absolute_hours = cfg.session_ttl_hours,
                upgrade_dir = ?cfg.upgrade_dir,
                "nmem-view listening"
            );
            axum::serve(listener, app).await?;
            Ok(())
        }
    }
}
