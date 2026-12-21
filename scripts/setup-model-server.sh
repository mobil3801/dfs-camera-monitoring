#!/usr/bin/env bash
# Sets up the vision model server (README "Vision model server"): one machine with a graphics card (Ubuntu or
# Debian with an NVIDIA card) that runs the vision model for every site. Nobody types this by hand: the console shows
# the whole command under Admin Panel > Site servers > Vision model server, with its own certificate in it, to paste
# into that machine's terminal once. Run again, it keeps the certificate and the model.
#   sudo bash -s -- <port> <model> <looks at a time> <the console's certificate, base64>
# What it leaves there:
#   Ollama, answering on the machine's own address only (127.0.0.1:11434), with the model downloaded and kept loaded;
#   installed only where none is: an Ollama already there (Hostinger's GPU servers with a model come with one, beside
#   Open WebUI) is kept as it is, and only its settings below are added
#   nginx on <port>, https with a certificate made here once (/etc/dfs-model), passing on only the calls the app
#   makes, and only for a caller that shows the console's certificate: nobody else gets an answer
# The port must be reachable from the internet: on a rented GPU server that maps ports (Hostinger: "exposed
# services"), expose it there, and give the console the public address and port it got.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
PORT=${1:-11443}; MODEL=${2:-nemotron-3.5-bolt:74b-a9b}; PARALLEL=${3:-4}; CLIENT=${4:-}
[ "$(id -u)" = 0 ] || { echo "Run this as root (the command starts with sudo)."; exit 1; }
[[ "$PORT" =~ ^[0-9]+$ && "$PARALLEL" =~ ^[0-9]+$ && "$MODEL" =~ ^[A-Za-z0-9._:/-]+$ ]] || { echo "Usage: bash -s -- <port> <model> <looks at a time> <console certificate, base64>"; exit 1; }
[ -n "$CLIENT" ] || { echo "The console's certificate is missing: copy the whole command from Admin Panel > Site servers."; exit 1; }
DIR=/etc/dfs-model
mkdir -p "$DIR"; chmod 700 "$DIR"
echo "$CLIENT" | base64 -d > "$DIR/client.pem"
grep -q "BEGIN CERTIFICATE" "$DIR/client.pem" || { echo "The console's certificate in the command is damaged: copy the whole command again."; exit 1; }

echo "[1/4] The model server (Ollama) and what it needs"
apt-get update -qq
apt-get install -y -qq curl ca-certificates openssl nginx zstd >/dev/null
if command -v ollama >/dev/null 2>&1 && systemctl cat ollama >/dev/null 2>&1; then
  echo "  Ollama $(ollama --version 2>/dev/null | awk '{ print $NF }') is already installed here: kept as it is"
else
  command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1 || echo "  No working NVIDIA driver yet: the Ollama installer adds one where it can."
  curl -fsSL https://ollama.com/install.sh | sh
fi
# Its settings: this machine's own address only, the model kept loaded, PARALLEL looks at a time, room for a look's
# prompt (rules, history, three pictures) and its answer, its own models only. The file is named to be read after
# the machine's own (Hostinger's image has tuning.conf: one call at a time, the model kept 24 hours), so these win;
# what only those set (the image's flash attention and smaller cache) stays.
# The two HAISHARE lines matter only on a card that the host shares in time with other customers (Hostinger's GPU
# servers: its scheduler, haishare): left alone, the model gives the card away after half a second without a look
# and then waits out the others' turns (about 75 s, measured). With them it keeps the card through pauses of up to
# 20 s, and through the pauses of loading the model (7 minutes to load without, 77 s with). The others' turns still
# come: a look that falls into one waits for its end (README "Vision model server"). Elsewhere nothing reads them.
mkdir -p /etc/systemd/system/ollama.service.d
rm -f /etc/systemd/system/ollama.service.d/dfs.conf
cat > /etc/systemd/system/ollama.service.d/zz-dfs.conf <<EOF
[Service]
Environment="OLLAMA_HOST=127.0.0.1:11434"
Environment="OLLAMA_KEEP_ALIVE=-1"
Environment="OLLAMA_NUM_PARALLEL=$PARALLEL"
Environment="OLLAMA_MAX_LOADED_MODELS=1"
Environment="OLLAMA_CONTEXT_LENGTH=8192"
Environment="OLLAMA_NO_CLOUD=1"
Environment="HAISHARE_IDLE_RELEASE_DWELL_MS=20000"
Environment="HAISHARE_LOAD_HOLD_MS=60000"
EOF
systemctl daemon-reload
systemctl enable ollama >/dev/null 2>&1 || true
systemctl restart ollama
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:11434/api/version >/dev/null || { echo "Ollama did not start. Its last lines:"; journalctl -u ollama -n 20 --no-pager; exit 1; }

echo "[2/4] The https address, for the console and its site servers only"
if [ ! -s "$DIR/cert.pem" ] || [ ! -s "$DIR/key.pem" ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -subj "/CN=dfs-model-server" -keyout "$DIR/key.pem" -out "$DIR/cert.pem" 2>/dev/null
  echo "  A new certificate was made"
fi
chmod 600 "$DIR/key.pem"
rm -f /etc/nginx/sites-enabled/default
cat > /etc/nginx/conf.d/dfs-model.conf <<EOF
# Written by DFS Camera Monitoring (scripts/setup-model-server.sh): the vision model server's only way in.
server {
  listen $PORT ssl;
  ssl_certificate $DIR/cert.pem;
  ssl_certificate_key $DIR/key.pem;
  ssl_client_certificate $DIR/client.pem;
  ssl_verify_client on;
  client_max_body_size 64m;
  location ~ ^/api/(chat|tags|ps|show)\$ {
    proxy_pass http://127.0.0.1:11434;
    proxy_set_header Host localhost;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
    proxy_buffering off;
  }
  location / { return 404; }
}
EOF
nginx -t >/dev/null 2>&1 || { nginx -t; exit 1; }
systemctl enable nginx >/dev/null 2>&1 || true
systemctl restart nginx
# A firewall that is on must let the port in; one that is off is left off (a rented GPU server maps its ports itself).
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then ufw allow "$PORT/tcp" >/dev/null; fi

echo "[3/4] The model $MODEL (a download of several GB the first time)"
ollama pull "$MODEL" 2>&1 | tr '\r' '\n' | grep -E "success|error|100%" | tail -3 || true
ollama list | awk 'NR > 1 { print $1 }' | grep -qx "$MODEL" || { echo "The model $MODEL could not be downloaded."; exit 1; }

echo "[4/4] A first answer"
# Loading the model onto the card can take minutes the first time (longer on a card that is shared in time slots,
# where a first call can end without an answer): three tries.
answer=
for try in 1 2 3; do
  answer=$(curl -fsS --max-time 400 http://127.0.0.1:11434/api/chat -d "{\"model\":\"$MODEL\",\"stream\":false,\"think\":false,\"messages\":[{\"role\":\"user\",\"content\":\"Answer with the one word: ready\"}],\"options\":{\"num_predict\":8}}" 2>/dev/null || true)
  [ -z "$answer" ] || break
  echo "  No answer yet (try $try of 3)"
done
[ -n "$answer" ] || { echo "The model gave no answer. Ollama's last lines:"; journalctl -u ollama -n 20 --no-pager; exit 1; }
where=$(ollama ps | awk 'NR == 2 { for (i = 1; i <= NF; i++) if ($i ~ /GPU|CPU/) { printf "%s %s", $(i - 1), $i; exit } }')
echo "  The model is loaded: ${where:-unknown}"
case "$where" in *"100% GPU"*) ;; *) echo "  WARNING: the model does not run wholly on the graphics card ($(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null || echo 'no NVIDIA driver answers')). Looks will be slow. A new driver may need a restart of this machine; then run this command again." ;; esac

echo
echo "Done. The vision model server answers on port $PORT of this machine."
echo "Next, in the console: Admin Panel > Site servers > Vision model server > Add, with this machine's public address and the port that leads to $PORT."
