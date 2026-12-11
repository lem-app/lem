#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# Provisions one instance for the bundle (ADR-0006 R-1), once, as root, on
# Ubuntu 24.04 LTS: run it again at any time, it changes only what differs.
# The bundle must be at /opt/lem (a `git archive` of the release tag) and
# /etc/lem/lem.env filled in (deploy/lem.env.example); LEM_ROLE there says
# which instance this is.
#
#   sudo /opt/lem/deploy/host/provision.sh
#
# It:
#   1. installs Docker Engine and the compose plugin from Docker's apt
#      repository (key fingerprint checked), plus nftables, curl, openssl,
#      jq and git (lem-staging-pull, lem-promote);
#   2. writes /etc/docker/daemon.json: live-restore (a docker-ce upgrade
#      keeps the containers), json-file log rotation, no-new-privileges;
#   3. configures unattended security upgrades (Ubuntu's and Docker's),
#      never rebooting by themselves;
#   4. stops and masks fwupd and multipathd and purges update-notifier-common
#      (each ran the 512 MB TURN host out of memory, or could);
#   5. installs Lem's nftables table (no new inbound from private ranges on
#      the external interface; no container reaches instance metadata);
#   6. makes the directories, owned by the uid of the one container that
#      reads each (/etc/lem/secrets/<reader>, /var/lib/lem/<service>) and
#      the restore gate /etc/lem/enabled;
#   7. installs and enables the systemd units: the firewall, the stack at
#      boot, lego twice a day, the self-check every 5 minutes, the weekly
#      maintenance window at LEM_MAINTENANCE_CALENDAR;
#   8. lists what is still missing (secrets, certificate, image), and
#      starts nothing until it is all there.
# No swap: ADR-0006 asks for none, and every container has a memory limit.
# Two host sysctls, on the TURN instance only: net.ipv4.ip_unprivileged_port_start
# = 443, so that coturn (host networking, no-new-privileges) binds 443 with no
# capability in effect (ADR-0006 R1.3), and net.ipv4.ip_local_reserved_ports =
# coturn's relay ports, so that no other socket gets one as its ephemeral
# port. The CP gets none: nginx's low ports are its own network namespace's.
# It never copies a secret: secrets reach the host by SSH (the runbook).
# ---------------------------------------------------------------------------
set -euo pipefail

BUNDLE=/opt/lem
here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
[ "$here" = "$BUNDLE/deploy/host" ] || { echo "provision: the bundle must be at $BUNDLE (this is $here)" >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "provision: run as root (sudo)" >&2; exit 1; }
. /etc/os-release
[ "${ID:-}" = ubuntu ] || { echo "provision: Ubuntu only (this is ${ID:-unknown})" >&2; exit 1; }

# shellcheck source=../bin/lem-common.sh
. "$BUNDLE/deploy/bin/lem-common.sh"
LEM_NO_SYSLOG=1
step() { printf '==> %s\n' "$*"; }
changed() { printf '    changed: %s\n' "$*"; }

# install_file SRC DST MODE: copy if different; prints whether it changed.
install_file() {
  if [ -f "$2" ] && cmp -s "$1" "$2"; then return 1; fi
  install -D -m "$3" "$1" "$2"
  changed "$2"
}

# lem.env first: nothing is done for a file that does not check out.
[ -f /etc/lem/lem.env ] || {
  install -d -m 0755 /etc/lem
  install -m 0600 "$BUNDLE/deploy/lem.env.example" /etc/lem/lem.env
  echo "provision: wrote /etc/lem/lem.env from the example: fill it in, then run this again" >&2
  exit 1
}
chown root:root /etc/lem/lem.env
chmod 0600 /etc/lem/lem.env
# lem_load checks every value but the image, which may come later.
LEM_ALLOW_NO_IMAGE=1 lem_load
role="$LEM_ROLE"
# The ranges nftables drops from the external interface (lem.env,
# LEM_PRIVATE_DROP): CIDRs, space-separated, or empty for none.
[[ "${LEM_PRIVATE_DROP:-}" =~ ^([0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}( |$))*$ ]] ||
  { echo "provision: LEM_PRIVATE_DROP must be IPv4 CIDRs, space-separated (or empty)" >&2; exit 1; }

step "dedicated uids"
# The containers' uids own the secrets on this host: no host account may
# hold one of them (a daemon running as nobody, a systemd user at 101).
for u in "$LEM_UID_CONTROL" "$LEM_UID_NGINX" "$LEM_UID_TURN"; do
  if who="$(getent passwd "$u")"; then
    echo "provision: uid $u belongs to a host account ($who); the containers use it to own their secrets. Remove or renumber that account first." >&2
    exit 1
  fi
done

step "packages"
export DEBIAN_FRONTEND=noninteractive
need_pkgs=()
for p in ca-certificates curl gnupg openssl nftables unattended-upgrades jq git; do
  dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed' || need_pkgs+=("$p")
done
if [ "${#need_pkgs[@]}" -gt 0 ]; then
  apt-get update -qq
  apt-get install -y -qq "${need_pkgs[@]}" >/dev/null
  changed "installed ${need_pkgs[*]}"
fi

step "Docker Engine (download.docker.com)"
# Ubuntu's own docker.io conflicts with docker-ce: refuse rather than
# replace a Docker someone else installed.
for p in docker.io docker-compose podman-docker; do
  if dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed'; then
    echo "provision: Ubuntu's $p is installed; it conflicts with Docker's docker-ce. Remove it (apt-get remove $p) and run this again." >&2
    exit 1
  fi
done
key=/etc/apt/keyrings/docker.asc
want_fpr=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
if [ ! -s "$key" ]; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o "$key.new"
  fpr="$(gpg --show-keys --with-colons "$key.new" | awk -F: '$1 == "fpr" {print $10; exit}')"
  [ "$fpr" = "$want_fpr" ] || { rm -f "$key.new"; echo "provision: Docker's key has fingerprint $fpr, not $want_fpr" >&2; exit 1; }
  mv "$key.new" "$key"
  chmod 0644 "$key"
  changed "$key"
fi
src=/etc/apt/sources.list.d/docker.sources
want_src="Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${UBUNTU_CODENAME:-$VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: $key"
if [ "$(cat "$src" 2>/dev/null)" != "$want_src" ]; then
  printf '%s\n' "$want_src" >"$src"
  changed "$src"
  apt-get update -qq
fi
docker_pkgs=()
for p in docker-ce docker-ce-cli containerd.io docker-compose-plugin; do
  dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed' || docker_pkgs+=("$p")
done
if [ "${#docker_pkgs[@]}" -gt 0 ]; then
  apt-get install -y -qq "${docker_pkgs[@]}" >/dev/null
  changed "installed ${docker_pkgs[*]}"
fi

step "Docker daemon (/etc/docker/daemon.json)"
# Someone else's daemon.json (a data-root, registry mirrors) is not
# overwritten: merge deploy/host/daemon.json's four settings into it by
# hand, or set LEM_FORCE_DAEMON_JSON=1 to replace it.
if [ -f /etc/docker/daemon.json ] && ! cmp -s "$BUNDLE/deploy/host/daemon.json" /etc/docker/daemon.json &&
  [ -z "${LEM_FORCE_DAEMON_JSON:-}" ]; then
  echo "provision: /etc/docker/daemon.json exists and differs from deploy/host/daemon.json: merge live-restore, log-driver, log-opts and no-new-privileges into it (or LEM_FORCE_DAEMON_JSON=1 to replace it), then run this again" >&2
  exit 1
fi
if install_file "$BUNDLE/deploy/host/daemon.json" /etc/docker/daemon.json 0644; then
  # live-restore can be turned on with a reload; the rest needs a restart,
  # which, before live-restore applied, would stop running containers: so
  # restart only while none runs (the first provisioning).
  if [ -z "$(docker ps -q)" ]; then systemctl restart docker; else systemctl reload docker; fi
fi
systemctl enable --now docker >/dev/null

step "unattended upgrades (no automatic reboot)"
install_file "$BUNDLE/deploy/host/52lem-unattended-upgrades" /etc/apt/apt.conf.d/52lem-unattended-upgrades 0644 || true
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true

step "memory trim (fwupd, multipathd, update-notifier-common)"
# No swap (ADR-0006), and the TURN host has 412 MB: fwupd (125 MB, 2026-11-30)
# and update-notifier-common's apt hook, apt-check (about 100 MB, 2026-12-01),
# each ran it out of memory, and the self-check timed out. A cloud instance
# needs none of them. snapd and amazon-ssm-agent stay (console access). An
# absent unit is masked all the same (a later install cannot start it), an
# absent package is skipped, and nothing here fails provisioning.
for u in fwupd-refresh.timer multipathd.socket fwupd-refresh.service fwupd.service multipathd.service; do
  [ "$(systemctl is-enabled "$u" 2>/dev/null)" = masked ] && continue
  systemctl disable --now "$u" >/dev/null 2>&1 || true
  if systemctl mask "$u" >/dev/null 2>&1; then changed "masked $u"; fi
done
if dpkg-query -W -f='${Status}' update-notifier-common 2>/dev/null | grep -q 'install ok installed'; then
  if apt-get purge -y -qq update-notifier-common >/dev/null 2>&1; then
    changed "purged update-notifier-common"
  else
    echo "    warning: could not purge update-notifier-common (apt busy?); run this again" >&2
  fi
fi

step "host firewall (nftables table inet lem_host)"
ext_if="$(ip -o route show default | awk '{for (i = 1; i < NF; i++) if ($i == "dev") {print $(i + 1); exit}}')"
[ -n "$ext_if" ] || { echo "provision: no default route" >&2; exit 1; }
tmp="$(mktemp)"
# Never Ubuntu's nftables.service: its /etc/nftables.conf starts with
# `flush ruleset`, which would wipe Docker's rules. Lem's table has its own
# unit. LEM_PRIVATE_DROP empty: the two drop rules (and their set) go.
drop="${LEM_PRIVATE_DROP:-}"
sed -e "s/@LEM_EXT_IF@/$ext_if/g" -e "s|@LEM_PRIVATE_DROP@|${drop// /, }|g" \
  -e "s/@LEM_UID_TURN@/$LEM_UID_TURN/g" "$BUNDLE/deploy/host/nftables.nft.template" >"$tmp"
if [ -z "$drop" ]; then sed -i '/@private_drop/d; /set private_drop/,/^\t}/d' "$tmp"; fi
nft -c -f "$tmp"
if install_file "$tmp" /etc/lem/nftables.nft 0644; then fw_changed=1; else fw_changed=0; fi
rm -f "$tmp"

if [ "$role" = turn ]; then
  step "the port floor (TURN instance only)"
  # coturn binds 443 on the host's network with no capability in effect:
  # this host lets any uid bind 443 and up (ADR-0006 R1.3). The CP gets no
  # sysctl (nginx's low ports are its own network namespace's).
  # And coturn's relay ports (min-port..max-port) kept out of the kernel's
  # ephemeral ports: the host firewall lets the relay reach this host's own
  # relay ports (relay to relay), so a host socket given one of them as its
  # ephemeral port would be reachable through the relay, and coturn's own
  # allocations would collide with it. coturn binds them explicitly, which a
  # reservation allows.
  relay_ports="$(sed -n 's/^min-port=//p' "$BUNDLE/deploy/coturn/turnserver.conf")-$(sed -n 's/^max-port=//p' "$BUNDLE/deploy/coturn/turnserver.conf")"
  [[ "$relay_ports" =~ ^[0-9]+-[0-9]+$ ]] || { echo "provision: no min-port/max-port in deploy/coturn/turnserver.conf" >&2; exit 1; }
  # Merged with what the host already reserves (the value is one list for
  # the whole host: a line of ours alone would drop an operator's own
  # reservation). An operator's own sysctl.d file that sets it after ours
  # (a name sorting after 60-lem-turn.conf) replaces this one at boot: it
  # must then hold the relay range itself (docs/operations/self-host.md).
  reserved="$(sysctl -n net.ipv4.ip_local_reserved_ports 2>/dev/null || true)"
  want_reserved="$(lem_reserved_ports_merge "$reserved" "$relay_ports")"
  covered=0
  [ "$want_reserved" != "${reserved// /}" ] || covered=1
  floor_tmp="$(mktemp)"
  printf '%s\n' "# Lem (deploy/host/provision.sh): coturn binds 443 with no effective capability (ADR-0006 R1.3)." \
    "net.ipv4.ip_unprivileged_port_start = 443" \
    "# coturn's relay ports ($relay_ports, deploy/coturn/turnserver.conf), never another socket's" \
    "# ephemeral port, merged with this host's own reservations." \
    "net.ipv4.ip_local_reserved_ports = $want_reserved" >"$floor_tmp"
  install_file "$floor_tmp" /etc/sysctl.d/60-lem-turn.conf 0644 || true
  rm -f "$floor_tmp"
  if [ "$(sysctl -n net.ipv4.ip_unprivileged_port_start)" != 443 ] || [ "$covered" = 0 ]; then
    sysctl -q -p /etc/sysctl.d/60-lem-turn.conf
    changed "net.ipv4.ip_unprivileged_port_start = 443, net.ipv4.ip_local_reserved_ports = $want_reserved (applied)"
  fi
fi

step "directories and the restore gate"
# The gate is opened, and this instance's id recorded, on the first
# provisioning only: later runs leave the gate as it is (closed mid-restore).
if [ ! -e /etc/lem/instance-id ]; then
  install -d -m 0755 /etc/lem /etc/lem/enabled
  lem_current_instance_id >/etc/lem/instance-id
  changed "the gate opened on instance $(cat /etc/lem/instance-id)"
elif [ "$(cat /etc/lem/instance-id)" != "$(lem_current_instance_id)" ]; then
  echo "provision: this disk was opened on instance $(cat /etc/lem/instance-id), and this is $(lem_current_instance_id): a restored snapshot; run deploy/bin/lem-restore (docs/operations/backup-restore.md), not this" >&2
  exit 1
fi
install -d -m 0755 /etc/lem /var/lib/lem
install -d -m 0711 /etc/lem/secrets
install -d -m 0700 /var/lib/lem/selfcheck
if [ "$role" = cp ]; then
  install -d -m 0755 /etc/lem/control
  install -d -m 0700 -o 10001 -g 10001 /etc/lem/secrets/control /var/lib/lem/control
  install -d -m 0700 -o 64101 -g 64101 /etc/lem/secrets/lego /var/lib/lem/lego
  # nginx (uid 64101) mounts the certificates directory only.
  install -d -m 0700 -o 64101 -g 64101 /var/lib/lem/lego/certificates
  # The admin dashboard's socket directory (ADR-0012 §2.1), the source of
  # lem-control's bind mount: created here, closed, if absent; lem-up sets
  # its owner and mode from LEM_ADMIN_DASHBOARD (never reset here, which
  # would undo lem-up's on a re-run).
  [ -d /var/lib/lem/admin ] || install -d -m 0700 -o 0 -g 0 /var/lib/lem/admin
else
  install -d -m 0700 -o 64534 -g 64534 /etc/lem/secrets/turn /var/lib/lem/lego /var/lib/lem/lego/certificates
fi

step "systemd units"
units=(lem-gate.service lem-nftables.service lem-stack.service lem-renew.service lem-renew.timer
  lem-selfcheck.service lem-selfcheck-failed.service lem-selfcheck.timer lem-maintenance.service lem-maintenance.timer)
reload=0
for u in "${units[@]}"; do
  install_file "$BUNDLE/deploy/host/systemd/$u" "/etc/systemd/system/$u" 0644 && reload=1
done
printf '[Timer]\nOnCalendar=\nOnCalendar=%s\n' "$LEM_MAINTENANCE_CALENDAR" >/tmp/lem-calendar.conf
install_file /tmp/lem-calendar.conf /etc/systemd/system/lem-maintenance.timer.d/calendar.conf 0644 && reload=1
rm -f /tmp/lem-calendar.conf
systemd-analyze calendar "$LEM_MAINTENANCE_CALENDAR" >/dev/null ||
  { echo "provision: LEM_MAINTENANCE_CALENDAR is not a systemd calendar value" >&2; exit 1; }
[ "$reload" = 0 ] || systemctl daemon-reload
systemctl enable --now lem-nftables.service >/dev/null
# A reload, never a restart: lem-stack.service requires lem-nftables, so a
# restart would restart the stack too (run lem-up), and this starts nothing.
# Whenever what is loaded is not what is installed, not only when the file
# changed: a run that failed after installing it, run again, loads it
# (review of #304, S3-22).
if [ "$fw_changed" = 1 ] || lem_nft_installed_differs /etc/lem/nftables.nft; then
  systemctl reload-or-restart lem-nftables.service
fi
systemctl enable lem-gate.service lem-stack.service >/dev/null
systemctl enable --now lem-renew.timer lem-selfcheck.timer lem-maintenance.timer >/dev/null
# The staging instance deploys main by itself (docs/operations/staging.md):
# its timer only where lem.env says LEM_STAGING=on AND the staging marker,
# made by hand on that host only, is root's and names LEM_APP_HOST; taken
# away anywhere else (lem-staging-pull refuses to run there anyway).
staging_marker=/etc/lem/staging-instance
staging_marked=0
if [ -f "$staging_marker" ] && [ ! -L "$staging_marker" ] && [ "$(stat -c %u "$staging_marker")" = 0 ] &&
  [ "$(cat "$staging_marker")" = "$LEM_APP_HOST" ]; then
  staging_marked=1
fi
if [ "$role" = cp ] && [ "${LEM_STAGING:-off}" = on ] && [ "$staging_marked" = 0 ]; then
  echo "    lem.env says LEM_STAGING=on, but $staging_marker is not root's file naming $LEM_APP_HOST: lem-staging-pull is NOT enabled (docs/operations/staging.md)" >&2
fi
if [ "$role" = cp ] && [ "${LEM_STAGING:-off}" = on ] && [ "$staging_marked" = 1 ]; then
  reload=0
  for u in lem-staging-pull.service lem-staging-pull.timer; do
    install_file "$BUNDLE/deploy/host/systemd/$u" "/etc/systemd/system/$u" 0644 && reload=1
  done
  [ "$reload" = 0 ] || systemctl daemon-reload
  systemctl enable --now lem-staging-pull.timer >/dev/null
elif [ -e /etc/systemd/system/lem-staging-pull.timer ]; then
  systemctl disable --now lem-staging-pull.timer >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/lem-staging-pull.service /etc/systemd/system/lem-staging-pull.timer
  systemctl daemon-reload
  changed "removed lem-staging-pull (not the staging instance: LEM_STAGING=on and the marker are both needed)"
fi

step "what is still missing"
missing=0
check_secret() { # path owner
  if [ ! -f "$1" ]; then
    echo "    missing: $1 (mode 0600, owner $2): docs/operations/deploy.md, \"Secrets\""
    missing=1
  elif [ "$(stat -c '%a %u' "$1")" != "600 $2" ]; then
    echo "    wrong mode or owner: $1 is $(stat -c '%a %u' "$1"), want 600 $2"
    missing=1
  fi
}
if [ "$role" = cp ]; then
  check_secret /etc/lem/secrets/control/turn-secret 10001
  for p in $LEM_PROVIDERS; do check_secret "/etc/lem/secrets/control/$p-client-secret" 10001; done
  check_secret /etc/lem/secrets/lego/aws-credentials 64101
  if ! grep -qE '^LEM_CONTROL_IMAGE=.+' /etc/lem/lem.env; then
    echo "    missing: LEM_CONTROL_IMAGE in /etc/lem/lem.env (deploy/bin/lem-build-image, docs/operations/upgrade.md)"
    missing=1
  elif ! docker image inspect "$(sed -n 's/^LEM_CONTROL_IMAGE=//p' /etc/lem/lem.env)" >/dev/null 2>&1; then
    echo "    missing: the image LEM_CONTROL_IMAGE names is not loaded (docker load)"
    missing=1
  fi
  cert=/var/lib/lem/lego/certificates/cp.crt
else
  check_secret /etc/lem/secrets/turn/turn-secret 64534
  # The relay meter (ADR-0006 Appendix C): coturn's CLI password, and the
  # lem-control image it runs.
  if grep -qE '^LEM_TURN_ALLOWANCE=.+' /etc/lem/lem.env; then
    check_secret /etc/lem/secrets/turn/turn-cli-password 64534
    check_secret /etc/lem/secrets/turn/turn-meter-key 64534
    if ! grep -qE '^LEM_CONTROL_IMAGE=.+' /etc/lem/lem.env; then
      echo "    missing: LEM_CONTROL_IMAGE in /etc/lem/lem.env (the relay meter runs it; docs/operations/deploy.md)"
      missing=1
    elif ! docker image inspect "$(sed -n 's/^LEM_CONTROL_IMAGE=//p' /etc/lem/lem.env)" >/dev/null 2>&1; then
      echo "    missing: the image LEM_CONTROL_IMAGE names is not loaded (docker load)"
      missing=1
    fi
  fi
  if [ "$(sysctl -n net.ipv4.ip_unprivileged_port_start)" -gt 443 ]; then
    echo "    missing: net.ipv4.ip_unprivileged_port_start is $(sysctl -n net.ipv4.ip_unprivileged_port_start), not 443 (/etc/sysctl.d/60-lem-turn.conf): coturn cannot bind 443"
    missing=1
  fi
  cert=/var/lib/lem/lego/certificates/turn.crt
fi
if [ ! -s "$cert" ]; then
  echo "    no certificate yet: /opt/lem/deploy/bin/lem-renew (after the secrets; CAA first, docs/operations/lightsail.md)"
  missing=1
fi
if [ "$missing" = 0 ]; then
  echo "    nothing: start with /opt/lem/deploy/bin/lem-up (it also runs at boot)"
fi
