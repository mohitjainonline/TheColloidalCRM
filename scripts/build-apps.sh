#!/usr/bin/env bash
# Builds the shared app base images, then the named apps (default: every apps/<slug>/Dockerfile).
#   ./scripts/build-apps.sh            # all apps
#   ./scripts/build-apps.sh hello      # only these
# Images: crm-app-base-build, crm-app-base, crm-app-<slug>. Safe to run on the live server (builds only, starts nothing).
set -euo pipefail
cd "$(dirname "$0")/.."
docker build -q -f deploy/apps/base.Dockerfile --target build -t crm-app-base-build . >/dev/null
docker build -q -f deploy/apps/base.Dockerfile -t crm-app-base . >/dev/null
echo "built crm-app-base ($(docker image ls crm-app-base --format '{{.Size}}'))"
slugs=("$@")
if [ ${#slugs[@]} -eq 0 ]; then for f in apps/*/Dockerfile; do s=${f#apps/}; s=${s%/Dockerfile}; case $s in api|web) ;; *) slugs+=("$s");; esac; done; fi
for s in "${slugs[@]}"; do
  [ -f "apps/$s/Dockerfile" ] || { echo "no apps/$s/Dockerfile" >&2; exit 1; }
  docker build -q -f "apps/$s/Dockerfile" -t "crm-app-$s" . >/dev/null
  echo "built crm-app-$s (image $(docker image ls "crm-app-$s" --format '{{.Size}}'), of which the app itself is small: the rest is crm-app-base)"
done
# every build leaves the previous image untagged ("dangling"); on 2026-12-07 these filled the disk and stopped Postgres.
# Remove them (never an image a container uses, never a tagged rollback image).
docker image prune -f >/dev/null && echo "disk after build: $(df -h / | awk 'NR==2{print $4" free ("$5" used)"}')"
