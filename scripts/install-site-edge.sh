#!/usr/bin/env bash
# Called over pinned SSH by the controller. No sign-in, DVR or AI keys in the
# installer log. Operates only in its own installation/project directory.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[ "$(id -u)" = 0 ] || { echo "Root SSH access is required"; exit 1; }
ID=$(sed -n 's/^DFS_EDGE_SITE=//p' site-edge.env)
MODEL=$(sed -n 's/^DFS_EDGE_MODEL=//p' site-edge.env)
[[ "$ID" =~ ^[A-Za-z0-9_-]+$ && "$MODEL" =~ ^[A-Za-z0-9][A-Za-z0-9._:/-]*$ ]] || exit 1
DEST=/opt/dfs-site-edge
mkdir -p "$DEST"
exec 9>"$DEST/install.lock"
flock -n 9 || { echo "An installation is already running"; exit 1; }
if [ -f "$DEST/site-id" ] && [ "$(cat "$DEST/site-id")" != "$ID" ]; then
  echo "This VPS is already dedicated to another site"; exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  command -v apt-get >/dev/null || { echo "Docker must be installed on this Linux distribution"; exit 1; }
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io
fi
if ! docker compose version >/dev/null 2>&1; then
  for package in docker-compose-v2 docker-compose-plugin; do
    if apt-cache show "$package" >/dev/null 2>&1; then
      DEBIAN_FRONTEND=noninteractive apt-get install -y "$package"; break
    fi
  done
fi
docker compose version >/dev/null
printf '%s\n' "$ID" > "$DEST/site-id"
# Update the application files without touching the Docker volumes / local data.
cp -R package.json package-lock.json Dockerfile README.md server public scripts site-edge.env "$DEST/"
chmod 600 "$DEST/site-edge.env"
cd "$DEST"
COMPOSE=(docker compose --project-name dfs-site-edge -f scripts/site-edge-compose.yml)
# GPU acceleration is enabled only if NVIDIA and its Docker runtime are both
# present. Otherwise the standard CPU engine is used.
if command -v nvidia-smi >/dev/null && nvidia-smi >/dev/null 2>&1 && docker info --format '{{json .Runtimes}}' | grep -q '"nvidia"'; then
  printf 'services:\n  ollama:\n    gpus: all\n' > scripts/site-edge-gpu.yml
  COMPOSE+=(-f scripts/site-edge-gpu.yml)
fi
"${COMPOSE[@]}" build app
"${COMPOSE[@]}" up -d ollama
for _ in $(seq 1 60); do "${COMPOSE[@]}" exec -T ollama ollama list >/dev/null 2>&1 && break; sleep 2; done
"${COMPOSE[@]}" exec -T ollama ollama pull "$MODEL"
# Same hash-verified ONNX files and workers as the original application.
"${COMPOSE[@]}" run --rm --no-deps app node server/site-worker.js --preload
"${COMPOSE[@]}" up -d app
echo "Site worker installed; waiting for controller health check"
