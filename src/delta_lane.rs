//! Freshness of the object-store delta lane, read from the replica itself.
//!
//! `nmem-edge` no longer refreshes this replica with a daily full dump: an
//! independent lane pulls record-level deltas published by the owner's backup
//! run and commits them with a cursor (`store_metadata.ostore_cursor`). That
//! cursor — not the owner-transport convergence counters — is what tells a
//! reader how current the graph is, so nmem-view reads it from the same
//! read-only database it already opens.
//!
//! The owner transports (`/readyz`) remain relevant only as the fallback path
//! (`edge_sync`); when the delta lane is fresh, a degraded fallback transport is
//! not a staleness warning and the UI must not show it as one.

use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

/// A cursor older than this means deltas stopped arriving.
pub const STALE_AFTER_SECONDS: i64 = 30 * 60;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DeltaLane {
    /// Last applied delta snapshot (`YYYYMMDD-HHMMSS`, UTC), when the lane ran.
    pub cursor: Option<String>,
    /// Base snapshot the replica bootstrapped from.
    pub base: Option<String>,
    pub age_seconds: Option<i64>,
    /// False when deltas have not landed within [`STALE_AFTER_SECONDS`].
    pub fresh: bool,
}

/// Parse `YYYYMMDD-HHMMSS` (UTC) into epoch seconds without pulling in a date crate.
pub fn cursor_epoch(cursor: &str) -> Option<i64> {
    let (date, time) = cursor.split_once('-')?;
    if date.len() != 8 || time.len() != 6 {
        return None;
    }
    let year: i64 = date[0..4].parse().ok()?;
    let month: i64 = date[4..6].parse().ok()?;
    let day: i64 = date[6..8].parse().ok()?;
    let hour: i64 = time[0..2].parse().ok()?;
    let minute: i64 = time[2..4].parse().ok()?;
    let second: i64 = time[4..6].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second)
}

/// Howard Hinnant's days-from-civil, valid for the whole Gregorian calendar.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// Compose the health payload; `None` when the replica has no lane metadata.
pub fn status(
    cursor: Option<String>,
    base: Option<String>,
    applied_at_unix_ms: Option<i64>,
    now_unix: i64,
) -> Option<DeltaLane> {
    if cursor.is_none() && base.is_none() {
        return None;
    }
    // The apply stamp is authoritative; directory names carry no zone, so parsing
    // them would make a stalled lane look permanently current.
    let age_seconds =
        applied_at_unix_ms.map(|at| (now_unix.saturating_mul(1000) - at).max(0) / 1000);
    let fresh = age_seconds.is_some_and(|age| age <= STALE_AFTER_SECONDS);
    Some(DeltaLane {
        cursor,
        base,
        age_seconds,
        fresh,
    })
}

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    const APPLIED: i64 = 1_796_515_297_000;

    #[test]
    fn cursor_parses_as_utc() {
        // 2026-12-06T00:01:37Z
        assert_eq!(cursor_epoch("20261206-000137"), Some(1_796_515_297));
        assert_eq!(cursor_epoch("20240101-000000"), Some(1_704_067_200));
    }

    #[test]
    fn malformed_cursors_are_ignored() {
        assert_eq!(cursor_epoch(""), None);
        assert_eq!(cursor_epoch("20261206"), None);
        assert_eq!(cursor_epoch("20261206-00013"), None);
        assert_eq!(cursor_epoch("20261306-000137"), None);
        assert_eq!(cursor_epoch("20261206-250137"), None);
    }

    #[test]
    fn fresh_within_the_window_and_stale_after() {
        let lane = status(
            Some("20261206-000137".into()),
            Some("20261205-221907".into()),
            Some(APPLIED),
            1_796_515_297 + 60,
        )
        .expect("lane present");
        assert_eq!(lane.age_seconds, Some(60));
        assert!(lane.fresh);
        assert_eq!(lane.base.as_deref(), Some("20261205-221907"));

        let lane = status(
            Some("20261206-000137".into()),
            None,
            Some(APPLIED),
            1_796_515_297 + STALE_AFTER_SECONDS + 1,
        )
        .expect("lane present");
        assert!(!lane.fresh, "a stopped lane must stop reporting fresh");
    }

    #[test]
    fn owner_local_cursor_is_never_used_as_a_clock() {
        // 20261206-001117 is 16:11Z on the owner; reading it as UTC would put it in
        // the future and a naive clamp would make a dead lane look current.
        let lane = status(Some("20261206-001117".into()), None, None, 1_796_487_000).unwrap();
        assert_eq!(lane.age_seconds, None);
        assert!(
            !lane.fresh,
            "an unknown apply time must not claim freshness"
        );
    }

    #[test]
    fn no_metadata_means_no_block() {
        assert!(status(None, None, None, 1).is_none());
        // a fresh install may know its base but not have applied a delta yet
        let lane = status(None, Some("20261205-221907".into()), None, 1).unwrap();
        assert!(!lane.fresh);
        assert_eq!(lane.age_seconds, None);
    }
}
