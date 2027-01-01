#!/bin/bash
# Installs one release of BugBuster on the server. Run by .github/workflows/deploy.yml over SSH:
# the release (a .tar.gz) arrives on stdin, and its commit id is the only argument.
#
# The server runs its own copy, /usr/local/sbin/bugbuster-deploy, so a change here has no effect
# until someone installs it there (see README.md).
set -euo pipefail

ROOT=/opt/bugbuster
KEEP=3
APPS=/etc/bugbuster/ecosystem.config.cjs
# The user whose PM2 runs the processes.
PM2_USER=ubuntu

sha=${1:-}
if [[ ! $sha =~ ^[0-9a-f]{40}$ ]]; then
  echo "usage: bugbuster-deploy <40-character commit id> < release.tar.gz" >&2
  exit 2
fi

exec 9>/run/lock/bugbuster-deploy.lock
flock -w 300 9 || { echo "another deploy is still running" >&2; exit 1; }

previous=$(readlink -f "$ROOT/current" 2>/dev/null || true)
release="$ROOT/releases/$(date -u +%Y%m%d%H%M%S)-$sha"
switched=

healthy() {
  for _ in $(seq 1 30); do
    if curl -fsS -m 5 -o /dev/null http://127.0.0.1:8080/openapi.json 2>/dev/null &&
      curl -fsS -m 5 -o /dev/null http://127.0.0.1:3100/ 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# 9>&-: a PM2 daemon started here must not keep holding the deploy lock.
as_pm2() {
  runuser -u "$PM2_USER" -- env -i HOME="/home/$PM2_USER" PATH=/usr/bin:/bin pm2 "$@" 9>&- </dev/null >/dev/null
}

# Points `current` at a release in one step, then restarts the processes from it. PM2 cannot restart
# a process that is waiting to retry after a crash ("Process not found"), so then they start afresh.
activate() {
  ln -sfn "$1" "$ROOT/current.new"
  mv -T "$ROOT/current.new" "$ROOT/current"
  as_pm2 startOrRestart "$APPS" 2>/dev/null && return
  as_pm2 delete "$APPS" 2>/dev/null || true
  as_pm2 start "$APPS"
}

on_exit() {
  status=$?
  [ "$status" -eq 0 ] && return
  if [ -n "$switched" ] && [ -d "$previous" ]; then
    echo "deploy failed: going back to $(basename "$previous")" >&2
    activate "$previous" || true
    healthy || echo "the previous release is not healthy either" >&2
  fi
  if [ -z "$switched" ] || [ -d "$previous" ]; then rm -rf "$release"; fi
  exit "$status"
}
trap on_exit EXIT

# Unpacked and installed as a user that can read neither the backend's secrets nor its files.
install -d -m 755 "$ROOT/releases"
install -d -m 755 -o bugbuster-build -g bugbuster-build "$release"
as_build() { runuser -u bugbuster-build -- env -i HOME=/var/lib/bugbuster-build PATH=/usr/bin:/bin CI=1 "$@"; }
as_build tar xzf - -C "$release"
as_build nice pnpm --dir "$release" install --prod --frozen-lockfile --ignore-scripts \
  --filter "@bugbusterhq/backend..." </dev/null
as_build nice pnpm --dir "$release/landing-page" install --prod --frozen-lockfile --ignore-scripts </dev/null

# The processes can read the release but not change it, apart from Next.js's image cache.
chown -hR root:root "$release"
chmod -R u+rwX,go+rX,go-w "$release"
install -d -o "$PM2_USER" -g "$PM2_USER" "$release/landing-page/.next/cache"

switched=1
activate "$release"
healthy || { echo "the new release did not become healthy" >&2; exit 1; }
echo "deployed $sha"

# Keep the newest few, for going back by hand.
ls -1d "$ROOT"/releases/*/ | sort -r | tail -n +$((KEEP + 1)) | while read -r old; do
  [ "$(readlink -f "$old")" = "$release" ] || rm -rf "$old"
done
