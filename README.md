# nmem-view

Read-only interactive web UI for [`nmem-edge`](https://github.com/DavidMusk93/nmem-edge) immutable knowledge memories.

`nmem-view` binds directly to an `nmem-edge` SQLite database (`store.sqlite3`), installs lightweight SQLite change triggers (with automatic read-only `store_generation` fallback), and streams live updates to connected browsers via Server-Sent Events (SSE).

## Core Principles

- **Immutable Content**: Never edits or overwrites `nmem-edge` memories. Evolution is visualized through semantic relationships (`EVOLVES`, `replaces`, `supersedes`, `confirms`, `contradicts`, `supports`, `depends_on`).
- **Structure-Aware (`nmem-lint`)**: Automatically infers `nmem-lint` schema tiers (`full` / `base` / `freeform`), semantic profiles (`design`, `attribution`, `solution`, `procedure`), and section semantics (`一句话结论`, `证据`, `归因图`, `架构图`, `关键指标口径`, `关联`, `后续动作`, etc.).
- **Rich Interactive Markdown**:
  - Color-coded collapsible sections with sticky outline TOC.
  - **Interactive ASCII Graph Renderer**: Parses `nmem-lint` ASCII diagrams (`[Node] -> [Node]`, `+---+` boxes, vertical/branched flows) into interactive color-coded SVG diagrams with node click path-highlighting, zoom, fullscreen, and 1-click toggle to colorized raw ASCII.
  - LaTeX formulas (`$...$` / `$$...$$` via KaTeX), syntax-highlighted code blocks with copy & wrap controls, sortable/filterable tables with automatic status badges, and clickable memory-ID links.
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
| `NMEM_VIEW_SESSION_TTL_HOURS` | `168` | Session cookie lifetime in hours |
| `NMEM_VIEW_SECURE_COOKIE` | `false` | Set `Secure` attribute on session cookie (enable behind HTTPS) |
| `NMEM_VIEW_PUBLIC_URL` | — | Public base URL prefix for generated share links |
| `NMEM_VIEW_POLL_MS` | `1000` | Fallback change-detection poll interval in ms |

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

## Quality Gates

```bash
cd web && npm run build && cd ..
cargo fmt -- --check
cargo test
cargo clippy --all-targets -- -D warnings
```

## License

Released under the MIT License; see `LICENSE`.
