#!/usr/bin/env bash
# sazejchytre.cz — READ-ONLY capacity check of the VPS (D-004, SC-009).
#
#   bash vps-capacity-check.sh [image-size-MB] [app-limit-MB] [app-idle-MB]
#
# Run by the OWNER on the server, as a user that may read `docker stats`
# (root or the docker group). It installs nothing, starts nothing, stops
# nothing and writes nothing outside stdout. Every command below is a read.
#
# The three optional numbers come from the local measurement in the SC-009
# PR (image size, container memory limit, idle RSS). Defaults are those
# measurements; override them once the image changes.
#
# The output names the server's processes, images and services: keep it in
# the owner's private notes. Only the memory, disk and headroom figures go
# into issue #9 and docs/LAUNCH-CHECKLIST.md, with the one-sentence headroom
# conclusion (the repository and its issues are public).

set -uo pipefail
export LC_ALL=C

IMAGE_MB="${1:-${IMAGE_MB:-438}}"
LIMIT_MB="${2:-${LIMIT_MB:-768}}"
IDLE_MB="${3:-${IDLE_MB:-130}}"

section() { printf '\n=== %s ===\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

section "host"
date -u +"measured_at=%Y-%m-%dT%H:%M:%SZ"
uname -srm
[[ -r /etc/os-release ]] && . /etc/os-release && echo "os=${PRETTY_NAME:-unknown}"
echo "cpus=$(nproc)"
uptime

section "memory (MB)"
free -m
grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree|Committed_AS|CommitLimit):' /proc/meminfo
echo "swappiness=$(cat /proc/sys/vm/swappiness)"
echo "overcommit_memory=$(cat /proc/sys/vm/overcommit_memory)"
have swapon && swapon --show || true

section "memory pressure (PSI, if available)"
cat /proc/pressure/memory 2>/dev/null || echo "not available"

section "recent OOM kills (kernel log, read-only)"
if have journalctl; then
  journalctl -k --since "-14 days" --no-pager 2>/dev/null | grep -i -E 'out of memory|oom-kill|killed process' | tail -n 20 || true
else
  dmesg 2>/dev/null | grep -i -E 'out of memory|oom-kill|killed process' | tail -n 20 || echo "no access"
fi

section "top processes by resident memory"
ps -eo pid,user,rss,comm --sort=-rss | head -n 20 | awk 'NR==1 {print; next} {printf "%-8s %-12s %8.0f MB  %s\n", $1, $2, $3/1024, $4}'

section "disk"
df -hT -x tmpfs -x devtmpfs
DOCKER_ROOT=""
if have docker; then
  DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
  echo "docker_root=${DOCKER_ROOT:-unknown}"
  [[ -n "$DOCKER_ROOT" ]] && df -Pm "$DOCKER_ROOT" | awk 'NR==2 {print "docker_root_free_mb=" $4}'
fi

section "docker"
if have docker; then
  docker version --format 'client={{.Client.Version}} server={{.Server.Version}}' 2>/dev/null || echo "docker not readable by this user"
  docker compose version 2>/dev/null || echo "docker compose plugin: not found"
  docker info --format 'logging_driver={{.LoggingDriver}} cgroup={{.CgroupVersion}} storage={{.Driver}}' 2>/dev/null || true
  echo "--- containers"
  docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' 2>/dev/null || true
  echo "--- live usage"
  docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.CPUPerc}}' 2>/dev/null || true
  echo "--- disk usage"
  docker system df 2>/dev/null || true
  echo "--- daemon log options (bounded rotation?)"
  cat /etc/docker/daemon.json 2>/dev/null || echo "no /etc/docker/daemon.json"
else
  echo "docker: not installed"
fi

section "listening TCP ports (planned: 127.0.0.1:12001 production, 127.0.0.1:12002 staging)"
if have ss; then
  ss -ltnH 2>/dev/null | awk '{print $4}' | sort -u
  for port in 12001 12002; do
    if ss -ltnH "( sport = :$port )" 2>/dev/null | grep -q .; then
      echo "port $port: IN USE"
    else
      echo "port $port: free"
    fi
  done
fi

section "web server / reverse proxy"
for unit in nginx apache2 caddy; do
  have systemctl && systemctl is-active --quiet "$unit" 2>/dev/null && echo "$unit: active"
done
have nginx && nginx -v 2>&1 || true

section "firewall (read-only)"
have ufw && ufw status 2>/dev/null | head -n 20 || true
have nft && nft list ruleset 2>/dev/null | grep -c . | sed 's/^/nft_rules_lines=/' || true

section "scheduler"
have systemctl && systemctl is-active cron 2>/dev/null | sed 's/^/cron=/' || true
have flock && echo "flock=present" || echo "flock=MISSING"
have curl && echo "curl=present" || echo "curl=MISSING"

section "headroom estimate"
avail_mb="$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)"
swap_free_mb="$(awk '/^SwapFree:/ {print int($2/1024)}' /proc/meminfo)"
echo "MemAvailable now:                         ${avail_mb} MB"
echo "SwapFree now:                             ${swap_free_mb} MB"
echo "planned production limit:                 ${LIMIT_MB} MB"
echo "planned staging limit:                    640 MB"
echo "measured idle RSS (local, per container): ${IDLE_MB} MB"
echo "1) production alone at its limit:        $((avail_mb - LIMIT_MB)) MB left"
echo "2) production + staging at their limits: $((avail_mb - LIMIT_MB - 640)) MB left"
echo "3) deploy overlap (old + new production): $((avail_mb - 2 * LIMIT_MB)) MB left"
echo "4) 2) + 3) together:                     $((avail_mb - 2 * LIMIT_MB - 640)) MB left"
echo "5) 4) + migrator (768 MB limit):         $((avail_mb - 3 * LIMIT_MB - 640)) MB left"
if [[ -n "$DOCKER_ROOT" ]]; then
  free_disk="$(df -Pm "$DOCKER_ROOT" | awk 'NR==2 {print $4}')"
  echo "disk for images: ${free_disk} MB free; each release image ~${IMAGE_MB} MB;"
  echo "  production keeps 1 + 3 rollback images, staging 1 + 2, plus one migrator during a migration"
  echo "  worst case ~$(( IMAGE_MB * 8 )) MB if no layer is shared (layers usually are)"
fi
echo
echo "A negative value means that scenario does not fit without swap. Do not"
echo "change anything here: report the output to the owner (decision options in"
echo "deploy/README.md, 'Capacity')."
