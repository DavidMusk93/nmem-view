#!/usr/bin/env bash
# Run the UI regression guard against a throwaway instance of the deployed build.
#
#   scripts/verify-ui.sh [ssh-host] [base-path] [memory-path]
#
# It starts a temporary `nv-ui-guard` unit on the host (auth disabled, SSE off,
# bound to loopback), forwards it with a *dedicated* ssh connection on a free
# local port, runs scripts/ui-guard.mjs, and tears everything down again.
#
# Robustness rules learned the hard way:
#   - never reuse the interactive ControlMaster: it keeps forwarded listeners
#     alive after the client exits, and the next run then fails to bind
#   - ExitOnForwardFailure=yes so a busy port fails fast instead of silently
#     pointing the guard at nothing (which used to look like a hang)
#   - every step is wrapped in `timeout` so a delivery check can never wedge
set -euo pipefail

host=${1:-d2-ts}
base_path=${2:-/nmem-view}
memory_path=${3:-}
script_dir=$(cd -- "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
unit=nv-ui-guard
remote_port=${REMOTE_PORT:-18789}
SSH_OPTS=(-o ControlMaster=no -o ControlPath=none -o BatchMode=yes -o ConnectTimeout=10)
tunnel_pid=''

pick_port() {
  for candidate in $(seq 20000 20200); do
    if ! lsof -nP -iTCP:"${candidate}" -sTCP:LISTEN >/dev/null 2>&1; then
      echo "${candidate}"
      return 0
    fi
  done
  return 1
}

cleanup() {
  [[ -n ${tunnel_pid} ]] && kill "${tunnel_pid}" 2>/dev/null || true
  timeout 15 ssh "${SSH_OPTS[@]}" "$host" \
    "systemctl stop ${unit} 2>/dev/null; systemctl reset-failed ${unit} 2>/dev/null" >/dev/null 2>&1 || true
}
trap cleanup EXIT

local_port=$(pick_port) || {
  echo "no free local port in 20000-20200" >&2
  exit 1
}

echo "== starting ${unit} on ${host}:${remote_port}"
timeout 30 ssh "${SSH_OPTS[@]}" "$host" "systemctl stop ${unit} 2>/dev/null || true
  systemctl reset-failed ${unit} 2>/dev/null || true
  systemd-run --unit=${unit} --collect \
    --setenv=NMEM_VIEW_DB_PATH=/var/lib/nmem-edge/state/store.sqlite3 \
    --setenv=NMEM_VIEW_STATE_DB=/tmp/nv-ui-guard.sqlite3 \
    --setenv=NMEM_VIEW_DISABLE_AUTH=true \
    --setenv=NMEM_VIEW_DISABLE_SSE=true \
    --setenv=NMEM_VIEW_LISTEN=127.0.0.1:${remote_port} \
    --setenv=NMEM_VIEW_BASE_PATH=${base_path} \
    /var/lib/nmem-view/bin/nmem-view serve" >/dev/null

echo "== tunnelling 127.0.0.1:${local_port} -> ${host}:${remote_port}"
timeout 25 ssh "${SSH_OPTS[@]}" -fN -L "${local_port}:127.0.0.1:${remote_port}" \
  -o ExitOnForwardFailure=yes "$host" || {
  echo "tunnel setup failed (port ${local_port} busy or forwarding refused)" >&2
  exit 1
}
tunnel_pid=$(pgrep -f "L ${local_port}:127.0.0.1:${remote_port}" | head -1 || true)

ready=0
for _ in $(seq 1 20); do
  if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:${local_port}${base_path}/api/health"; then
    ready=1
    break
  fi
  sleep 0.5
done
if [[ ${ready} != 1 ]]; then
  echo "guard instance did not become healthy" >&2
  exit 1
fi

echo "== ui-guard against http://127.0.0.1:${local_port}${base_path}"
PUPPETEER_MODULE=${PUPPETEER_MODULE:-} \
  timeout 180 node "${script_dir}/ui-guard.mjs" \
    "http://127.0.0.1:${local_port}${base_path}" "${memory_path}"
