//! Best-effort view of the local replica's upstream sync health.
//!
//! nmem-view reads the replica directly, so it can answer instantly — but when
//! the upstream sync is degraded the relation graph silently lags behind owner.
//! This module surfaces that state instead of letting a stale graph look
//! authoritative. It is read-only, bounded, and cached; any failure is `None`.
use serde::Serialize;
use serde_json::Value;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const READYZ: &str = "http://127.0.0.1:14242/readyz";
const TTL: Duration = Duration::from_secs(60);
const LIMIT: usize = 64 * 1024;

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct EdgeSync {
    pub tailscale: String,
    pub cloudflare: String,
    pub lag_generations: Option<i64>,
    pub degraded: bool,
}

type CacheSlot = Option<(Instant, Option<EdgeSync>)>;

fn cache() -> &'static Mutex<CacheSlot> {
    static CACHE: OnceLock<Mutex<CacheSlot>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// Parse the gateway readiness payload into the fields a reader cares about.
pub fn parse_readyz(payload: &Value) -> EdgeSync {
    let transport = |name: &str| {
        payload["transports"][name]
            .as_str()
            .unwrap_or("unknown")
            .to_string()
    };
    let tailscale = transport("tailscale");
    let cloudflare = transport("cloudflare");
    EdgeSync {
        degraded: tailscale != "healthy" || cloudflare != "healthy",
        lag_generations: payload["synchronization"]["lag_generations"].as_i64(),
        tailscale,
        cloudflare,
    }
}

async fn fetch() -> Option<EdgeSync> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(1500))
        .build()
        .ok()?;
    let mut response = client.get(READYZ).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len().saturating_add(chunk.len()) > LIMIT {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let payload: Value = serde_json::from_slice(&bytes).ok()?;
    Some(parse_readyz(&payload))
}

/// Cached for a minute so a health polling client cannot add load.
pub async fn status() -> Option<EdgeSync> {
    if let Ok(guard) = cache().lock() {
        if let Some((at, value)) = guard.as_ref() {
            if at.elapsed() < TTL {
                return value.clone();
            }
        }
    }
    let value = fetch().await;
    if let Ok(mut guard) = cache().lock() {
        *guard = Some((Instant::now(), value.clone()));
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn degraded_transport_is_flagged() {
        let payload = json!({
            "transports": {"tailscale": "down", "cloudflare": "down"},
            "synchronization": {"lag_generations": 4087}
        });
        let status = parse_readyz(&payload);
        assert!(status.degraded);
        assert_eq!(status.tailscale, "down");
        assert_eq!(status.lag_generations, Some(4087));
    }

    #[test]
    fn healthy_transports_are_not_flagged() {
        let payload = json!({
            "transports": {"tailscale": "healthy", "cloudflare": "healthy"},
            "synchronization": {"lag_generations": 0}
        });
        assert!(!parse_readyz(&payload).degraded);
    }
}
