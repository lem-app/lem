#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The installer against a real systemd --user on the distribution floor. This
# launcher never runs as root: every installer run happens inside a container
# (never --privileged, no network, no bind mount, /tmp noexec), as a throwaway
# user, through lem-installer-test-entry, which carries the guard
# (e2e/installer/entry.sh). Each phase first checks that the guard refuses.
#   bootstrap   PID 1 is lem-installer-test-init, not systemd; runs wherever Docker runs
#   lifecycle   systemd as PID 1: install, update, rollback, uninstall, upgrade, in
#               four sections (lifecycle, legacy, tmuxera, rc), each in a container of its own
#
# Every container of a run, each distribution's bootstrap and its four
# sections, runs at the same time, LEM_INSTALLER_PARALLEL (6) at most: they
# mostly wait on systemd and the installer's own timers, not on the CPU.
#
#   scripts/installer-test.sh [DISTRO...]                  # both phases
#   scripts/installer-test.sh --bootstrap-only [DISTRO...] # the first only
#   scripts/installer-test.sh --systemd-only [DISTRO...]   # the second only
#   scripts/installer-test.sh --shipped DIR [DISTRO...]    # a downloaded release, its own
#       install.sh (pinning the production key), in bootstrap mode
#
# DISTRO: debian12, ubuntu2204, alma9 (default: all three, in parallel).
# Output: LEM_INSTALLER_OUT (default e2e/installer/out/).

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
# The lifecycle phase's sections (e2e/installer/cases.sh): each starts its
# own login session, enrolls and installs from nothing, so each is whole in
# a fresh container and throwaway user.
SECTIONS=(lifecycle legacy tmuxera rc)
SHIPPED=""
PARALLEL="${LEM_INSTALLER_PARALLEL:-6}"
case "$PARALLEL" in '' | 0 | *[!0-9]*) echo "installer-test: LEM_INSTALLER_PARALLEL is a number of containers, 1 or more, not $PARALLEL" >&2; exit 2 ;; esac
case "${1:-}" in
  --bootstrap-only)
    phases=(bootstrap)
    shift
    ;;
  --systemd-only)
    phases=(lifecycle)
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

# A published release is checked against Docker Hub itself, with no cache between.
[ -z "$SHIPPED" ] || LEM_HUB_MIRROR=0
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
# --tty: systemd writes its boot messages to the console, so `docker logs`
# has them when it does not come up.
RUNOPTS=(--tty --network none --cgroupns=private --tmpfs /run:rw,nosuid,nodev,mode=755 --tmpfs /run/lock
  --tmpfs /tmp:rw,noexec,nosuid,nodev,mode=1777 --stop-signal SIGRTMIN+3)
# systemd as PID 1 writes its own cgroup subtree; Docker mounts cgroup2
# read-only without CAP_SYS_ADMIN. writable-cgroups mounts the container's
# private cgroup namespace read-write and adds no capability. Lifecycle only.
SYSTEMD_OPTS=(--security-opt writable-cgroups=true)

diagnose() {
  echo "installer-test: diagnostics:" >&2
  echo "  docker server: $(docker version --format '{{.Server.Version}}' 2>&1)" >&2
  echo "  docker info: cgroup driver $(docker info --format '{{.CgroupDriver}}' 2>&1), cgroup version $(docker info --format '{{.CgroupVersion}}' 2>&1), security options $(docker info --format '{{.SecurityOptions}}' 2>&1)" >&2
  echo "  host /sys/fs/cgroup: $(stat -fc %T /sys/fs/cgroup 2>&1)" >&2
  echo "  kernel: $(uname -r)" >&2
}

# cgroup_writable IMAGE fails closed unless /sys/fs/cgroup is cgroup2 mounted
# rw, instead of waiting for a boot that cannot happen.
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
  lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --progress "${LEM_BUILD_PROGRESS:-quiet}" \
    "${LABELS[@]}" --build-arg "BASE=${BASES[$d]}" --iidfile "$iid" \
    --file docker/installer-test.Dockerfile --tag "lem-installer-test:local-$LEM_CHECKOUT_ID-$d" . >/dev/null
  IMAGE_IDS[$d]="$(cat "$iid")"
  rm -f "$iid"
done
lem_after_build

boot_init() {
  local name="$1" image="$2"
  shift 2
  containers+=("$name")
  docker run -d --name "$name" "${LABELS[@]}" "${RUNOPTS[@]}" "$@" \
    --entrypoint /usr/local/sbin/lem-installer-test-init "$image" >/dev/null
}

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

g=0
d0="${distros[0]}"
g1fail() {
  g=1
  echo "FAIL guard ($1): $2" >&2
}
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
    echo "ok   guard ($phase): without the marker the entry refuses, and creates no user"
  fi
  docker exec "$c" sh -c 'echo forged >/etc/lem-installer-test; chmod 666 /etc/lem-installer-test'
  if out="$(docker exec "$c" lem-installer-test-entry "${mode[@]}" 2>&1)" || ! grep -q 'no root-owned marker' <<<"$out"; then
    g1fail "$phase" "a world-writable marker: [$out]"
  else
    echo "ok   guard ($phase): a marker anyone could write does not count"
  fi
  docker exec "$c" sh -c 'echo x >/etc/lem-installer-test; chmod 644 /etc/lem-installer-test'
  if out="$(docker exec --user 1000:1000 "$c" lem-installer-test-entry "${mode[@]}" 2>&1)" || ! grep -q 'run as root' <<<"$out"; then
    g1fail "$phase" "as a non-root user: [$out]"
  else
    echo "ok   guard ($phase): as a non-root user the entry refuses"
  fi
  # The other mode's PID 1: the full entry refuses where PID 1 is not
  # systemd, the bootstrap entry where it is not lem-installer-test-init.
  if [ "$phase" = lifecycle ]; then
    if out="$(docker exec "$c" lem-installer-test-entry --bootstrap-only 2>&1)" ||
      ! grep -q 'PID 1 is not lem-installer-test-init' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then
      g1fail "$phase" "--bootstrap-only where PID 1 is systemd: [$out]"
    else
      echo "ok   guard ($phase): --bootstrap-only refuses where PID 1 is systemd"
    fi
  else
    if out="$(docker exec "$c" lem-installer-test-entry 2>&1)" ||
      ! grep -q 'PID 1 is not systemd' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then
      g1fail "$phase" "the full entry without systemd: [$out]"
    else
      echo "ok   guard ($phase): the full entry refuses where PID 1 is not systemd"
    fi
  fi
  docker rm -f "$c" >/dev/null
  c="lem-installer-test-$LEM_CHECKOUT_ID-$d0-g1m-$phase"
  "$bootf" "$c" "${IMAGE_IDS[$d0]}" --tmpfs /home || { g1fail "$phase" "the container did not start"; return 0; }
  if out="$(docker exec "$c" lem-installer-test-entry "${mode[@]}" 2>&1)" ||
    ! grep -q '/home is a mount point' <<<"$out" || [ "$(users_of "$c")" != 0 ]; then
    g1fail "$phase" "/home a mount: [$out]"
  else
    echo "ok   guard ($phase): with /home mounted from outside the entry refuses, and creates no user"
  fi
  docker rm -f "$c" >/dev/null
}

run_unit() { # phase distro section: one container, its log, and its status in a file
  local phase="$1" d="$2" sec="$3" c="lem-installer-test-$LEM_CHECKOUT_ID-$2-$3" log="$OUT/$2-$3.log" rc=0
  {
    echo "==> $d, $sec (${BASES[$d]})"
    case "$phase" in
      bootstrap)
        boot_init "$c" "${IMAGE_IDS[$d]}" || rc=1
        [ "$rc" != 0 ] || docker exec "$c" lem-installer-test-entry --bootstrap-only || rc=$?
        ;;
      shipped)
        boot_init "$c" "${IMAGE_IDS[$d]}" || rc=1
        if [ "$rc" = 0 ]; then
          docker exec "$c" mkdir -p /srv/releases/shipped
          tar -C "$SHIPPED" -cf - . | docker exec -i "$c" tar -C /srv/releases/shipped -xf - || rc=1
          docker exec "$c" chmod -R a+rX /srv/releases/shipped
          [ "$rc" != 0 ] || docker exec "$c" lem-installer-test-entry --shipped || rc=$?
        fi
        ;;
      lifecycle)
        boot "$c" "${IMAGE_IDS[$d]}" || rc=1
        if [ "$rc" = 0 ]; then
          docker exec "$c" lem-installer-test-entry "$sec" || rc=$?
          if [ "$rc" != 0 ]; then
            echo "==> $d, $sec: the container's journal (last 200 lines)"
            docker exec "$c" journalctl --no-pager -n 200 2>&1 || true
          fi
        fi
        ;;
    esac
    docker rm -f "$c" >/dev/null 2>&1 || true
  } >"$log" 2>&1
  echo "$rc" >"$OUT/$d-$sec.rc"
}

rc=0
units=()
for phase in "${phases[@]}"; do
  if [ "$phase" = lifecycle ] && ! cgroup_writable "${IMAGE_IDS[$d0]}"; then
    echo "FAIL lifecycle: this host cannot give systemd a writable cgroup; nothing of the lifecycle phase ran" >&2
    rc=1
    continue
  fi
  [ "$phase" = shipped ] || g1 "$phase"
  for d in "${distros[@]}"; do
    case "$phase" in
      lifecycle) for sec in "${SECTIONS[@]}"; do units+=("$phase $d $sec"); done ;;
      *) units+=("$phase $d $phase") ;;
    esac
  done
done
for u in "${units[@]}"; do
  read -r phase d sec <<<"$u"
  while [ "$(jobs -rp | wc -l)" -ge "$PARALLEL" ]; do sleep 1; done
  containers+=("lem-installer-test-$LEM_CHECKOUT_ID-$d-$sec")
  run_unit "$phase" "$d" "$sec" &
done
wait
for u in "${units[@]}"; do
  read -r phase d sec <<<"$u"
  if [ "$(cat "$OUT/$d-$sec.rc" 2>/dev/null)" = 0 ]; then
    echo "==> $d, $sec: $(grep -E '^installer-test:' "$OUT/$d-$sec.log" | tail -n 1)"
  else
    rc=1
    echo "==> $d, $sec FAILED ($OUT/$d-$sec.log):" >&2
    grep -E '^(FAIL|installer-test|lem-installer-test-entry)' "$OUT/$d-$sec.log" >&2 || tail -n 20 "$OUT/$d-$sec.log" >&2
    # The whole log in the job's output too: a CI log is all a reader may have.
    echo "==> $d, $sec: the full log" >&2
    sed "s/^/  [$d] /" "$OUT/$d-$sec.log" | tail -n 1500 >&2
  fi
done
[ "$g" = 0 ] || rc=1
exit "$rc"
