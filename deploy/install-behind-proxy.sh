#!/bin/sh
# Second SupportX instance on a server where a Caddy in Docker already serves 80/443
# (e.g. next to Marketing Machine). Run once as root on that server:
#
#   sh install-behind-proxy.sh <instanz> <domain> <caddy-container> <caddyfile-auf-dem-host>
#   e.g. sh install-behind-proxy.sh kontra kontra.tradexag.ch mm-caddy-1 /opt/marketingmachine/deploy/Caddyfile
#
# What it does (and nothing else):
#  1. clones SupportX to /opt/supportx-<instanz> and writes a fresh .env (new random secrets)
#  2. starts db, server, worker with deploy/docker-compose.behind-proxy.yml
#     (no own Caddy, no host ports; the app joins the Caddy's Docker network)
#  3. installs the 2-minute update timer supportx-<instanz>-update (follows branch live)
#  4. appends one site block "<domain> { reverse_proxy <instanz>-app:3000 }" to the Caddyfile
#     (backup next to it), validates it and reloads Caddy; on any error the old file is restored.
# Existing sites and containers are not touched. Running it again skips finished steps.
set -eu
INSTANCE="${1:?Instanz fehlt (z. B. kontra)}"
DOMAIN="${2:?Domain fehlt (z. B. kontra.tradexag.ch)}"
CADDY="${3:?Name des Caddy-Containers fehlt (docker ps)}"
CADDYFILE="${4:?Pfad der Caddyfile auf dem Server fehlt}"
REPO="${SUPPORTX_REPO:-https://github.com/tradexag/supportx.git}"
DIR="/opt/supportx-$INSTANCE"

echo "$INSTANCE" | grep -Eq '^[a-z0-9-]{1,30}$' || { echo "Instanz nur a-z, 0-9, -"; exit 1; }
[ -f "$CADDYFILE" ] || { echo "Caddyfile $CADDYFILE gibt es nicht."; exit 1; }
docker inspect "$CADDY" >/dev/null 2>&1 || { echo "Container $CADDY läuft nicht."; exit 1; }
NETWORK="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$CADDY" | tr ' ' '\n' | grep . | sort | awk '/external/ {print; found=1; exit} NR==1 {first=$0} END {if (!found) print first}' | head -1)"
[ -n "$NETWORK" ] || { echo "Netzwerk von $CADDY nicht gefunden."; exit 1; }
IN_CONTAINER="$(docker inspect -f '{{range .Mounts}}{{if eq .Source "'"$CADDYFILE"'"}}{{.Destination}}{{end}}{{end}}' "$CADDY")"
[ -n "$IN_CONTAINER" ] || { echo "$CADDYFILE ist nicht direkt in $CADDY eingebunden (docker inspect $CADDY, Mounts)."; exit 1; }
echo "Caddy: $CADDY, Netzwerk: $NETWORK, Caddyfile im Container: $IN_CONTAINER"
free -m | awk '/^Mem:/ { if ($7 < 900) print "WARNUNG: nur " $7 " MB frei. SupportX braucht etwa 600 MB, der Bau kurz mehr." ; else print "Frei: " $7 " MB" }'

# 1. Code und .env
if [ ! -d "$DIR/.git" ]; then git clone -q --branch live "$REPO" "$DIR"; fi
cd "$DIR"
if [ ! -f .env ]; then
  umask 077
  cat > .env <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 24)
APP_ENCRYPTION_KEY=$(openssl rand -base64 32)
DOMAIN=$DOMAIN
PUBLIC_BASE_URL=https://$DOMAIN
SECURE_COOKIES=true
SEND_MODE=drafts_only
AI_PROVIDER=rules
SUPPORTX_INSTANCE=$INSTANCE
PROXY_NETWORK=$NETWORK
EOF
  cp .env "/root/supportx-$INSTANCE-secrets-backup.env"
  echo ".env angelegt (Sicherung: /root/supportx-$INSTANCE-secrets-backup.env)."
fi
mkdir -p theme backups

# 2. Container
COMPOSE="docker compose -f deploy/docker-compose.behind-proxy.yml --env-file .env"
$COMPOSE up -d --build
git rev-parse HEAD > .deployed-commit

# 3. Update-Timer
cat > "/etc/systemd/system/supportx-$INSTANCE-update.service" <<EOF
[Unit]
Description=SupportX $INSTANCE: neuen Stand vom Deploy-Zweig holen und neu starten
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$DIR
Environment=SUPPORTX_COMPOSE_FILE=deploy/docker-compose.behind-proxy.yml
ExecStart=$DIR/deploy/auto-update.sh
EOF
sed "s/SupportX: alle/SupportX $INSTANCE: alle/" deploy/supportx-update.timer > "/etc/systemd/system/supportx-$INSTANCE-update.timer"
systemctl daemon-reload
systemctl enable --now "supportx-$INSTANCE-update.timer"

# 4. Caddy
if grep -q "^$DOMAIN {" "$CADDYFILE"; then
  echo "Caddy kennt $DOMAIN schon, nichts geändert."
else
  BACKUP="$CADDYFILE.vor-supportx-$INSTANCE"
  cp "$CADDYFILE" "$BACKUP"
  printf '\n# SupportX %s (deploy/install-behind-proxy.sh)\n%s {\n\tencode zstd gzip\n\treverse_proxy %s-app:3000\n}\n' "$INSTANCE" "$DOMAIN" "$INSTANCE" >> "$CADDYFILE"
  if docker exec "$CADDY" caddy validate --config "$IN_CONTAINER" --adapter caddyfile >/dev/null 2>&1 \
     && docker exec "$CADDY" caddy reload --config "$IN_CONTAINER" --adapter caddyfile; then
    echo "Caddy neu geladen. Alte Datei: $BACKUP"
  else
    cat "$BACKUP" > "$CADDYFILE"
    echo "Caddy hat die neue Datei abgelehnt. Alte Datei wiederhergestellt, nichts geändert."
    exit 1
  fi
fi

echo "Warte auf https://$DOMAIN …"
for i in $(seq 1 30); do
  if curl -fsS "https://$DOMAIN/api/health" >/dev/null 2>&1; then echo "SupportX $INSTANCE läuft: https://$DOMAIN"; exit 0; fi
  sleep 5
done
echo "Noch keine Antwort. Prüfen: $COMPOSE ps  und  docker logs $CADDY --tail 30"
