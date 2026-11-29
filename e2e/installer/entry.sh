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
# It refuses, before creating any user, unless ALL hold:
#   1. it runs as root, inside the purpose-built image: the root-owned
#      marker /etc/lem-installer-test written at image build, and systemd
#      as PID 1 of this (container) PID namespace;
#   2. the container is not privileged: no CAP_SYS_ADMIN in the bounding
#      set (a --privileged container, or a host, has it);
#   3. the home it will create, and every parent of it, is not a mount
#      point (a bind mount or volume from outside: /proc/self/mountinfo).
# The guard stops accidents, not a deliberate operator. G-1 (scripts/
# installer-test.sh) runs it without the marker and with a mounted /home
# and checks that it refuses and creates no user.
#
#   lem-installer-test-entry [CASE...]    (default: every case)
# ---------------------------------------------------------------------------

set -uo pipefail

refuse() {
  echo "lem-installer-test-entry: REFUSED: $*" >&2
  exit 3
}

# ---- 1. root, in the purpose-built image ------------------------------------------
[ "$(id -u)" = 0 ] || refuse "run as root inside the installer test image (it creates the throwaway user itself)"
if [ ! -f /etc/lem-installer-test ] || [ -L /etc/lem-installer-test ] ||
  [ "$(stat -c '%u %a' /etc/lem-installer-test 2>/dev/null)" != "0 644" ]; then
  refuse "no root-owned marker /etc/lem-installer-test: this is not the purpose-built image"
fi
[ "$(cat /proc/1/comm 2>/dev/null)" = systemd ] || refuse "PID 1 is not systemd: not the installer test container"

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

# ---- the throwaway user -----------------------------------------------------------------
systemctl is-system-running --wait >/dev/null 2>&1 || true
state="$(systemctl is-system-running 2>/dev/null)"
case "$state" in running | degraded) ;; *) refuse "systemd is not up (state: $state)" ;; esac
useradd --create-home --home-dir "$home" --shell /bin/bash --user-group "$user" || refuse "useradd failed"
echo "==> throwaway user $user (uid $(id -u "$user")), home $home, on $(. /etc/os-release && echo "$PRETTY_NAME")"
export LEM_T_USER="$user" LEM_T_HOME="$home"
exec bash /usr/local/share/lem-installer-test/cases.sh "$@"
