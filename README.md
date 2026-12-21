# nmem-view

[![ci](https://github.com/DavidMusk93/nmem-view/actions/workflows/ci.yml/badge.svg)](https://github.com/DavidMusk93/nmem-view/actions/workflows/ci.yml)

Read-only interactive web UI for [`nmem-edge`](https://github.com/DavidMusk93/nmem-edge) immutable knowledge memories.

`nmem-view` binds directly to an `nmem-edge` SQLite database (`store.sqlite3`), installs lightweight SQLite change triggers (with automatic read-only `store_generation` fallback), and streams live updates to connected browsers via Server-Sent Events (SSE).

## Core Principles

- **Immutable Content**: Never edits or overwrites `nmem-edge` memories. Evolution is visualized through semantic relationships (`EVOLVES`, `replaces`, `supersedes`, `confirms`, `contradicts`, `supports`, `depends_on`).
- **Structure-Aware (`nmem-lint`)**: Automatically infers `nmem-lint` schema tiers (`full` / `base` / `freeform`), semantic profiles (`design`, `attribution`, `solution`, `procedure`), and section semantics (`一句话结论`, `证据`, `归因图`, `架构图`, `关键指标口径`, `关联`, `后续动作`, etc.).
- **Rich Interactive Markdown**:
  - Color-coded collapsible sections with sticky outline TOC.
  - **Interactive ASCII Graph Renderer**: Parses `nmem-lint` ASCII diagrams (`[Node] -> [Node]`, `+---+` boxes, vertical/branched flows) into interactive color-coded SVG diagrams with node click path-highlighting, zoom, fullscreen, and 1-click toggle to colorized raw ASCII.
  - LaTeX formulas (`$...$` / `$$...$$` via KaTeX), syntax-highlighted code blocks with copy & wrap controls, sortable/filterable tables with automatic status badges, and clickable memory-ID links.
- **Lazy Loading & Client Cache**: the memory list pages in 30-row slices with SQL-side `LIMIT/OFFSET` and infinite scroll; memory bodies are immutable, so the SPA keeps them in an LRU cache (30 min), list pages for 60 s, and relation subgraphs for 10 min, dropping the volatile caches on every SSE change event.
- **BM25 Full-Text Search** (`NMEM_VIEW_SEARCH`): a side-car `fts5` index (trigram tokenizer, additive tables and triggers, never rewriting nmem-edge rows) ranks `q=` results by `bm25()`; queries shorter than three characters fall back to `LIKE`. The index is built once on first start and kept current by triggers.
- **Single-Memory Relation Graph**: Multi-hop (1–3 hops) interactive SVG graph showing ancestors, successors, confirmations, disputes, and semantic neighbors.
- **TOTP Authentication & TTL Share Links**: RFC 6238 6-digit TOTP login with replay protection and rate limiting; create revocable, time-bounded (TTL) read-only share links (`/s/:token`) with optional max-view limits and relation graph preview.

## Architecture

```text
[nmem-edge Writer] -> [store.sqlite3 + Triggers] -> [nmem_view_events]
                                                            |
                                                            v
[Browser SPA] <-- SSE /api/events <-- [Axum Server] <-- [WAL Watcher]
     |                                      |
     +--> [TOTP Auth Gate]                  +--> [nmem-view-state.sqlite3]
     |                                           (sessions & TTL shares)
     +--> [TTL Share /s/:token]
```

## Quick Start

### 1. Build frontend + single Rust binary

```bash
cd web && npm ci && npm run build && cd ..
cargo build --release
```

### 2. Initialize TOTP (Authenticator App)

```bash
./target/release/nmem-view init-otp \
  --issuer nmem-view \
  --account owner \
  --write-secret-file ./totp.secret
```

Scan the terminal QR code with Google Authenticator, 1Password, or Bitwarden.

### 3. Run against an `nmem-edge` database

```bash
NMEM_VIEW_DB_PATH=/path/to/nmem-edge/store.sqlite3 \
NMEM_VIEW_STATE_DB=/path/to/nmem-view-state.sqlite3 \
NMEM_VIEW_TOTP_SECRET_FILE=./totp.secret \
NMEM_VIEW_LISTEN=127.0.0.1:8787 \
  ./target/release/nmem-view serve
```

### Local Demo Mode (No existing DB required)

```bash
./target/release/nmem-view seed-demo --db ./demo-edge.sqlite3 --force
./target/release/nmem-view serve --db-path ./demo-edge.sqlite3 --disable-auth
```

## Configuration (Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `NMEM_VIEW_DB_PATH` | *(required)* | Path to `nmem-edge` `store.sqlite3` |
| `NMEM_VIEW_STATE_DB` | `./nmem-view-state.sqlite3` | Separate SQLite DB for sessions & TTL shares |
| `NMEM_VIEW_LISTEN` | `127.0.0.1:8787` | HTTP bind address |
| `NMEM_VIEW_BASE_PATH` | — | URL prefix for sub-path deployments (e.g. `/nmem-view`); every route is mounted under it and the SPA must be built with the same value |
| `NMEM_VIEW_DB_READONLY` | `false` | Open edge DB strictly read-only (skip trigger install; use generation polling) |
| `NMEM_VIEW_TOTP_SECRET` | — | Base32 TOTP secret |
| `NMEM_VIEW_TOTP_SECRET_FILE` | — | File containing Base32 TOTP secret |
| `NMEM_VIEW_DISABLE_AUTH` | `false` | Disable TOTP login (local development only) |
| `NMEM_VIEW_SESSION_TTL_HOURS` | `168` | Absolute session cap in hours (a sliding session still dies eventually) |
| `NMEM_VIEW_SESSION_IDLE_MINUTES` | `60` | Idle timeout: activity renews the session, inactivity expires it |
| `NMEM_VIEW_SESSION_RENEW_SECS` | `300` | Minimum gap between sliding cookie refreshes |
| `NMEM_VIEW_UPGRADE_DIR` | — | Directory an external agent stages `MANIFEST` + binary in |
| `NMEM_VIEW_UPGRADE_TOKEN` | — | Bearer token for `POST /api/admin/upgrade` |
| `NMEM_VIEW_UPGRADE_POLL_SECS` | `60` | How often the service looks for a staged upgrade (`0` disables) |
| `NMEM_VIEW_SECURE_COOKIE` | `false` | Set `Secure` attribute on session cookie (enable behind HTTPS) |
| `NMEM_VIEW_PUBLIC_URL` | — | Public base URL prefix for generated share links |
| `NMEM_VIEW_POLL_MS` | `1000` | Fallback change-detection poll interval in ms |
| `NMEM_VIEW_FULL_SCAN_DEADLINE_SECS` | `20` | Wall-clock ceiling for one filtered (full-scan) list request; SQLite interrupts it and the API answers a retryable `503` with `Retry-After`. `0` disables. Only one scan runs at a time — a second concurrent one is rejected the same way. |

### Degraded behaviour

`GET /api/health` answers within ~2s or not at all: the replica snapshot runs on a
blocking thread under a hard budget. When it overruns, the endpoint returns `503`
with `{"status":"degraded","db":"unavailable"}` and `Retry-After: 5` instead of
hanging — a probe must be able to distinguish "slow disk" from "process dead".
Filtered list requests (`unit_type` / `evolution_status`) take the full-scan path,
are serialised, and are interrupted at the deadline with `503` + `Retry-After: 3`.

## Liveness watchdog

`systemd` says `active` as soon as the process exists, so a replica stuck in a
blocking read looked healthy for 41h (2026-12-21) while every API call hung. The
watchdog exists for exactly that gap:

```text
 every 60s (systemd timer)
   probe GET <listen><base>/api/health   (5s timeout)
     ├─ 200          → healthy               (strikes = 0)
     ├─ 503, fast    → degraded, slow disk   (strikes = 0: a restart cannot fix the disk)
     ├─ timeout/refused/empty reply, or accept backlog > 5
     │                → strikes += 1; at 3 → restart the unit, then prove http=200
     └─ unit not active → leave it to systemd (Restart=always), just log
```

Install on the host that runs the service:

```bash
install -m 0755 scripts/nmem-view-watchdog /usr/local/bin/nmem-view-watchdog
install -m 0644 scripts/nmem-view-watchdog.service /etc/systemd/system/
install -m 0644 scripts/nmem-view-watchdog.timer   /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nmem-view-watchdog.timer
/usr/local/bin/nmem-view-watchdog --dry-run   # decision without side effects
/usr/local/bin/nmem-view-watchdog --status    # strikes / last action
```

State and logs live in `/var/lib/nmem-view/watchdog.{state,log}`. Undo:
`systemctl disable --now nmem-view-watchdog.timer && rm /etc/systemd/system/nmem-view-watchdog.*`.

## Sessions

Login is TOTP, but the cookie follows an idle-session model rather than a fixed
lifetime:

| Rule | Behaviour |
| --- | --- |
| Idle timeout | 60 minutes (`NMEM_VIEW_SESSION_IDLE_MINUTES`); an idle tab is expired server-side and the browser drops the cookie (`Max-Age` = the idle window) |
| Sliding renewal | any authenticated request records activity and, at most once per `NMEM_VIEW_SESSION_RENEW_SECS`, re-issues the cookie so an active operator is never forced to re-enter TOTP |
| Absolute cap | `NMEM_VIEW_SESSION_TTL_HOURS` (default 168h) bounds a session that never goes idle |
| Logout | clears the cookie and deletes the session row; the renewal middleware never fires on the logout path |

## Self-upgrade

The service can be updated without shell access: an agent stages an artifact and
the service verifies and installs it, then exits so the service manager restarts
the new binary.

```bash
# 1. stage (on the host): MANIFEST + binary in the upgrade dir
cat > /var/lib/nmem-view/upgrade/MANIFEST <<EOF
version=$(git rev-parse --short HEAD)
sha256=$(sha256sum nmem-view-new | cut -d' ' -f1)
binary=nmem-view-new
EOF

# 2a. pull the trigger over HTTP (agent-facing)
curl -X POST -H "Authorization: Bearer $NMEM_VIEW_UPGRADE_TOKEN" \
     https://memory.example.com/nmem-view/api/admin/upgrade

# 2b. or let the service notice it by itself (poller, every NMEM_VIEW_UPGRADE_POLL_SECS)
#     or apply from a shell:
nmem-view upgrade --dir /var/lib/nmem-view/upgrade --check
nmem-view upgrade --dir /var/lib/nmem-view/upgrade
```

Safety properties: the staged binary must match the manifest `sha256` (a mismatch
aborts before anything is touched), the manifest `binary` must be a plain file
name (no traversal), the new file is written next to the target, `fsync`ed,
re-verified and swapped with a single `rename`, and the staging area is consumed
so a restart loop cannot re-apply the same artifact. `GET /api/admin/upgrade`
reports the running version and any pending artifact; `/api/health` carries
`version`.

The unit must be able to write the binary it runs: this deployment keeps it in
`/var/lib/nmem-view/bin/nmem-view` (owned by the service user) with
`/usr/local/bin/nmem-view` as a symlink, and uses `Restart=always` so the
post-upgrade `exit(0)` restarts the new build.

## Performance

Measured on a 4.7k-memory / 300 MB `nmem-edge` store (d2, 2026-12-01):

| Request | Before | After |
| --- | --- | --- |
| `GET /api/memories?limit=30` | 13.0 s | 0.048 s |
| `GET /api/memories?q=<3+ chars>` (BM25) | 19 s (LIKE) | 0.03 s |
| `GET /api/memories?q=<2 chars>` (LIKE fallback) | 17 s | 0.23 s |
| `GET /api/memories/:id` | 6.2 s | 0.02 s |
| `GET /api/memories/:id/graph?depth=3` | 6.2 s | 0.02 s |

Static assets are served with `Cache-Control: public, max-age=31536000, immutable`
(content-hashed file names), so the ~830 KB SPA bundle is fetched once instead of
on every visit; `index.html` stays `no-cache`. API responses are gzipped (a
30-memory page is 38.7 KB → 10.9 KB) and memory bodies get an `ETag`, so a repeat
read costs one 304.

The wins come from four changes: paging and counting in SQL instead of materialising
every memory per request, loading labels/relations/public ids only for the rows on the
requested page (walking the relationship graph breadth-first instead of building a global
index), and resolving `remote_aliases` in bulk instead of with a correlated subquery per
row; and an expression index (`nmem_view_order_idx`) removes the temp B-tree sort
that the list ordering used to build on every request (23 ms → under 1 ms on a
4.7k store). `cargo run --release --example sqlprobe -- <store.sqlite3> "<sql>"` runs SQL or
`EXPLAIN QUERY PLAN` against an edge store with the bundled modern SQLite (the distro
`sqlite3` cannot parse STRICT schemas).

## Sub-path Deployment

When a reverse proxy, tunnel, or CDN exposes nmem-view under a path prefix (for
example `https://example.com/nmem-view`), build the SPA and run the server with
the same prefix so that asset, API, SSE and share URLs all resolve inside it:

```bash
cd web && NMEM_VIEW_BASE_PATH=/nmem-view npm run build && cd ..
cargo build --release
NMEM_VIEW_BASE_PATH=/nmem-view \
NMEM_VIEW_PUBLIC_URL=https://example.com/nmem-view \
NMEM_VIEW_DB_PATH=/path/to/nmem-edge/store.sqlite3 \
NMEM_VIEW_TOTP_SECRET_FILE=./totp.secret \
  ./target/release/nmem-view serve
```

The prefix is normalized (`nmem-view`, `/nmem-view` and `/nmem-view/` are
equivalent). Requests outside the prefix return `404`, so a prefix deployment
owns exactly one mount point. Build without `NMEM_VIEW_BASE_PATH` for
root-mounted serving.

## Everything CI runs, in one command

```bash
scripts/ci-local.sh            # web build, then cargo fmt --check, clippy -D warnings, tests
scripts/ci-local.sh --with-ui  # ... plus the browser guards (layout + session expiry) against a seeded demo db
```

`--with-ui` installs `puppeteer-core` into the gitignored `.tmp/ui` the first time
the machine has no copy, and finds Chrome on macOS or on `PATH`; set
`PUPPETEER_MODULE=/path/to/node_modules/puppeteer-core` / `CHROME_PATH` to point
it at an existing driver instead.

`docs/ci.yml.example` calls the same script, so a green local run is the same
evidence CI would produce.

## UI Regression Guard (optional)

Layout invariants that have broken before (a stretched hero that left a blank
band, a selected list card that shrank to its meta row, a phone viewport with
horizontal overflow) are covered by a headless-browser check:

```bash
npm i --prefix .tmp/ui puppeteer-core    # or set PUPPETEER_MODULE=/path/to/node_modules/puppeteer-core
node scripts/ui-guard.mjs http://127.0.0.1:8787/nmem-view [m/<memory>]
```

It uses the app's `prefers-reduced-motion` path, so headless animation freezing
does not produce false failures. Exit code 1 means a real regression.

Session expiry has its own guard, because that failure mode is interaction and
only visible in a browser — a dead session used to leave a live-looking shell, a
list that would not reload, and a "reconnecting" pill that never recovered:

```bash
node scripts/auth-expiry-guard.mjs http://127.0.0.1:8787/nmem-view [base32-secret]
```

It signs in through the real OTP UI, swaps the browser's session cookie for an
unknown token (what the idle window leaves behind — no server state is touched),
and asserts both detection paths (the tab wakes up / a read answers `401`): the
login screen appears with the "session expired" note, the authenticated shell is
torn down, and signing back in returns to the same memory. Because it only
touches its own browser profile it also runs against a deployed instance;
`scripts/ci-local.sh --with-ui` runs it against a second, auth-enabled throwaway
instance.

## Quality Gates

```bash
cd web && npm run build && cd ..
cargo fmt -- --check
cargo test
cargo clippy --all-targets -- -D warnings
```

## License

Released under the MIT License; see `LICENSE`.
