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
//!
//! "Fresh" therefore means *the poller is alive and its last attempt succeeded*,
//! not "a pack arrived recently": the owner publishes every three hours, so an
//! idle replica legitimately has an old applied timestamp.

use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

/// A lane that has not *attempted* a pull within this window is not running.
/// The owner publishes every three hours, so this is about the poller's own
/// liveness, not about whether new data happened to arrive.
pub const STALE_AFTER_SECONDS: i64 = 15 * 60;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DeltaLane {
    /// Last applied delta snapshot (`YYYYMMDD-HHMMSS`, UTC), when the lane ran.
    pub cursor: Option<String>,
    /// Base snapshot the replica bootstrapped from.
    pub base: Option<String>,
    /// Seconds since the last applied pack (informational: an idle but healthy
    /// lane simply has nothing to apply).
    pub age_seconds: Option<i64>,
    /// Seconds since the lane last attempted a pull.
    pub attempt_age_seconds: Option<i64>,
    /// Last attempt's error, when it failed.
    pub last_error: Option<String>,
    /// True when the lane is running and its last attempt succeeded — regardless
    /// of how old the newest applied pack is.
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
    last_attempt_unix_ms: Option<i64>,
    last_error: Option<String>,
    now_unix: i64,
) -> Option<DeltaLane> {
    if cursor.is_none() && base.is_none() {
        return None;
    }
    let age_of =
        |stamp: Option<i64>| stamp.map(|at| (now_unix.saturating_mul(1000) - at).max(0) / 1000);
    let age_seconds = age_of(applied_at_unix_ms);
    let attempt_age_seconds = age_of(last_attempt_unix_ms);
    let last_error = last_error.filter(|value| !value.trim().is_empty());
    // Liveness, not arrival: an idle replica whose poller keeps succeeding is
    // healthy even if the newest pack is hours old.
    let fresh =
        last_error.is_none() && attempt_age_seconds.is_some_and(|age| age <= STALE_AFTER_SECONDS);
    Some(DeltaLane {
        cursor,
        base,
        age_seconds,
        attempt_age_seconds,
        last_error,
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
    const NOW: i64 = 1_796_515_297;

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
    fn a_recent_successful_attempt_is_healthy_even_when_idle() {
        let lane = status(
            Some("20261206-000137".into()),
            Some("20261205-221907".into()),
            Some(APPLIED - 3 * 3600 * 1000), // nothing published for three hours
            Some(APPLIED),
            None,
            NOW + 60,
        )
        .expect("lane present");
        assert!(lane.fresh, "idle is not broken");
        assert_eq!(lane.attempt_age_seconds, Some(60));
        assert_eq!(lane.age_seconds, Some(3 * 3600 + 60));
    }

    #[test]
    fn a_failed_attempt_is_not_fresh() {
        let lane = status(
            Some("20261206-000137".into()),
            None,
            Some(APPLIED),
            Some(APPLIED),
            Some("ostore returned 401".into()),
            NOW + 5,
        )
        .unwrap();
        assert!(!lane.fresh);
        assert_eq!(lane.last_error.as_deref(), Some("ostore returned 401"));
    }

    #[test]
    fn a_lane_that_stopped_polling_is_not_fresh() {
        let lane = status(
            Some("20261206-000137".into()),
            None,
            Some(APPLIED),
            Some(APPLIED),
            None,
            NOW + STALE_AFTER_SECONDS + 1,
        )
        .unwrap();
        assert!(!lane.fresh, "no attempt for longer than the window");
    }

    #[test]
    fn owner_local_cursor_is_never_used_as_a_clock() {
        // 20261206-001117 is 16:11Z on the owner; reading it as UTC would put it in
        // the future and a naive clamp would make a dead lane look current.
        let lane = status(
            Some("20261206-001117".into()),
            None,
            None,
            None,
            None,
            1_796_487_000,
        )
        .unwrap();
        assert_eq!(lane.age_seconds, None);
        assert!(
            !lane.fresh,
            "an unknown apply time must not claim freshness"
        );
    }

    #[test]
    fn no_metadata_means_no_block() {
        assert!(status(None, None, None, None, None, 1).is_none());
        // a fresh install may know its base but not have applied a delta yet
        let lane = status(None, Some("20261205-221907".into()), None, None, None, 1).unwrap();
        assert!(!lane.fresh);
        assert_eq!(lane.age_seconds, None);
    }
}
