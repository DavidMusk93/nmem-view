#!/usr/bin/env bash
# Sync the d2 nmem-view deployment with origin/main and verify it.
#
#   scripts/sync-d2.sh [ssh-host] [base-path]
#   scripts/sync-d2.sh                # d2-ts, /nmem-view
#
# On the host: git fetch + reset --hard origin/main, rebuild the SPA with the
# deployment prefix, run test + clippy + release build, install over the binary
# the unit actually runs, restart, then assert the served bundle equals the
# freshly built dist (the only reliable check that rust-embed re-embedded the
# frontend) and print health.
#
# The SPA prefix is a build-time value: a plain `npm run build` produces a
# root-mounted bundle and every asset 404s under /nmem-view.
set -euo pipefail

# Deploy and verification must not depend on an interactive ControlMaster: a
# saturated mux silently fails these one-shot sessions.
SSH_OPTS=(-o ControlMaster=no -o ControlPath=none -o BatchMode=yes)

host=${1:-d2-ts}
base_path=${2:-/nmem-view}

say() { printf '\n== %s\n' "$*"; }

say "sync the repo on $host to origin/main and rebuild"
ssh "${SSH_OPTS[@]}" "$host" "REPO=/opt/nmem-view UNIT=nmem-view BASE='$base_path' bash -s" <<'REMOTE'
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"
cd "$REPO"
git fetch -q origin
git reset -q --hard origin/main
git log --oneline -1

cd web && NMEM_VIEW_BASE_PATH="$BASE" npm run build >/dev/null && cd ..

cargo fmt -- --check
cargo test 2>&1 | grep -E 'test result:' | tail -2
cargo clippy --all-targets -- -D warnings 2>&1 | grep -E '^error' || true
NMEM_VIEW_BUILD_VERSION=$(git rev-parse --short HEAD) cargo build --release 2>&1 | tail -1

# Ship through the service's own upgrade API: stage the artifact, then let
# nmem-view verify it, swap its executable and exit so systemd restarts the new
# build. Nothing here needs write access to the running binary.
version=$(git rev-parse --short HEAD)
upgrade_dir=$(awk -F= '/^NMEM_VIEW_UPGRADE_DIR=/{print $2}' /etc/nmem-view/env)
listen=$(awk -F= '/^NMEM_VIEW_LISTEN=/{print $2}' /etc/nmem-view/env)
prefix=$(awk -F= '/^NMEM_VIEW_BASE_PATH=/{print $2}' /etc/nmem-view/env)
token=$(awk -F= '/^NMEM_VIEW_UPGRADE_TOKEN=/{print $2}' /etc/nmem-view/env)
staged="$upgrade_dir/nmem-view-$version"
install -d -o nmem-edge -g nmem-edge -m 700 "$upgrade_dir"
install -o nmem-edge -g nmem-edge -m 0755 target/release/nmem-view "$staged"
sha=$(sha256sum "$staged" | cut -d' ' -f1)
printf 'version=%s\nsha256=%s\nbinary=%s\n' "$version" "$sha" "$(basename "$staged")" \
  > "$upgrade_dir/MANIFEST"
chown nmem-edge:nmem-edge "$upgrade_dir/MANIFEST"

before=$(systemctl show "$UNIT" -p MainPID --value)
reply=$(curl -s -X POST -H "Authorization: Bearer $token" \
  "http://$listen$prefix/api/admin/upgrade")
echo "upgrade api -> $reply"
echo "staged version $version ($sha)"
REMOTE

# wait for the post-upgrade restart to come back
for _ in $(seq 1 20); do
  if ssh "${SSH_OPTS[@]}" "$host" "systemctl is-active --quiet nmem-view"; then break; fi
  sleep 1
done
sleep 2

say "verify: served bundle == fresh dist, and the running version is origin/main"
ssh "${SSH_OPTS[@]}" "$host" "REPO=/opt/nmem-view UNIT=nmem-view bash -s" <<'REMOTE'
set -euo pipefail
cd "$REPO"
listen=$(awk -F= '/^NMEM_VIEW_LISTEN=/{print $2}' /etc/nmem-view/env)
prefix=$(awk -F= '/^NMEM_VIEW_BASE_PATH=/{print $2}' /etc/nmem-view/env)
dist=$(grep -o 'assets/index-[A-Za-z0-9_-]*\.js' web/dist/index.html | head -1)
served=$(curl -s --max-time 10 "http://$listen$prefix/" | grep -o 'assets/index-[A-Za-z0-9_-]*\.js' | head -1)
echo "listen=$listen prefix=$prefix"
echo "dist=$dist"
echo "served=$served"
[ "$dist" = "$served" ] || { echo 'MISMATCH: embedded bundle is stale'; exit 1; }
systemctl is-active "$UNIT"
running=$(curl -s "http://$listen$prefix/api/health" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
head=$(git rev-parse --short HEAD)
echo "running version=$running  repo HEAD=$head"
[ "$running" = "$head" ] || { echo 'MISMATCH: service is not running the built commit'; exit 1; }
ls -1 "${upgrade_dir:-/var/lib/nmem-view/upgrade}" 2>/dev/null | tr '\n' ' '; echo "(staging consumed)"

echo
echo "health:"
curl -s --max-time 10 "http://$listen$prefix/api/health"; echo
REMOTE

if [[ ${WITH_UI:-0} == 1 ]]; then
  say "ui regression guard (desktop + phone) against the fresh build"
  PUPPETEER_MODULE=${PUPPETEER_MODULE:-} "$(dirname "$0")/verify-ui.sh" "$host" "$base_path" "${UI_MEMORY_PATH:-}"
fi

say "done — the login OTP lives in /var/lib/nmem-view/totp.secret on the host"
say "delivery check: WITH_UI=1 PUPPETEER_MODULE=/path/to/node_modules $0   (runs the browser guard)"

