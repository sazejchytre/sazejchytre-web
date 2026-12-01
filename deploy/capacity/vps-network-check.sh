#!/usr/bin/env bash
# sazejchytre.cz — READ-ONLY firewall and port-collision check (SC-009).
#
#   sudo bash vps-network-check.sh [production-port] [staging-port]
#
# Run by the OWNER on the server. Root is needed only so `ss -p` and the
# firewall listings can name processes and read rules; every command is a
# listing. It changes no rule, stops no service, opens no port, writes nothing.
#
# Hosting-managed services (web servers, databases, mail, SSH) and any
# hosting-managed firewall rules are reported, never touched.
#
# Afterwards, from a machine OUTSIDE the server, probe the non-loopback ports
# this script lists (section "probe from outside"). Only that shows whether
# the provider filters traffic in front of the server.

set -uo pipefail
export LC_ALL=C

PROD_PORT="${1:-12001}"
STAGING_PORT="${2:-12002}"
# Loopback ports of the server's other workloads (owner's private notes;
# deliberately not written into this public repository).
EXISTING_PORTS="${EXISTING_PORTS:-}"
status=0

section() { printf '\n=== %s ===\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

section "identity"
date -u +"measured_at=%Y-%m-%dT%H:%M:%SZ"
echo "user=$(id -un) (root gives full process names and rules)"

section "listening sockets on NON-loopback addresses (reachable unless filtered)"
if have ss; then
  ss -H -ltnup 2>/dev/null |
    awk '$5 !~ /^(127\.|\[::1\]|::1)/ {print}' |
    sort -u
else
  echo "ss not available"
fi

section "listening sockets on loopback only"
ss -H -ltnp 2>/dev/null | awk '$4 ~ /^(127\.|\[::1\])/ {print $4, $6}' | sort -u

section "port collision check"
for port in "$PROD_PORT" "$STAGING_PORT"; do
  holder="$(ss -H -ltnp "( sport = :$port )" 2>/dev/null)"
  if [[ -z "$holder" ]]; then
    echo "port $port: free"
  elif docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | grep -E "^sazejchytre-(production|staging)-" | grep -q ":$port->"; then
    echo "port $port: held by this deployment (ok)"
  else
    echo "port $port: IN USE by something else -> choose another APP_PORT"
    echo "  $holder"
    status=1
  fi
done
[[ -n "$EXISTING_PORTS" ]] || echo "EXISTING_PORTS not given: only live listeners were checked"
for port in $EXISTING_PORTS; do
  [[ "$port" == "$PROD_PORT" || "$port" == "$STAGING_PORT" ]] && { echo "port $port belongs to another workload: COLLISION"; status=1; }
done
echo "--- ports published by Docker containers"
docker ps --format '{{.Names}}\t{{.Ports}}' 2>/dev/null || echo "docker not readable"
echo "--- containers published on ALL interfaces (0.0.0.0 / ::), if any"
docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | grep -E '(0\.0\.0\.0|:::|\[::\]):[0-9]+->' || echo "none"

section "firewall: iptables (IPv4)"
if have iptables; then
  iptables -S INPUT 2>/dev/null | head -n 40 || echo "no access (run as root)"
  echo "--- DOCKER-USER (rules applied to published container ports)"
  iptables -S DOCKER-USER 2>/dev/null || echo "chain absent"
  echo "--- rule counts per table"
  for t in filter nat mangle raw; do
    printf '%s: %s rules\n' "$t" "$(iptables -t "$t" -S 2>/dev/null | grep -c '^-A' || true)"
  done
fi

section "firewall: ip6tables (IPv6)"
if have ip6tables; then
  ip6tables -S INPUT 2>/dev/null | head -n 40 || echo "no access (run as root)"
fi

section "firewall: nftables summary"
if have nft; then
  nft list tables 2>/dev/null || echo "no access (run as root)"
  nft list ruleset 2>/dev/null | grep -E 'chain (input|INPUT)|policy' | head -n 20 || true
fi

section "firewall front-ends"
have ufw && ufw status verbose 2>/dev/null | head -n 20 || echo "ufw: not installed"
have firewall-cmd && firewall-cmd --state 2>/dev/null || echo "firewalld: not installed"
have systemctl && systemctl is-active fail2ban 2>/dev/null | sed 's/^/fail2ban=/' || true

section "hosting-managed services (reported only, never changed)"
if have systemctl; then
  for unit in nginx apache2 postgresql mariadb mysql postfix exim4 dovecot ssh sshd; do
    state="$(systemctl is-active "$unit" 2>/dev/null || true)"
    [[ "$state" == active ]] && echo "$unit: active"
  done
fi

section "probe from outside (owner, from another network)"
ext_ports="$(ss -H -ltn 2>/dev/null | awk '$4 !~ /^(127\.|\[::1\])/ {n=split($4,a,":"); print a[n]}' | sort -un | tr '\n' ',' | sed 's/,$//')"
echo "non-loopback TCP ports to probe: ${ext_ports:-none}"
echo "  nmap -Pn -p ${ext_ports:-22,80,443} <server-ipv4>"
echo "  nmap -6 -Pn -p ${ext_ports:-22,80,443} <server-ipv6>"
echo "  Windows: Test-NetConnection <server-ip> -Port <port>"
echo "Expected open from outside for this deployment: 80, 443 and SSH only."
echo "The application ports ($PROD_PORT, $STAGING_PORT) must NOT answer from outside."

section "result"
if [[ $status -eq 0 ]]; then
  echo "no port collision found"
else
  echo "PORT COLLISION: do not deploy until APP_PORT is changed"
fi
exit $status
