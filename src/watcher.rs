use crate::edge_db::{ChangeEvent, EdgeDb};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};

/// Spawns a background task that watches the nmem-edge SQLite database (and its WAL file)
/// via OS filesystem notifications plus a bounded fallback poll, and pushes ChangeEvents
/// into the broadcast channel for SSE clients.
pub fn spawn_db_watcher(
    db: EdgeDb,
    poll_ms: u64,
    tx: broadcast::Sender<ChangeEvent>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let (mut last_seq, mut last_gen) = db.current_watermark().unwrap_or((0, 0));
        let (fs_tx, mut fs_rx) = mpsc::channel::<()>(16);

        let db_path = db.path().to_path_buf();
        let watch_dir = db_path
            .parent()
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        let target_prefix = db_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("store.sqlite3")
            .to_string();

        let _watcher = start_fs_watcher(watch_dir, target_prefix, fs_tx);
        let mut interval = tokio::time::interval(Duration::from_millis(poll_ms.clamp(250, 10_000)));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                _ = interval.tick() => {}
                Some(()) = fs_rx.recv() => {
                    // Coalesce bursty WAL writes slightly
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    while fs_rx.try_recv().is_ok() {}
                }
            }

            // Keep the health probe's newest-write value warm without ever
            // running that aggregate on the request path (see `health_snapshot`).
            db.refresh_newest_write_if_due();

            let db_clone = db.clone();
            let seq = last_seq;
            let gen_val = last_gen;
            let res =
                tokio::task::spawn_blocking(move || db_clone.poll_changes(seq, gen_val)).await;
            match res {
                Ok(Ok((events, new_seq, new_gen))) => {
                    last_seq = new_seq;
                    last_gen = new_gen;
                    for ev in events {
                        let _ = tx.send(ev);
                    }
                }
                Ok(Err(err)) => {
                    tracing::debug!(error = %err, "db watcher poll error");
                }
                Err(err) => {
                    tracing::warn!(error = %err, "db watcher task join error");
                }
            }
        }
    })
}

fn start_fs_watcher(
    watch_dir: std::path::PathBuf,
    target_prefix: String,
    fs_tx: mpsc::Sender<()>,
) -> Option<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if let Ok(event) = res {
            let relevant = event.paths.iter().any(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|name| name.starts_with(&target_prefix))
            });
            if relevant {
                let _ = fs_tx.try_send(());
            }
        }
    })
    .ok()?;
    if watcher
        .watch(&watch_dir, RecursiveMode::NonRecursive)
        .is_ok()
    {
        tracing::info!(dir = %watch_dir.display(), "watching nmem-edge database directory for WAL changes");
        Some(watcher)
    } else {
        None
    }
}
