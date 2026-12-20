# Steps shared by scripts/setup-server.sh (the console's server) and scripts/setup-site-server.sh (a site server):
# sourced, not run. Both scripts run as root from the app's folder with `set -euo pipefail`.

# Docker with `docker compose`, installed when missing. $1: what the line it prints starts with ("[1/5]").
need_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "$1 Installing Docker"
    command -v curl >/dev/null 2>&1 || { apt-get update && apt-get install -y curl; }
    curl -fsSL https://get.docker.com | sh
  else
    echo "$1 Docker is installed"
  fi
  docker compose version >/dev/null 2>&1 || { echo "This Docker has no 'docker compose'. Install the docker-compose-plugin package and run this again."; exit 1; }
}

# ZONE: the project's one time zone, read from the line that sets it for the app and its pages, so it is named in one place.
project_zone() {
  ZONE=$(sed -n "s/^export const ZONE = '\(.*\)';.*/\1/p" public/js/time.js)
  [ -n "$ZONE" ] || { echo "No time zone found in public/js/time.js (export const ZONE = '...')."; exit 1; }
}

# Time zone: .env's TZ (the containers' clock, the compose file) and the server's own clock (date, journalctl, file
# times) both show the project's zone. An .env written before the zone was fixed may name another: corrected here.
set_zone() {
  grep -qx "TZ=$ZONE" .env || { sed -i '/^TZ=/d' .env; printf "TZ=%s\n" "$ZONE" >> .env; }
  if command -v timedatectl >/dev/null 2>&1 && [ "$(timedatectl show -p Timezone --value 2>/dev/null)" != "$ZONE" ]; then
    timedatectl set-timezone "$ZONE" || { echo "The server's clock could not be set to $ZONE (timedatectl set-timezone)."; exit 1; }
    echo "  The server's clock now shows $ZONE time"
  fi
}

# The app's memory limit (APP_MEMORY in .env, read by the compose file): three quarters of the server's memory, set
# once. Call it after .env was read.
set_app_memory() {
  if [ -z "${APP_MEMORY:-}" ]; then
    APP_MEMORY=$(awk '/MemTotal/ { printf "%dm", $2 / 1024 * 0.75 }' /proc/meminfo)
    printf "APP_MEMORY=%s\n" "$APP_MEMORY" >> .env
    export APP_MEMORY
  fi
}

# The model server that ran beside the app until 1.0.86 is gone from the compose files (the vision model now runs on
# one machine with a graphics card for every site: README "Vision model server"). What it left on this server goes
# too: its container went with --remove-orphans; here its 8 GB of models, its image and its two lines in .env.
# Call it after the app was started.
drop_local_vlm() {
  local volumes
  volumes=$(docker volume ls -q | grep '_ollama_models$' || true)
  [ -z "$volumes" ] || { docker volume rm $volumes >/dev/null 2>&1 && echo "  The model server that ran on this server was removed, with its models"; } || true
  docker image rm ollama/ollama >/dev/null 2>&1 || true
  sed -i '/^VLM_\(CPUS\|MEMORY\)=/d' .env
}

# Waits up to 90 s for the app's container to say it is healthy; ends the script with its last log lines when it
# does not. "$@": the compose command of the project (docker compose, or docker compose -f <file>).
wait_healthy() {
  local state=
  for _ in $(seq 1 45); do
    state=$(docker inspect -f '{{.State.Health.Status}}' "$("$@" ps -q app)" 2>/dev/null || true)
    if [ "$state" = healthy ]; then return 0; fi
    sleep 2
  done
  echo "The app did not come up. Its last lines:"; "$@" logs --tail 40 app; exit 1
}
