#!/usr/bin/env bash
# Sets up DFS Camera Monitoring on a rented Linux server (Ubuntu or Debian), see README "Run on a rented server".
# Run as root from the app's folder:   bash scripts/setup-server.sh
# It installs Docker when missing, asks for the address, time zone and login password (kept in .env, never
# printed), opens the web ports and starts the app with docker compose. Run it again after `git pull` to update:
# it keeps .env and the data, rebuilds and restarts.
set -euo pipefail
cd "$(dirname "$0")/.."

[ "$(id -u)" = 0 ] || { echo "Run this as root (sudo bash scripts/setup-server.sh)."; exit 1; }

if ! command -v docker >/dev/null 2>&1; then
  echo "[1/4] Installing Docker"
  command -v curl >/dev/null 2>&1 || { apt-get update && apt-get install -y curl; }
  curl -fsSL https://get.docker.com | sh
else
  echo "[1/4] Docker is installed"
fi
docker compose version >/dev/null 2>&1 || { echo "This Docker has no 'docker compose'. Install the docker-compose-plugin package and run this again."; exit 1; }

if [ ! -f .env ]; then
  echo "[2/4] Settings (saved in .env)"
  ip=$(curl -fsS4 --max-time 10 https://api.ipify.org || true)
  fallback=${ip:+${ip//./-}.sslip.io}
  read -rp "Address people will open, a domain whose DNS A record points at this server${fallback:+ [$fallback]}: " DOMAIN
  DOMAIN=${DOMAIN:-$fallback}
  [ -n "$DOMAIN" ] || { echo "An address is needed."; exit 1; }
  read -rp "Another name that should lead to it, for example www.$DOMAIN (its DNS points here too) [none]: " REDIRECT_FROM
  zone=$(cat /etc/timezone 2>/dev/null || echo UTC)
  read -rp "Time zone of the store, for example America/New_York [$zone]: " TZ_IN
  TZ_IN=${TZ_IN:-$zone}
  [ -e "/usr/share/zoneinfo/$TZ_IN" ] || { echo "Unknown time zone: $TZ_IN"; exit 1; }
  read -rp "Folder for the database, images and alert clips (on the big disk) [/srv/dfs-camera]: " STORAGE_PATH
  STORAGE_PATH=${STORAGE_PATH:-/srv/dfs-camera}
  while :; do
    read -rsp "Login PIN (4-12 digits) or password (8+ characters): " PW; echo
    read -rsp "Again: " PW2; echo
    [ "$PW" = "$PW2" ] || { echo "They differ."; continue; }
    if [[ "$PW" =~ ^[0-9]{4,12}$ ]] || { [[ ! "$PW" =~ ^[0-9]+$ ]] && [ ${#PW} -ge 8 ]; }; then break; fi
    echo "Use a PIN of 4 to 12 digits, or a password of at least 8 characters."
  done
  umask 077
  # Single quotes keep docker compose from reading $ in the password as a variable.
  printf "DOMAIN=%s\nTZ=%s\nSTORAGE_PATH=%s\nAPP_PASSWORD='%s'\n" "$DOMAIN" "$TZ_IN" "$STORAGE_PATH" "${PW//\'/\\\'}" > .env
  [ -z "$REDIRECT_FROM" ] || printf "REDIRECT_FROM=%s\n" "$REDIRECT_FROM" >> .env
  unset PW PW2
else
  echo "[2/4] Keeping the settings in .env"
fi
set -a; . ./.env; set +a
mkdir -p "$STORAGE_PATH"

echo "[3/4] Opening the web ports"
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null; ufw allow 443 >/dev/null
fi

echo "[4/4] Building and starting the app"
docker compose up -d --build --remove-orphans
for _ in $(seq 1 45); do
  state=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q app)" 2>/dev/null || true)
  [ "$state" = healthy ] && break
  sleep 2
done
if [ "${state:-}" != healthy ]; then
  echo "The app did not come up. Its last lines:"; docker compose logs --tail 40 app; exit 1
fi
echo
echo "Running. Open https://$DOMAIN (the first visit can take a minute while the certificate is made)."
echo "Data: $STORAGE_PATH    Logs: docker compose logs -f app    Update: git pull && bash scripts/setup-server.sh"
