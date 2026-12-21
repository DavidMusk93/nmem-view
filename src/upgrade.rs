//! Self-upgrade from a staged artifact dropped by an external agent.
//!
//! The service never downloads code itself: an operator or agent stages a
//! manifest plus a binary in `NMEM_VIEW_UPGRADE_DIR`, and nmem-view verifies the
//! artifact, atomically replaces its own executable, and lets systemd restart it
//! (`Restart=always`). Verification happens before anything is swapped, and the
//! swap is a `rename` inside the target directory so a crash can never leave a
//! half-written executable behind.
//!
//! MANIFEST (key=value, one per line):
//!
//! ```text
//! version=5b04e69
//! sha256=1f0c...            # sha256 of the staged binary
//! binary=nmem-view-5b04e69  # plain file name inside the upgrade dir
//! ```

use anyhow::{Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// Where upgrades come from at runtime.
#[derive(Clone, Debug)]
pub struct UpgradeRuntime {
    pub dir: Option<PathBuf>,
    pub token: Option<String>,
    pub poll_seconds: u64,
    /// Executable to replace; defaults to the running binary.
    pub target: PathBuf,
}

impl Default for UpgradeRuntime {
    fn default() -> Self {
        Self {
            dir: None,
            token: None,
            poll_seconds: 60,
            target: running_exe().unwrap_or_else(|_| PathBuf::from("nmem-view")),
        }
    }
}

/// Version of the running service.
pub fn installed_version() -> &'static str {
    option_env!("NMEM_VIEW_BUILD_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

#[derive(Clone, Debug, Serialize)]
pub struct PendingUpgrade {
    pub version: String,
    pub sha256: String,
    pub binary: PathBuf,
}

#[derive(Clone, Debug, Serialize)]
pub struct UpgradeStatus {
    pub installed_version: &'static str,
    pub upgrade_dir: Option<String>,
    pub watching: bool,
    pub poll_seconds: u64,
    pub pending: Option<PendingUpgrade>,
}

/// Read `MANIFEST` from the upgrade directory. Returns `Ok(None)` when nothing
/// is staged, so callers can poll cheaply.
pub fn read_pending(dir: &Path) -> Result<Option<PendingUpgrade>> {
    let manifest = dir.join("MANIFEST");
    if !manifest.is_file() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&manifest)
        .with_context(|| format!("reading {}", manifest.display()))?;

    let (mut version, mut sha256, mut binary) = (None, None, None);
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key.trim() {
            "version" => version = Some(value.trim().to_string()),
            "sha256" => sha256 = Some(value.trim().to_ascii_lowercase()),
            "binary" => binary = Some(value.trim().to_string()),
            _ => {}
        }
    }

    let version = version.context("MANIFEST is missing `version`")?;
    let sha256 = sha256.context("MANIFEST is missing `sha256`")?;
    anyhow::ensure!(
        sha256.len() == 64 && sha256.chars().all(|c| c.is_ascii_hexdigit()),
        "MANIFEST sha256 must be 64 hex characters"
    );
    let name = binary.unwrap_or_else(|| "nmem-view".to_string());
    anyhow::ensure!(
        !name.contains('/') && !name.contains("..") && !name.is_empty(),
        "MANIFEST `binary` must be a plain file name inside the upgrade dir"
    );
    let staged = dir.join(&name);
    anyhow::ensure!(
        staged.is_file(),
        "staged binary {} is missing",
        staged.display()
    );

    Ok(Some(PendingUpgrade {
        version,
        sha256,
        binary: staged,
    }))
}

/// Verify the staged binary and atomically install it over `target`.
pub fn apply(pending: &PendingUpgrade, target: &Path) -> Result<String> {
    // The 60s poller and the admin API can both apply the same staged artifact;
    // serialise them so the loser reports "already applied" instead of a bogus
    // chmod/rename failure for a file the winner renamed away (2026-12-21).
    static APPLY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = APPLY_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !pending.binary.exists() {
        // Another caller consumed the staging area while we waited on the lock.
        return Ok(pending.version.clone());
    }
    let bytes = std::fs::read(&pending.binary)
        .with_context(|| format!("reading staged binary {}", pending.binary.display()))?;
    let digest = hex_digest(&bytes);
    anyhow::ensure!(
        digest == pending.sha256,
        "staged binary sha256 {} does not match MANIFEST {}",
        digest,
        pending.sha256
    );
    anyhow::ensure!(!bytes.is_empty(), "staged binary is empty");

    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .context("target executable path has no file name")?;
    let staged_target = target.with_file_name(format!(".{file_name}.upgrade"));

    {
        use std::io::Write;
        let mut file = std::fs::File::create(&staged_target)
            .with_context(|| format!("creating {}", staged_target.display()))?;
        file.write_all(&bytes)?;
        file.sync_all()?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged_target, std::fs::Permissions::from_mode(0o755))
            .with_context(|| format!("chmod {}", staged_target.display()))?;
    }

    let written = hex_digest(&std::fs::read(&staged_target)?);
    anyhow::ensure!(
        written == pending.sha256,
        "written copy sha256 {written} differs from MANIFEST {}",
        pending.sha256
    );

    std::fs::rename(&staged_target, target)
        .with_context(|| format!("replacing {}", target.display()))?;
    if let Some(parent) = target.parent() {
        if let Ok(dir) = std::fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }

    // Consume the staging area: leaving MANIFEST behind would make the poller
    // re-apply the same artifact on every restart.
    if let Some(dir) = pending.binary.parent() {
        let _ = std::fs::remove_file(dir.join("MANIFEST"));
        let _ = std::fs::remove_file(&pending.binary);
    }

    Ok(pending.version.clone())
}

/// Default executable to replace: the running binary.
pub fn running_exe() -> Result<PathBuf> {
    std::env::current_exe().context("resolving the running executable path")
}

pub fn status_blocking(dir: Option<&Path>, poll_seconds: u64) -> UpgradeStatus {
    let pending = dir.and_then(|d| read_pending(d).ok().flatten());
    UpgradeStatus {
        installed_version: installed_version(),
        upgrade_dir: dir.map(|d| d.display().to_string()),
        watching: dir.is_some(),
        poll_seconds,
        pending,
    }
}

fn hex_digest(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}
