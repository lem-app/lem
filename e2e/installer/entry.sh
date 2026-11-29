#!/bin/bash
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
# lem-installer-test-entry: the ONLY way installer runs happen (ADR-0005
# §11.1). It carries the guard, creates a throwaway user, and runs the
# cases (cases.sh) as that user, never as the invoking UID. It is started
# by scripts/installer-test.sh with `docker exec` in the purpose-built
# image (docker/installer-test.Dockerfile), never on a host.
#
#   lem-installer-test-entry [CASE...]            systemd is PID 1: every case
#   lem-installer-test-entry --bootstrap-only     no systemd: install.sh's cases only
#
# It refuses, before creating any user, unless ALL hold:
#   1. it runs as root, inside the purpose-built image: the root-owned
#      mode-0644 marker /etc/lem-installer-test written at image build, and
#      PID 1 of this PID namespace is systemd (the full run) or the image's
#      own lem-installer-test-init (--bootstrap-only), which no host runs;
#   2. the container is not privileged: no CAP_SYS_ADMIN in the bounding
#      set (a --privileged container, or a host, has it);
#   3. the home it will create, and every parent of it, is not a mount
#      point (a bind mount or volume from outside: /proc/self/mountinfo).
# The guard stops accidents, not a deliberate operator. G-1 (scripts/
# installer-test.sh) runs it without the marker, with a mounted /home, as
# a non-root user and with the wrong PID 1, and checks that it refuses and
# creates no user.
#
# --bootstrap-only (review installer-release-1, M-2): install.sh's own
# controls (R-01 to R-07, the preconditions, the wget and minisign paths)
# need no user manager, only `systemctl --user is-system-running` to answer
# before anything is downloaded. In this mode, after the guard, the entry
# puts a stub systemctl that answers exactly that (and nothing else) first
# on PATH, starts the release server itself, and runs cases.sh bootstrap.
# ---------------------------------------------------------------------------

set -uo pipefail

refuse() {
  echo "lem-installer-test-entry: REFUSED: $*" >&2
  exit 3
}

mode=full
section=bootstrap
case "${1:-}" in
  --bootstrap-only | --shipped)
    # --shipped (R-10): the bootstrap mode, with a downloaded release in
    # /srv/releases/shipped/ (scripts/installer-test.sh --shipped DIR).
    mode=bootstrap
    [ "$1" = --shipped ] && section=shipped
    shift
    [ $# = 0 ] || refuse "--bootstrap-only and --shipped take no cases"
    ;;
esac

# ---- 1. root, in the purpose-built image ------------------------------------------
[ "$(id -u)" = 0 ] || refuse "run as root inside the installer test image (it creates the throwaway user itself)"
if [ ! -f /etc/lem-installer-test ] || [ -L /etc/lem-installer-test ] ||
  [ "$(stat -c '%u %a' /etc/lem-installer-test 2>/dev/null)" != "0 644" ]; then
  refuse "no root-owned marker /etc/lem-installer-test: this is not the purpose-built image"
fi
pid1="$(tr '\0' ' ' </proc/1/cmdline 2>/dev/null)"
if [ "$mode" = full ]; then
  [ "$(cat /proc/1/comm 2>/dev/null)" = systemd ] || refuse "PID 1 is not systemd: not the installer test container"
else
  [ "$pid1" = "/bin/sh /usr/local/sbin/lem-installer-test-init " ] ||
    refuse "--bootstrap-only: PID 1 is not lem-installer-test-init (it is: ${pid1:-unknown}): not the installer test container"
fi

# ---- 2. not privileged ----------------------------------------------------------------
bnd="$(awk '/^CapBnd:/ {print $2}' /proc/self/status)"
if [ -z "$bnd" ] || [ $((0x$bnd >> 21 & 1)) = 1 ]; then
  refuse "CAP_SYS_ADMIN is in the bounding set: a privileged container or a host (local containers are never --privileged)"
fi

# ---- 3. the home is not mounted from outside ------------------------------------------
BASE_HOME=/home
user="lemt$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
home="$BASE_HOME/$user"
mounts="$(awk '{print $5}' /proc/self/mountinfo)" || refuse "cannot read /proc/self/mountinfo"
p="$home"
while [ "$p" != / ]; do
  if grep -qxF -- "$p" <<<"$mounts"; then
    refuse "$p is a mount point (a bind mount or volume from outside?): the throwaway home must live in the image"
  fi
  p="$(dirname "$p")"
done

# ---- the system under test --------------------------------------------------------------
if [ "$mode" = full ]; then
  systemctl is-system-running --wait >/dev/null 2>&1 || true
  state="$(systemctl is-system-running 2>/dev/null)"
  case "$state" in running | degraded) ;; *) refuse "systemd is not up (state: $state)" ;; esac
else
  # The stub: install.sh asks `systemctl --user is-system-running` before it
  # downloads; nothing else may be answered. /usr/local/bin comes before
  # /usr/bin on every login PATH of the floor's distributions.
  printf '#!/bin/sh\n[ "$*" = "--user is-system-running" ] && { echo running; exit 0; }\necho "stub systemctl (bootstrap-only): $*" >&2\nexit 1\n' \
    >/usr/local/bin/systemctl
  chmod 0755 /usr/local/bin/systemctl
  /usr/local/bin/lem-installer-fixture serve -root /srv/releases -addr 127.0.0.1:8443 \
    -cert /etc/lem-installer-test.tls/server.crt -key /etc/lem-installer-test.tls/server.key \
    -http 127.0.0.1:8080 -log /var/log/lem-release-server.log </dev/null >/dev/null 2>&1 &
fi
useradd --create-home --home-dir "$home" --shell /bin/bash --user-group "$user" || refuse "useradd failed"
echo "==> throwaway user $user (uid $(id -u "$user")), home $home, on $(. /etc/os-release && echo "$PRETTY_NAME") ($mode)"
export LEM_T_USER="$user" LEM_T_HOME="$home"
if [ "$mode" = bootstrap ]; then
  export LEM_T_BOOTSTRAP_ONLY=1
  exec bash /usr/local/share/lem-installer-test/cases.sh "$section"
fi
exec bash /usr/local/share/lem-installer-test/cases.sh "$@"
