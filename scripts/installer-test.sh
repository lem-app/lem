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
# The installer against a real systemd --user (ADR-0005 §11), on the
# distribution floor: Debian 12, Ubuntu 22.04, AlmaLinux 9 (RHEL 9
# family). The host-side launcher: it never runs as root, only builds the
# purpose-built image (docker/installer-test.Dockerfile) and starts its
# container, with systemd as PID 1, never --privileged, no network, no
# bind mount, /tmp mounted noexec. Every installer run happens inside, as
# a throwaway user, through lem-installer-test-entry, which carries the
# guard (e2e/installer/entry.sh); the cases are e2e/installer/cases.sh.
#
# First, G-1: the entry point run without the marker, with /home a mount,
# and as a non-root user must refuse, and create no user.
#
#   scripts/installer-test.sh                 # every distribution, in parallel
#   scripts/installer-test.sh debian12        # one (debian12, ubuntu2204, alma9)
#
# Images: lem-installer-test:local-<checkout id>-<distro>, labelled
# org.lem.harness=installer-test and org.lem.checkout (scripts/e2e-clean.sh
# --mine removes them). Containers: lem-installer-test-<id>-<distro>-*,
# removed on exit. Output: LEM_INSTALLER_OUT (default
# e2e/installer/out/, gitignored), one log per distribution with the
# container's journal when a case failed.
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

[ "$(id -u)" != 0 ] || { echo "installer-test: the launcher never runs as root" >&2; exit 2; }

declare -A BASES=(
  [debian12]="debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e"
  [ubuntu2204]="ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb"
  [alma9]="almalinux:9@sha256:02df05719ef287ebd0df0a1eedb9172a00bd70703aed7b25660e426b8e0d6047"
)
distros=("$@")
[ "${#distros[@]}" -gt 0 ] || distros=(debian12 ubuntu2204 alma9)
for d in "${distros[@]}"; do
  [ -n "${BASES[$d]:-}" ] || { echo "installer-test: unknown distribution $d (debian12, ubuntu2204, alma9)" >&2; exit 2; }
done

avail="$(df -Pk / | awk 'NR == 2 {print int($4 / 1048576)}')"
[ "${avail:-0}" -ge 10 ] || { echo "installer-test: only ${avail} GB free on /" >&2; exit 1; }
OUT="$(lem_fresh_out "${LEM_INSTALLER_OUT:-$REPO_ROOT/e2e/installer/out}" "$REPO_ROOT/e2e/installer/out")"

lem_builder
containers=()
cleanup() {
  local c
  for c in "${containers[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  lem_checkout_footprint
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

LABELS=(--label "$LEM_LABEL=installer-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT")
# The container: systemd as PID 1 in a private cgroup namespace (cgroup v2),
# its own /run and a noexec /tmp, no network. Never --privileged. --tty:
# systemd writes its boot messages to the console, so `docker logs` has them
# when it does not come up.
RUNOPTS=(--tty --network none --cgroupns=private --tmpfs /run:rw,nosuid,nodev,mode=755 --tmpfs /run/lock
  --tmpfs /tmp:rw,noexec,nosuid,nodev,mode=1777 --stop-signal SIGRTMIN+3)

declare -A IMAGE_IDS
for d in "${distros[@]}"; do
  iid="$(mktemp)"
  echo "==> building lem-installer-test:local-$LEM_CHECKOUT_ID-$d"
  docker buildx build --builder "$LEM_BUILDER" --load --progress "${LEM_BUILD_PROGRESS:-quiet}" \
    "${LABELS[@]}" --build-arg "BASE=${BASES[$d]}" --iidfile "$iid" \
    --file docker/installer-test.Dockerfile --tag "lem-installer-test:local-$LEM_CHECKOUT_ID-$d" . >/dev/null
  IMAGE_IDS[$d]="$(cat "$iid")"
  rm -f "$iid"
done
lem_after_build

# boot NAME IMAGE [docker run options...]: start the container and wait for
# systemd to come up (running or degraded).
boot() {
  local name="$1" image="$2" state=""
  shift 2
  containers+=("$name")
  docker run -d --name "$name" "${LABELS[@]}" "${RUNOPTS[@]}" "$@" "$image" >/dev/null
  for _ in $(seq 1 120); do
    state="$(docker exec "$name" systemctl is-system-running 2>/dev/null || true)"
    case "$state" in running | degraded) return 0 ;; esac
    sleep 0.5
  done
  echo "installer-test: $name: systemd did not come up (state: ${state:-none})" >&2
  docker logs "$name" 2>&1 | tail -n 20 >&2
  if docker logs "$name" 2>&1 | grep -q 'Too many open files'; then
    echo "installer-test: systemd ran out of inotify instances: the host's fs.inotify.max_user_instances (for root) is exhausted by other containers" >&2
  fi
  return 1
}
users_of() { docker exec "$1" sh -c 'getent passwd | grep -c "^lemt" || true'; }

# ---- G-1: the guard refuses, and creates no user -------------------------------------------
g=0
d0="${distros[0]}"
c="lem-installer-test-$LEM_CHECKOUT_ID-$d0-g1"
boot "$c" "${IMAGE_IDS[$d0]}"
docker exec "$c" rm -f /etc/lem-installer-test
if out="$(docker exec "$c" lem-installer-test-entry 2>&1)"; then g=1; echo "FAIL G-1: no marker: the entry ran" >&2
elif ! grep -q 'no root-owned marker' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then g=1; echo "FAIL G-1: no marker: [$out]" >&2
else echo "ok   G-1: without the marker the entry refuses, and creates no user"; fi
docker exec "$c" sh -c 'echo forged >/etc/lem-installer-test; chmod 666 /etc/lem-installer-test'
if out="$(docker exec "$c" lem-installer-test-entry 2>&1)" || ! grep -q 'no root-owned marker' <<<"$out"; then
  g=1; echo "FAIL G-1: a world-writable marker: [$out]" >&2
else echo "ok   G-1: a marker anyone could write does not count"; fi
docker exec "$c" sh -c 'echo x >/etc/lem-installer-test; chmod 644 /etc/lem-installer-test'
if out="$(docker exec --user 1000:1000 "$c" lem-installer-test-entry 2>&1)" || ! grep -q 'run as root' <<<"$out"; then
  g=1; echo "FAIL G-1: as a non-root user: [$out]" >&2
else echo "ok   G-1: as a non-root user the entry refuses"; fi
docker rm -f "$c" >/dev/null
c="lem-installer-test-$LEM_CHECKOUT_ID-$d0-g1m"
boot "$c" "${IMAGE_IDS[$d0]}" --tmpfs /home
if out="$(docker exec "$c" lem-installer-test-entry 2>&1)" || ! grep -q '/home is a mount point' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then
  g=1; echo "FAIL G-1: /home a mount: [$out]" >&2
else echo "ok   G-1: with /home mounted from outside the entry refuses, and creates no user"; fi
docker rm -f "$c" >/dev/null

# ---- the cases, one container per distribution, in parallel ----------------------------------
run_distro() {
  local d="$1" c="lem-installer-test-$LEM_CHECKOUT_ID-$1" log="$OUT/$1.log" rc=0
  {
    echo "==> $d (${BASES[$d]})"
    boot "$c" "${IMAGE_IDS[$d]}" || return 1
    docker exec "$c" lem-installer-test-entry || rc=$?
    if [ "$rc" != 0 ]; then
      echo "==> $d: the container's journal (last 200 lines)"
      docker exec "$c" journalctl --no-pager -n 200 2>&1 || true
    fi
    return "$rc"
  } >"$log" 2>&1
}
pids=()
for d in "${distros[@]}"; do
  containers+=("lem-installer-test-$LEM_CHECKOUT_ID-$d")
  run_distro "$d" &
  pids+=("$!")
done
rc=0
for i in "${!distros[@]}"; do
  d="${distros[$i]}"
  if wait "${pids[$i]}"; then
    echo "==> $d: $(grep -E '^installer-test:' "$OUT/$d.log" | tail -n 1)"
  else
    rc=1
    echo "==> $d FAILED ($OUT/$d.log):" >&2
    grep -E '^(FAIL|installer-test|lem-installer-test-entry)' "$OUT/$d.log" >&2 || tail -n 20 "$OUT/$d.log" >&2
  fi
done
[ "$g" = 0 ] || rc=1
exit "$rc"
