#!/usr/bin/env bash
# One command that runs everything CI (and a reviewer) should run:
#
#   scripts/ci-local.sh              # rust gates + web build
#   scripts/ci-local.sh --with-ui    # ... plus the browser UI guard
#
# The UI part needs Chrome plus puppeteer-core:
#   PUPPETEER_MODULE=/path/to/node_modules CHROME_PATH=/path/to/chrome \
#     scripts/ci-local.sh --with-ui
#
# It builds against a throwaway demo database in a temp dir, so nothing touches
# a production store.
set -euo pipefail

with_ui=0
[[ ${1:-} == '--with-ui' ]] && with_ui=1

repo=$(cd -- "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
cd "$repo"
base_path=${BASE_PATH:-/nmem-view}
tmp=$(mktemp -d)
server_pid=''

cleanup() {
  [[ -n ${server_pid} ]] && kill "${server_pid}" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

say() { printf '\n== %s\n' "$*"; }

say "web: build (base path ${base_path})"
if [[ ! -d web/node_modules ]]; then
  (cd web && npm ci --no-audit --no-fund)
fi
(cd web && NMEM_VIEW_BASE_PATH="$base_path" NMEM_VIEW_BUILD_VERSION="${NMEM_VIEW_BUILD_VERSION:-ci}" npm run build)

# The crate embeds the SPA with rust-embed, so `web/dist` has to exist before any
# cargo step compiles it: on a fresh checkout the gates below used to fail with
# "no method named `get` found for struct `WebAssets`" instead of running.
say "rust: fmt / clippy / tests"
cargo fmt -- --check
cargo clippy --all-targets -- -D warnings
cargo test

if [[ ${with_ui} == 1 ]]; then
  # The guards drive Chrome through puppeteer-core, which the crate must not
  # depend on. Resolve it here, and install it into the gitignored .tmp/ui the
  # first time this machine has no copy: a fresh checkout used to die with
  # "Cannot find module 'puppeteer-core'" before a single check ran.
  driver=${PUPPETEER_MODULE:-}
  if [[ -z ${driver} && -d .tmp/ui/node_modules/puppeteer-core ]]; then
    driver=$PWD/.tmp/ui/node_modules/puppeteer-core
  fi
  if [[ -z ${driver} && -d "$(npm root -g)/puppeteer-core" ]]; then
    driver=$(npm root -g)/puppeteer-core
  fi
  if [[ -z ${driver} ]]; then
    say "browser driver: installing puppeteer-core into .tmp/ui (gitignored, once)"
    npm i --prefix .tmp/ui --no-save --no-audit --no-fund puppeteer-core@23
    driver=$PWD/.tmp/ui/node_modules/puppeteer-core
  fi
  export PUPPETEER_MODULE=$driver

  say "ui guard against a seeded demo instance"
  cargo run --quiet --release -- seed-demo --db "$tmp/demo.sqlite3" --force
  port=$(for candidate in $(seq 18080 18160); do
    if ! lsof -nP -iTCP:"${candidate}" -sTCP:LISTEN >/dev/null 2>&1; then echo "${candidate}"; break; fi
  done)
  [[ -n ${port} ]] || { echo "no free port" >&2; exit 1; }
  NMEM_VIEW_DB_PATH="$tmp/demo.sqlite3" \
  NMEM_VIEW_STATE_DB="$tmp/state.sqlite3" \
  NMEM_VIEW_DISABLE_AUTH=true \
  NMEM_VIEW_DISABLE_SSE=true \
  NMEM_VIEW_LISTEN="127.0.0.1:${port}" \
  NMEM_VIEW_BASE_PATH="$base_path" \
    ./target/release/nmem-view serve >"$tmp/server.log" 2>&1 &
  server_pid=$!
  for _ in $(seq 1 30); do
    curl -s -o /dev/null --max-time 2 "http://127.0.0.1:${port}${base_path}/api/health" && break
    sleep 0.5
  done
  timeout 240 node scripts/ui-guard.mjs "http://127.0.0.1:${port}${base_path}" ""
  kill "${server_pid}" 2>/dev/null || true
  server_pid=''

  # A second, auth-enabled instance: an expired cookie must return the reader to
  # the login screen instead of leaving a shell whose every read answers 401.
  say "auth-expiry guard against a seeded demo instance (TOTP enabled)"
  auth_secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP
  auth_port=$(for candidate in $(seq 18161 18240); do
    if ! lsof -nP -iTCP:"${candidate}" -sTCP:LISTEN >/dev/null 2>&1; then echo "${candidate}"; break; fi
  done)
  [[ -n ${auth_port} ]] || { echo "no free port" >&2; exit 1; }
  NMEM_VIEW_DB_PATH="$tmp/demo.sqlite3" \
  NMEM_VIEW_STATE_DB="$tmp/state-auth.sqlite3" \
  NMEM_VIEW_TOTP_SECRET="$auth_secret" \
  NMEM_VIEW_LISTEN="127.0.0.1:${auth_port}" \
  NMEM_VIEW_BASE_PATH="$base_path" \
    ./target/release/nmem-view serve >"$tmp/server-auth.log" 2>&1 &
  server_pid=$!
  for _ in $(seq 1 30); do
    curl -s -o /dev/null --max-time 2 "http://127.0.0.1:${auth_port}${base_path}/api/health" && break
    sleep 0.5
  done
  timeout 240 node scripts/auth-expiry-guard.mjs \
    "http://127.0.0.1:${auth_port}${base_path}" "$auth_secret"
else
  say "ui guard skipped (pass --with-ui, needs Chrome + puppeteer-core)"
fi

say "all gates passed"
