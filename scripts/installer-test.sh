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
# containers, never --privileged, no network, no bind mount, /tmp mounted
# noexec. Every installer run happens inside, as a throwaway user, through
# lem-installer-test-entry, which carries the guard (e2e/installer/
# entry.sh); the cases are e2e/installer/cases.sh.
#
# Two phases, each first running G-1 (the entry point without the marker,
# with a forged marker, as a non-root user, with /home a mount, and in the
# wrong mode for its PID 1 must refuse, and create no user):
#   bootstrap   PID 1 is the image's lem-installer-test-init, not systemd:
#               install.sh's own cases (R-01 to R-07 and the rest of
#               cases.sh's bootstrap section), with a stub systemctl that
#               answers only `--user is-system-running`. Runs wherever
#               Docker runs (review installer-release-1, M-2).
#   lifecycle   systemd as PID 1: install, update, rollback, uninstall,
#               and the upgrade from v0.1.3 (cases.sh legacy).
#
#   scripts/installer-test.sh [DISTRO...]                  # both phases
#   scripts/installer-test.sh --bootstrap-only [DISTRO...] # the first only
#   scripts/installer-test.sh --shipped DIR [DISTRO...]    # R-10: a downloaded
#       release, its own install.sh (pinning the production key), through
#       install.sh's verification and hand-over, in bootstrap mode
#
# DISTRO: debian12, ubuntu2204, alma9 (default: all three, in parallel).
#
# Images: lem-installer-test:local-<checkout id>-<distro>, labelled
# org.lem.harness=installer-test and org.lem.checkout (scripts/e2e-clean.sh
# --mine removes them). Containers: lem-installer-test-<id>-<distro>-*,
# removed on exit. Output: LEM_INSTALLER_OUT (default e2e/installer/out/,
# gitignored), one log per distribution and phase, with the container's
# journal when a lifecycle case failed.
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
phases=(bootstrap lifecycle)
SHIPPED=""
case "${1:-}" in
  --bootstrap-only)
    phases=(bootstrap)
    shift
    ;;
  --shipped)
    if [ $# -lt 2 ] || [ ! -f "$2/lem-release.txt" ] || [ ! -f "$2/install.sh" ]; then
      echo "installer-test: --shipped DIR: a directory holding a downloaded release (lem-release.txt, install.sh, ...)" >&2
      exit 2
    fi
    SHIPPED="$(realpath "$2")"
    phases=(shipped)
    shift 2
    ;;
esac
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
# The container: its own /run and a noexec /tmp, no network, in a private
# cgroup namespace (cgroup v2), for systemd as PID 1 in the lifecycle phase.
# Never --privileged. --tty: systemd writes its boot messages to the
# console, so `docker logs` has them when it does not come up.
RUNOPTS=(--tty --network none --cgroupns=private --tmpfs /run:rw,nosuid,nodev,mode=755 --tmpfs /run/lock
  --tmpfs /tmp:rw,noexec,nosuid,nodev,mode=1777 --stop-signal SIGRTMIN+3)
# systemd as PID 1 needs to write its own cgroup subtree (it creates
# /init.scope; systemd.io/CONTAINER_INTERFACE). Docker mounts cgroup2
# read-only in a container without CAP_SYS_ADMIN; --security-opt
# writable-cgroups=true mounts the container's own cgroup namespace
# (private, above) read-write, and adds no capability. Lifecycle only: the
# bootstrap phase runs no systemd and keeps the read-only mount.
SYSTEMD_OPTS=(--security-opt writable-cgroups=true)

# diagnose: what a failed boot needs to be understood, in one run.
diagnose() {
  echo "installer-test: diagnostics:" >&2
  echo "  docker server: $(docker version --format '{{.Server.Version}}' 2>&1)" >&2
  echo "  docker info: cgroup driver $(docker info --format '{{.CgroupDriver}}' 2>&1), cgroup version $(docker info --format '{{.CgroupVersion}}' 2>&1), security options $(docker info --format '{{.SecurityOptions}}' 2>&1)" >&2
  echo "  host /sys/fs/cgroup: $(stat -fc %T /sys/fs/cgroup 2>&1)" >&2
  echo "  kernel: $(uname -r)" >&2
}

# cgroup_writable IMAGE: a probe container with the lifecycle options
# (nothing booted) and the cgroup2 mount options it sees. Fails, with the
# reason and the diagnostics, unless /sys/fs/cgroup is cgroup2 mounted rw:
# systemd as PID 1 cannot boot otherwise, and the run fails closed here
# instead of waiting for a boot that cannot happen.
cgroup_writable() {
  local line
  if ! line="$(docker run --rm "${LABELS[@]}" "${RUNOPTS[@]}" "${SYSTEMD_OPTS[@]}" --entrypoint /bin/sh "$1" -c \
    'awk '\''$5 == "/sys/fs/cgroup" {print $(NF-2), $6}'\'' /proc/self/mountinfo' 2>&1)"; then
    echo "installer-test: this Docker refuses the lifecycle container's options (${SYSTEMD_OPTS[*]}): $line" >&2
    echo "installer-test: systemd as PID 1 needs a writable cgroup2 subtree; Docker's --security-opt writable-cgroups=true gives one without a capability" >&2
    diagnose
    return 1
  fi
  echo "==> the lifecycle container's /sys/fs/cgroup: $line"
  case "$line" in
    "cgroup2 rw,"* | "cgroup2 rw") return 0 ;;
  esac
  echo "installer-test: /sys/fs/cgroup in the lifecycle container is not cgroup2 mounted read-write ($line): systemd as PID 1 cannot create its scope" >&2
  diagnose
  return 1
}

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

# boot_init NAME IMAGE [docker run options...]: start the container with
# lem-installer-test-init as PID 1 (bootstrap mode): no systemd.
boot_init() {
  local name="$1" image="$2"
  shift 2
  containers+=("$name")
  docker run -d --name "$name" "${LABELS[@]}" "${RUNOPTS[@]}" "$@" \
    --entrypoint /usr/local/sbin/lem-installer-test-init "$image" >/dev/null
}

# boot NAME IMAGE [docker run options...]: start the container and wait for
# systemd to come up (running or degraded).
boot() {
  local name="$1" image="$2" state=""
  shift 2
  containers+=("$name")
  docker run -d --name "$name" "${LABELS[@]}" "${RUNOPTS[@]}" "${SYSTEMD_OPTS[@]}" "$@" "$image" >/dev/null || return 1
  for _ in $(seq 1 120); do
    state="$(docker exec "$name" systemctl is-system-running 2>/dev/null || true)"
    case "$state" in running | degraded) return 0 ;; esac
    # PID 1 gone: no point waiting out the minute.
    [ "$(docker inspect --format '{{.State.Running}}' "$name" 2>/dev/null)" = true ] || break
    sleep 0.5
  done
  echo "installer-test: $name: systemd did not come up (state: ${state:-none})" >&2
  docker logs "$name" 2>&1 | tail -n 20 >&2
  if docker logs "$name" 2>&1 | grep -q 'Too many open files'; then
    echo "installer-test: systemd ran out of inotify instances: the host's fs.inotify.max_user_instances (for root) is exhausted by other containers" >&2
  fi
  if docker logs "$name" 2>&1 | grep -q 'Read-only file system'; then
    echo "installer-test: systemd found its cgroup read-only: this Docker did not honour --security-opt writable-cgroups=true" >&2
  fi
  diagnose
  return 1
}
users_of() { docker exec "$1" sh -c 'getent passwd | grep -c "^lemt" || true'; }

# ---- G-1: the guard refuses, and creates no user -------------------------------------------
g=0
d0="${distros[0]}"
g1fail() {
  g=1
  echo "FAIL G-1 ($1): $2" >&2
}
# g1 PHASE: G-1 against the entry in that phase's mode.
g1() {
  local phase="$1" c out bootf=boot_init
  local mode=(--bootstrap-only)
  if [ "$phase" = lifecycle ]; then
    bootf=boot
    mode=()
  fi
  c="lem-installer-test-$LEM_CHECKOUT_ID-$d0-g1-$phase"
  "$bootf" "$c" "${IMAGE_IDS[$d0]}" || { g1fail "$phase" "the container did not start"; return 0; }
  docker exec "$c" rm -f /etc/lem-installer-test
  if out="$(docker exec "$c" lem-installer-test-entry "${mode[@]}" 2>&1)"; then
    g1fail "$phase" "no marker: the entry ran"
  elif ! grep -q 'no root-owned marker' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then
    g1fail "$phase" "no marker: [$out]"
  else
    echo "ok   G-1 ($phase): without the marker the entry refuses, and creates no user"
  fi
  docker exec "$c" sh -c 'echo forged >/etc/lem-installer-test; chmod 666 /etc/lem-installer-test'
  if out="$(docker exec "$c" lem-installer-test-entry "${mode[@]}" 2>&1)" || ! grep -q 'no root-owned marker' <<<"$out"; then
    g1fail "$phase" "a world-writable marker: [$out]"
  else
    echo "ok   G-1 ($phase): a marker anyone could write does not count"
  fi
  docker exec "$c" sh -c 'echo x >/etc/lem-installer-test; chmod 644 /etc/lem-installer-test'
  if out="$(docker exec --user 1000:1000 "$c" lem-installer-test-entry "${mode[@]}" 2>&1)" || ! grep -q 'run as root' <<<"$out"; then
    g1fail "$phase" "as a non-root user: [$out]"
  else
    echo "ok   G-1 ($phase): as a non-root user the entry refuses"
  fi
  # The other mode's PID 1: the full entry refuses where PID 1 is not
  # systemd, the bootstrap entry where it is not lem-installer-test-init.
  if [ "$phase" = lifecycle ]; then
    if out="$(docker exec "$c" lem-installer-test-entry --bootstrap-only 2>&1)" ||
      ! grep -q 'PID 1 is not lem-installer-test-init' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then
      g1fail "$phase" "--bootstrap-only where PID 1 is systemd: [$out]"
    else
      echo "ok   G-1 ($phase): --bootstrap-only refuses where PID 1 is systemd"
    fi
  else
    if out="$(docker exec "$c" lem-installer-test-entry 2>&1)" ||
      ! grep -q 'PID 1 is not systemd' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then
      g1fail "$phase" "the full entry without systemd: [$out]"
    else
      echo "ok   G-1 ($phase): the full entry refuses where PID 1 is not systemd"
    fi
  fi
  docker rm -f "$c" >/dev/null
  c="lem-installer-test-$LEM_CHECKOUT_ID-$d0-g1m-$phase"
  "$bootf" "$c" "${IMAGE_IDS[$d0]}" --tmpfs /home || { g1fail "$phase" "the container did not start"; return 0; }
  if out="$(docker exec "$c" lem-installer-test-entry "${mode[@]}" 2>&1)" ||
    ! grep -q '/home is a mount point' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then
    g1fail "$phase" "/home a mount: [$out]"
  else
    echo "ok   G-1 ($phase): with /home mounted from outside the entry refuses, and creates no user"
  fi
  docker rm -f "$c" >/dev/null
}

# ---- the cases: one container per distribution and phase, in parallel ---------------------------
run_distro() {
  local phase="$1" d="$2" c="lem-installer-test-$LEM_CHECKOUT_ID-$2-$1" log="$OUT/$2-$1.log" rc=0
  {
    echo "==> $d, $phase (${BASES[$d]})"
    case "$phase" in
      bootstrap)
        boot_init "$c" "${IMAGE_IDS[$d]}" || return 1
        docker exec "$c" lem-installer-test-entry --bootstrap-only || rc=$?
        ;;
      shipped)
        boot_init "$c" "${IMAGE_IDS[$d]}" || return 1
        # Into the container by a tar stream (no bind mount).
        docker exec "$c" mkdir -p /srv/releases/shipped
        tar -C "$SHIPPED" -cf - . | docker exec -i "$c" tar -C /srv/releases/shipped -xf - || return 1
        docker exec "$c" chmod -R a+rX /srv/releases/shipped
        docker exec "$c" lem-installer-test-entry --shipped || rc=$?
        ;;
      lifecycle)
        boot "$c" "${IMAGE_IDS[$d]}" || return 1
        docker exec "$c" lem-installer-test-entry lifecycle legacy || rc=$?
        if [ "$rc" != 0 ]; then
          echo "==> $d: the container's journal (last 200 lines)"
          docker exec "$c" journalctl --no-pager -n 200 2>&1 || true
        fi
        ;;
    esac
    return "$rc"
  } >"$log" 2>&1
}

rc=0
for phase in "${phases[@]}"; do
  if [ "$phase" = lifecycle ] && ! cgroup_writable "${IMAGE_IDS[$d0]}"; then
    echo "FAIL lifecycle: this host cannot give systemd a writable cgroup; nothing of the lifecycle phase ran" >&2
    rc=1
    continue
  fi
  [ "$phase" = shipped ] || g1 "$phase"
  pids=()
  for d in "${distros[@]}"; do
    containers+=("lem-installer-test-$LEM_CHECKOUT_ID-$d-$phase")
    run_distro "$phase" "$d" &
    pids+=("$!")
  done
  for i in "${!distros[@]}"; do
    d="${distros[$i]}"
    if wait "${pids[$i]}"; then
      echo "==> $d, $phase: $(grep -E '^installer-test:' "$OUT/$d-$phase.log" | tail -n 1)"
    else
      rc=1
      echo "==> $d, $phase FAILED ($OUT/$d-$phase.log):" >&2
      grep -E '^(FAIL|installer-test|lem-installer-test-entry)' "$OUT/$d-$phase.log" >&2 || tail -n 20 "$OUT/$d-$phase.log" >&2
      # The whole log in the job's output too (a CI log is all a reader may
      # have): the cases, each failure's output, and the diagnostics.
      echo "==> $d, $phase: the full log" >&2
      sed "s/^/  [$d] /" "$OUT/$d-$phase.log" | tail -n 1500 >&2
    fi
  done
done
[ "$g" = 0 ] || rc=1
exit "$rc"
