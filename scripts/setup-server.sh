#!/usr/bin/env bash
# Sets up DFS Camera Monitoring on a rented Linux server (Ubuntu or Debian), see README "Run on a rented server".
# Run as root from the app's folder:   bash scripts/setup-server.sh
# It installs Docker when missing, asks for the address and a setup password (kept in .env, never printed), sets
# the server's clock to the project's time zone (New York), closes every port but SSH and the web ports, and starts
# the app with docker compose. Run it again after
# `git pull` to update: it keeps .env and the data, backs the database up, rebuilds and restarts. It also sets up a
# timer that does this by itself within a minute of every `git push` (README "Automatic updates"): the timer runs
# this script with --auto.
#   bash scripts/setup-server.sh --rollback   goes back to the build that ran before the last update (README
#                                             "Going back after an update")
set -euo pipefail
cd "$(dirname "$0")/.."

# --auto (the dfs-camera-update timer): go on only when GitHub has a new commit for this branch. A commit that
# fails to build is not tried again; the next push is.
if [ "${1:-}" = --auto ]; then
  [ -f .env ] || exit 0
  git fetch --quiet || exit 0
  [ -n "$(git rev-list -1 'HEAD..@{u}')" ] || exit 0   # nothing on GitHub that this copy lacks
  git merge --quiet --ff-only '@{u}' || { echo "This copy has changes of its own, so it cannot follow GitHub. Update it by hand."; exit 0; }
  echo "New commit $(git rev-parse --short HEAD): rebuilding"
  exec bash scripts/setup-server.sh
fi

[ "$(id -u)" = 0 ] || { echo "Run this as root (sudo bash scripts/setup-server.sh)."; exit 1; }

# The project's one time zone, read from the line that sets it for the app and its pages, so it is named in one place.
ZONE=$(sed -n "s/^export const ZONE = '\(.*\)';.*/\1/p" public/js/time.js)
[ -n "$ZONE" ] || { echo "No time zone found in public/js/time.js (export const ZONE = '...')."; exit 1; }

# --rollback: the build that ran before the last update runs again (every update keeps it as
# dfs-camera-app:previous, and the build it replaces as dfs-camera-app:undone). Automatic updates stop, or the
# timer would put the newer build back within a minute; running this script without --rollback turns them on again.
if [ "${1:-}" = --rollback ]; then
  [ -f .env ] || { echo "Nothing is set up here yet."; exit 1; }
  docker image inspect dfs-camera-app:previous >/dev/null 2>&1 || { echo "No earlier build is kept on this server."; exit 1; }
  systemctl disable --now dfs-camera-update.timer >/dev/null 2>&1 || true
  docker tag dfs-camera-app:latest dfs-camera-app:undone
  docker tag dfs-camera-app:previous dfs-camera-app:latest
  docker compose up -d --no-build
  set -a; . ./.env; set +a
  echo
  echo "The earlier build is running again, and automatic updates are off."
  echo "The database as it was before each update is in $STORAGE_PATH/backups (newest: $(ls -1t "$STORAGE_PATH/backups" 2>/dev/null | head -1))."
  echo "To put one back:  docker compose stop app && tar -xzf <backup> -C $STORAGE_PATH database && docker compose start app"
  echo "When a fixed version is on GitHub:  git pull && bash scripts/setup-server.sh"
  exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "[1/5] Installing Docker"
  command -v curl >/dev/null 2>&1 || { apt-get update && apt-get install -y curl; }
  curl -fsSL https://get.docker.com | sh
else
  echo "[1/5] Docker is installed"
fi
docker compose version >/dev/null 2>&1 || { echo "This Docker has no 'docker compose'. Install the docker-compose-plugin package and run this again."; exit 1; }

if [ ! -f .env ]; then
  echo "[2/5] Settings (saved in .env)"
  ip=$(curl -fsS4 --max-time 10 https://api.ipify.org || true)
  fallback=${ip:+${ip//./-}.sslip.io}
  read -rp "Address people will open, a domain whose DNS A record points at this server${fallback:+ [$fallback]}: " DOMAIN
  DOMAIN=${DOMAIN:-$fallback}
  [ -n "$DOMAIN" ] || { echo "An address is needed."; exit 1; }
  read -rp "Another name that should lead to it, for example www.$DOMAIN (its DNS points here too) [none]: " REDIRECT_FROM
  read -rp "Folder for the database, images and alert clips (on the big disk) [/srv/dfs-camera]: " STORAGE_PATH
  STORAGE_PATH=${STORAGE_PATH:-/srv/dfs-camera}
  while :; do
    read -rsp "Setup password, asked for once when you create the administrator account in the browser (8+ characters, or a PIN of 4-12 digits): " PW; echo
    read -rsp "Again: " PW2; echo
    [ "$PW" = "$PW2" ] || { echo "They differ."; continue; }
    # .env is read by docker compose and by this script (bash), which quote a ' differently.
    case "$PW" in *\'*) echo "Leave out the ' character."; continue ;; esac
    if [[ "$PW" =~ ^[0-9]{4,12}$ ]] || { [[ ! "$PW" =~ ^[0-9]+$ ]] && [ ${#PW} -ge 8 ]; }; then break; fi
    echo "Use a PIN of 4 to 12 digits, or a password of at least 8 characters."
  done
  umask 077
  # Single quotes keep docker compose from reading $ in the password as a variable.
  printf "DOMAIN=%s\nSTORAGE_PATH=%s\nAPP_PASSWORD='%s'\n" "$DOMAIN" "$STORAGE_PATH" "$PW" > .env
  [ -z "$REDIRECT_FROM" ] || printf "REDIRECT_FROM=%s\n" "$REDIRECT_FROM" >> .env
  unset PW PW2
else
  echo "[2/5] Keeping the settings in .env"
fi
# Time zone: .env's TZ (the containers' clock, docker-compose.yml) and the server's own clock (date, journalctl,
# file times) both show the project's zone. An .env written before the zone was fixed may name another: corrected here.
grep -qx "TZ=$ZONE" .env || { sed -i '/^TZ=/d' .env; printf "TZ=%s\n" "$ZONE" >> .env; }
if command -v timedatectl >/dev/null 2>&1 && [ "$(timedatectl show -p Timezone --value 2>/dev/null)" != "$ZONE" ]; then
  timedatectl set-timezone "$ZONE" || { echo "The server's clock could not be set to $ZONE (timedatectl set-timezone)."; exit 1; }
  echo "  The server's clock now shows $ZONE time"
fi
set -a; . ./.env; set +a
mkdir -p "$STORAGE_PATH"
# The app's memory limit (docker-compose.yml): three quarters of the server's memory, set once.
if [ -z "${APP_MEMORY:-}" ]; then
  APP_MEMORY=$(awk '/MemTotal/ { printf "%dm", $2 / 1024 * 0.75 }' /proc/meminfo)
  printf "APP_MEMORY=%s\n" "$APP_MEMORY" >> .env
  export APP_MEMORY
fi

# The firewall lets in SSH and the web ports only. FIREWALL=0 in .env leaves the firewall as it is (a server that
# runs other things as well).
echo "[3/5] Firewall: SSH and the web ports only"
if command -v ufw >/dev/null 2>&1 && [ "${FIREWALL:-1}" != 0 ]; then
  for port in $(sshd -T 2>/dev/null | awk '$1 == "port" { print $2 }' | grep . || echo 22); do ufw allow "$port/tcp" >/dev/null; done
  ufw allow 80/tcp >/dev/null; ufw allow 443 >/dev/null
  ufw status | grep -q "Status: active" || ufw --force enable >/dev/null
fi

# Before anything changes: the database and .env as they are now, and which build runs now (--rollback).
echo "[4/5] Backing up the database"
if [ -f "$STORAGE_PATH/database/db.json" ]; then
  mkdir -p "$STORAGE_PATH/backups"; chmod 700 "$STORAGE_PATH/backups"
  backup="$STORAGE_PATH/backups/$(date +%Y%m%d-%H%M%S)-before-$(git rev-parse --short HEAD 2>/dev/null || echo update).tar.gz"
  if (umask 077; tar -czf "$backup" -C "$STORAGE_PATH" $(cd "$STORAGE_PATH" && ls database/db.json database/faces.json database/observations.json database/vehicles.json database/pos.json 2>/dev/null) -C "$PWD" .env); then
    ls -1t "$STORAGE_PATH/backups"/*.tar.gz | tail -n +15 | xargs -r rm -f   # the newest 14 are kept
    echo "  $backup"
  else
    echo "  The backup could not be written (disk full?). The update goes on; the database keeps its own .bak copies."
  fi
fi
# The build that runs now gets a second name first: Docker removes an image that lost its only name.
docker tag dfs-camera-app:latest dfs-camera-app:replaced 2>/dev/null || true

echo "[5/5] Building and starting the app"
docker compose up -d --build --remove-orphans
# Caddy reads its Caddyfile when it starts, and a running container still sees the file as it was before `git pull`
# replaced it: when the two differ, Caddy is started anew (https is away for a few seconds).
if ! docker compose exec -T caddy cat /etc/caddy/Caddyfile 2>/dev/null | cmp -s - Caddyfile; then
  echo "  The Caddyfile changed: restarting Caddy"
  docker compose restart caddy
fi
# The build this one replaced stays as dfs-camera-app:previous (a run that built nothing new keeps the one before).
image() { docker image inspect -f '{{.Id}}' "dfs-camera-app:$1" 2>/dev/null || true; }
if [ -n "$(image replaced)" ]; then
  if [ "$(image replaced)" != "$(image latest)" ]; then docker tag dfs-camera-app:replaced dfs-camera-app:previous; fi
  docker rmi dfs-camera-app:replaced >/dev/null 2>&1 || true   # takes the extra name away, not the image
fi
for _ in $(seq 1 45); do
  state=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q app)" 2>/dev/null || true)
  [ "$state" = healthy ] && break
  sleep 2
done
if [ "${state:-}" != healthy ]; then
  echo "The app did not come up. Its last lines:"; docker compose logs --tail 40 app; exit 1
fi
# Every build leaves the image it replaced as "previous"; the one before that has no name left and would stay on the
# disk for good (each a few hundred MB). Images without a name go; latest, previous and undone stay.
docker image prune -f >/dev/null 2>&1 || true

# Automatic updates: every minute systemd runs this script with --auto (above). AUTO_UPDATE=0 in .env turns it off.
if command -v systemctl >/dev/null 2>&1 && [ -d .git ]; then
  if [ "${AUTO_UPDATE:-1}" = 0 ]; then
    systemctl disable --now dfs-camera-update.timer >/dev/null 2>&1 || true
  else
    printf '[Unit]\nDescription=DFS Camera Monitoring: update after a git push\n\n[Service]\nType=oneshot\nWorkingDirectory=%s\nExecStart=/usr/bin/env bash scripts/setup-server.sh --auto\n' "$PWD" > /etc/systemd/system/dfs-camera-update.service
    printf '[Unit]\nDescription=DFS Camera Monitoring: look for pushed commits every minute\n\n[Timer]\nOnBootSec=2min\nOnUnitInactiveSec=1min\nAccuracySec=5s\n\n[Install]\nWantedBy=timers.target\n' > /etc/systemd/system/dfs-camera-update.timer
    systemctl daemon-reload
    systemctl enable --now dfs-camera-update.timer >/dev/null
  fi
fi

echo
echo "Running. Open https://$DOMAIN (the first visit can take a minute while the certificate is made)."
echo "Data: $STORAGE_PATH    Logs: docker compose logs -f app    Updates: by itself after every git push (journalctl -u dfs-camera-update)"
echo "Health: Admin Panel > System in the console.    Go back one build: bash scripts/setup-server.sh --rollback"
