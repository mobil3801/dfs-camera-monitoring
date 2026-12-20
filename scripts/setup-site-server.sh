#!/usr/bin/env bash
# Sets up DFS Camera Monitoring as a site server: the same app, holding one site, on a server of its own (README
# "Site servers"). Nobody runs this by hand: the console runs it over SSH as root from the app's folder
# (/opt/dfs-site) when someone presses Install under Admin Panel > Site servers, after it copied its own build here
# and wrote .env (HUB_KEY, APP_PORT, STORAGE_PATH). Pressing Install again, and every update the console sends,
# runs it again: it keeps .env, the certificate and the data, rebuilds and restarts.
# The lines that start with "::" are for the console (server/servers.js): which step runs, what the step could not
# do (::warn, shown on the server's card), and the certificate.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = 0 ] || { echo "The console must sign in to this server as root."; exit 1; }
[ -f .env ] || { echo "No .env in $PWD: the console writes it before it runs this script."; exit 1; }
. scripts/lib.sh   # the steps shared with the console's own setup (scripts/setup-server.sh)
project_zone
compose=(docker compose -f docker-compose.site.yml)

echo "::step docker"
need_docker "[1/4]"
set_zone
set -a; . ./.env; set +a
mkdir -p "$STORAGE_PATH"
set_app_memory

# The firewall lets in SSH and the app's port from the console's address only: nothing else on the internet can
# reach this server. The app's container uses the server's own network (docker-compose.site.yml), so these rules
# hold for it. The console's address is the one this SSH connection comes from. FIREWALL=0 in .env leaves the
# firewall as it is (a server that runs other things as well).
echo "::step firewall"
echo "[2/4] Firewall: SSH and the app's port from the console only"
console=${SSH_CONNECTION%% *}
if [ "${FIREWALL:-1}" = 0 ]; then
  echo "::warn FIREWALL=0 in this server's .env: the firewall was left as it is. Make sure only the console's address reaches SSH and the app's port."
elif [ -z "$console" ]; then
  echo "::warn Not run over SSH, so the console's address is not known: the firewall was left as it is."
else
  # A new server's package lists may be empty or old: read them first, or ufw is not found to install.
  command -v ufw >/dev/null 2>&1 || { command -v apt-get >/dev/null 2>&1 && { apt-get update -qq && apt-get install -y ufw; } >/dev/null 2>&1; } || true
  if command -v ufw >/dev/null 2>&1; then
    for port in $(sshd -T 2>/dev/null | awk '$1 == "port" { print $2 }' | grep . || echo 22); do
      ufw allow from "$console" to any port "$port" proto tcp >/dev/null
      ufw --force delete allow "$port/tcp" >/dev/null 2>&1 || true   # a rule that let everyone reach SSH
    done
    ufw --force delete allow OpenSSH >/dev/null 2>&1 || true
    ufw allow from "$console" to any port "$APP_PORT" proto tcp >/dev/null
    ufw default deny incoming >/dev/null; ufw default allow outgoing >/dev/null
    ufw status | grep -q "Status: active" || ufw --force enable >/dev/null
    echo "  Open to $console only"
  else
    echo "::warn No firewall was set: ufw is not on this server and could not be installed. The app refuses everyone but the console, but SSH and the app's port are open to the internet: close them to all but the console's address ($console) in the host's own firewall."
  fi
fi

# The certificate the app answers https with: made here once, kept, and shown to the console, which accepts this
# certificate and no other. The key never leaves this server.
echo "::step cert"
echo "[3/4] Certificate"
mkdir -p tls; chmod 700 tls
if [ ! -s tls/cert.pem ] || [ ! -s tls/key.pem ]; then
  command -v openssl >/dev/null 2>&1 || apt-get install -y openssl >/dev/null
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -subj "/CN=dfs-site-server" -keyout tls/key.pem -out tls/cert.pem 2>/dev/null
  echo "  A new certificate was made"
fi
chmod 600 tls/key.pem

echo "::step build"
echo "[4/4] Building and starting the app"
"${compose[@]}" up -d --build --remove-orphans
wait_healthy "${compose[@]}"
drop_local_vlm
docker image prune -f >/dev/null 2>&1 || true   # the image this build replaced

echo "::cert"
cat tls/cert.pem
echo "::done"
