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
#      repository (key fingerprint checked), plus nftables, curl, openssl;
#   2. writes /etc/docker/daemon.json: live-restore (a docker-ce upgrade
#      keeps the containers), json-file log rotation, no-new-privileges;
#   3. configures unattended security upgrades (Ubuntu's and Docker's),
#      never rebooting by themselves;
#   4. installs Lem's nftables table (no new inbound from private ranges on
#      the external interface; no container reaches instance metadata);
#   5. makes the directories, owned by the uid of the one container that
#      reads each (/etc/lem/secrets/<reader>, /var/lib/lem/<service>) and
#      the restore gate /etc/lem/enabled;
#   6. installs and enables the systemd units: the firewall, the stack at
#      boot, lego twice a day, the self-check every 5 minutes, the weekly
#      maintenance window at LEM_MAINTENANCE_CALENDAR;
#   7. lists what is still missing (secrets, certificate, image), and
#      starts nothing until it is all there.
# No swap: ADR-0006 asks for none, and every container has a memory limit.
# No host sysctl: nginx's low ports are its own network namespace's, and
# coturn binds 443 with the one capability its image's binary carries.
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

step "packages"
export DEBIAN_FRONTEND=noninteractive
need_pkgs=()
for p in ca-certificates curl gnupg openssl nftables unattended-upgrades; do
  dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed' || need_pkgs+=("$p")
done
if [ "${#need_pkgs[@]}" -gt 0 ]; then
  apt-get update -qq
  apt-get install -y -qq "${need_pkgs[@]}" >/dev/null
  changed "installed ${need_pkgs[*]}"
fi

step "Docker Engine (download.docker.com)"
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

step "host firewall (nftables table inet lem_host)"
ext_if="$(ip -o route show default | awk '{for (i = 1; i < NF; i++) if ($i == "dev") {print $(i + 1); exit}}')"
[ -n "$ext_if" ] || { echo "provision: no default route" >&2; exit 1; }
tmp="$(mktemp)"
sed "s/@LEM_EXT_IF@/$ext_if/g" "$BUNDLE/deploy/host/nftables.nft.template" >"$tmp"
nft -c -f "$tmp"
if install_file "$tmp" /etc/lem/nftables.nft 0644; then fw_changed=1; else fw_changed=0; fi
rm -f "$tmp"

step "directories"
install -d -m 0755 /etc/lem /etc/lem/enabled /var/lib/lem
install -d -m 0711 /etc/lem/secrets
install -d -m 0700 /var/lib/lem/selfcheck
if [ "$role" = cp ]; then
  install -d -m 0755 /etc/lem/control
  install -d -m 0700 -o 10001 -g 10001 /etc/lem/secrets/control /var/lib/lem/control
  install -d -m 0700 -o 101 -g 101 /etc/lem/secrets/lego /var/lib/lem/lego
  # nginx (uid 101) mounts the certificates directory only.
  install -d -m 0700 -o 101 -g 101 /var/lib/lem/lego/certificates
else
  install -d -m 0700 -o 65534 -g 65534 /etc/lem/secrets/turn /var/lib/lem/lego /var/lib/lem/lego/certificates
fi

step "systemd units"
units=(lem-nftables.service lem-stack.service lem-renew.service lem-renew.timer
  lem-selfcheck.service lem-selfcheck.timer lem-maintenance.service lem-maintenance.timer)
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
[ "$fw_changed" = 0 ] || systemctl restart lem-nftables.service
systemctl enable lem-stack.service >/dev/null
systemctl enable --now lem-renew.timer lem-selfcheck.timer lem-maintenance.timer >/dev/null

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
  check_secret /etc/lem/secrets/lego/aws-credentials 101
  if ! grep -qE '^LEM_CONTROL_IMAGE=.+' /etc/lem/lem.env; then
    echo "    missing: LEM_CONTROL_IMAGE in /etc/lem/lem.env (deploy/bin/lem-build-image, docs/operations/upgrade.md)"
    missing=1
  elif ! docker image inspect "$(sed -n 's/^LEM_CONTROL_IMAGE=//p' /etc/lem/lem.env)" >/dev/null 2>&1; then
    echo "    missing: the image LEM_CONTROL_IMAGE names is not loaded (docker load)"
    missing=1
  fi
  cert=/var/lib/lem/lego/certificates/cp.crt
else
  check_secret /etc/lem/secrets/turn/turn-secret 65534
  cert=/var/lib/lem/lego/certificates/turn.crt
fi
if [ ! -s "$cert" ]; then
  echo "    no certificate yet: /opt/lem/deploy/bin/lem-renew (after the secrets; CAA first, docs/operations/lightsail.md)"
  missing=1
fi
if [ "$missing" = 0 ]; then
  echo "    nothing: start with /opt/lem/deploy/bin/lem-up (it also runs at boot)"
fi
