#!/usr/bin/env bash
# What a server offers, before DFS Camera Monitoring is installed on it as a site server (README "Site servers").
# The console sends this script over SSH (server/servers.js checkServer) and reads the key=value lines it prints
# (parseCheck); it changes nothing on the server.
#   bash -s -- <app port> [<recorder host> <recorder port>]
export LC_ALL=C
port=${1:-8443}
p() { printf '%s=%s\n' "$1" "$2"; }
flag() { if "$@" >/dev/null 2>&1; then echo 1; else echo 0; fi; }
reach() { flag timeout 8 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$1" "$2"; }
busy() { ss -Hltn "sport = :$1" 2>/dev/null | grep -q .; }

p os "$(. /etc/os-release 2>/dev/null; echo "${ID:-unknown} ${VERSION_ID:-}")"
p arch "$(uname -m)"
p root "$([ "$(id -u)" = 0 ] && echo 1 || echo 0)"
p cores "$(nproc 2>/dev/null || echo 0)"
p cpu "$(sed -n 's/^model name[^:]*: *//p' /proc/cpuinfo | head -1)"
p avx2 "$(flag grep -qm1 avx2 /proc/cpuinfo)"
p memMb "$(awk '/MemTotal/ { printf "%d", $2 / 1024 }' /proc/meminfo)"
p diskGb "$(df -Pk / | awk 'NR == 2 { printf "%d", $4 / 1048576 }')"
p docker "$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)"
p compose "$(flag docker compose version)"
p apt "$(flag command -v apt-get)"
p installed "$([ -f /opt/dfs-site/.env ] && echo 1 || echo 0)"
p portBusy "$(flag busy "$port")"
p time "$(date +%s)"
p outbound "$(reach github.com 443)"
p registry "$(reach registry-1.docker.io 443)"
p address "$(echo "${SSH_CONNECTION:-}" | awk '{ print $3 }')"
p console "$(echo "${SSH_CONNECTION:-}" | awk '{ print $1 }')"
if [ -n "${2:-}" ]; then p recorder "$(reach "$2" "${3:-554}")"; fi
