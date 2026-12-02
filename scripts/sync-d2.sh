#!/usr/bin/env bash
# Sync the d2 nmem-view deployment with origin/main and verify it.
#
#   scripts/sync-d2.sh [ssh-host] [base-path]
#   scripts/sync-d2.sh                # d2-ts, /nmem-view
#
# What it does on the host:
#   1. git fetch + reset --hard origin/main (no local source edits survive)
#   2. rebuild the SPA with NMEM_VIEW_BASE_PATH so asset/API/SSE URLs stay
#      inside the reverse-proxy prefix
#   3. cargo test + clippy + release build, install, restart the unit
#   4. verify the served bundle matches the fresh dist, then health + timings
#
# The SPA prefix is a build-time value: a plain `npm run build` produces a
# root-mounted bundle and every asset 404s under /nmem-view.
set -euo pipefail

host=${1:-d2-ts}
base_path=${2:-/nmem-view}
repo=/opt/nmem-view
unit=nmem-view

say() { printf '\n== %s\n' "$*"; }

say "sync $repo on $host to origin/main"
ssh "$host" "set -e
  cd $repo
  git fetch -q origin
  git reset -q --hard origin/main
  git log --oneline -1
  export PATH=\$HOME/.cargo/bin:\$PATH
  cd web && NMEM_VIEW_BASE_PATH='$base_path' npm run build >/dev/null
  cd ..
  cargo test 2>&1 | grep -E 'test result:' | tail -2
  cargo clippy --all-targets -- -D warnings 2>&1 | grep -E '^error' || true
  NMEM_VIEW_BUILD_VERSION=\$(git rev-parse --short HEAD) cargo build --release 2>&1 | tail -1
  # Install over the binary the unit actually runs (a self-upgrading deployment
  # keeps it under /var/lib/<app>/bin and symlinks /usr/local/bin to it).
  target=\$(systemctl show $unit -p ExecStart --value | sed -n 's/.*path=\([^ ;]*\).*/\1/p')
  [ -n "\$target" ] || target=/usr/local/bin/nmem-view
  owner=\$(stat -c '%U:%G' "\$(dirname \$target)")
  if [ "\$owner" = 'root:root' ]; then
    install -o root -g root -m 0755 target/release/nmem-view "\$target"
  else
    install -o "\${owner%%:*}" -g "\${owner##*:}" -m 0755 target/release/nmem-view "\$target"
  fi
  echo \"installed -> \$target\"
  systemctl restart $unit
"

sleep 3

say "verify served bundle == fresh dist"
ssh "$host" "set -e
  cd $repo
  listen=\$(awk -F= '/^NMEM_VIEW_LISTEN=/{print \$2}' /etc/nmem-view/env)
  prefix=\$(awk -F= '/^NMEM_VIEW_BASE_PATH=/{print \$2}' /etc/nmem-view/env)
  dist=\$(grep -o 'assets/index-[A-Za-z0-9_-]*\.js' web/dist/index.html | head -1)
  served=\$(curl -s --max-time 10 \"http://\$listen\$prefix/\" | grep -o 'assets/index-[A-Za-z0-9_-]*\.js' | head -1)
  echo \"listen=\$listen prefix=\$prefix\"
  echo \"dist=\$dist\"
  echo \"served=\$served\"
  [ \"\$dist\" = \"\$served\" ] || { echo 'MISMATCH: embedded bundle is stale'; exit 1; }
  systemctl is-active $unit
  md5sum /usr/local/bin/nmem-view
"

say "health"
ssh "$host" "listen=\$(awk -F= '/^NMEM_VIEW_LISTEN=/{print \$2}' /etc/nmem-view/env)
  prefix=\$(awk -F= '/^NMEM_VIEW_BASE_PATH=/{print \$2}' /etc/nmem-view/env)
  curl -s --max-time 10 \"http://\$listen\$prefix/api/health\"; echo"

say "done — remember: the login OTP lives in /var/lib/nmem-view/totp.secret on the host"
