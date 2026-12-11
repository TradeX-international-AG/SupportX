#!/bin/sh
# Pull-based update: run by the systemd timer (deploy/supportx-update.timer).
# Follows the branch in SUPPORTX_DEPLOY_BRANCH (default: live). Only tracked files
# are replaced; .env, theme and backups stay untouched (they are gitignored).
set -eu
cd "$(dirname "$0")/.."
BRANCH="${SUPPORTX_DEPLOY_BRANCH:-live}"
# Compose file: default is the stand-alone setup with its own Caddy.
COMPOSE_FILE_PATH="${SUPPORTX_COMPOSE_FILE:-deploy/docker-compose.prod.yml}"
git fetch -q origin "$BRANCH"
TARGET="$(git rev-parse "origin/$BRANCH")"
# Done only when the containers were rebuilt for this commit: a failed build is
# retried on the next run instead of being skipped because the code is already there.
MARK=".deployed-commit"
[ -f "$MARK" ] && [ "$(cat "$MARK")" = "$TARGET" ] && [ "$(git rev-parse HEAD)" = "$TARGET" ] && exit 0
echo "SupportX-Update auf $TARGET"
git reset -q --hard "$TARGET"
docker compose -f "$COMPOSE_FILE_PATH" --env-file .env up -d --build
echo "$TARGET" > "$MARK"
