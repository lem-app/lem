# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Lem's images are built on a BuildKit builder of Lem's own (LEM_BUILDER),
# whose cache is pruned to LEM_BUILD_CACHE_MAX; nothing here prunes another
# builder or anything not Lem's. Image tags are per checkout, so a build in
# another worktree can never change what this one runs. No per-run tags.

# A runner keeps no build cache past its job, so Lem's builder would only add
# the export into the daemon. A release's assets (LEM_BUILDER_OWN=1) must come
# from the same BuildKit on CI as on the maintainer's machine.
LEM_BUILDER_DAEMON=0
if [ -z "${LEM_BUILDER:-}" ] && [ "${GITHUB_ACTIONS:-}" = true ] && [ "${LEM_BUILDER_OWN:-}" != 1 ]; then
  LEM_BUILDER=default
  LEM_BUILDER_DAEMON=1
fi
LEM_BUILDER="${LEM_BUILDER:-lem}"
LEM_BUILD_CACHE_MAX="${LEM_BUILD_CACHE_MAX:-12884901888}" # 12 GiB
LEM_LABEL=org.lem.harness
LEM_CHECKOUT_LABEL=org.lem.checkout

# The id is of the worktree's own path, never the main checkout's: a rebuild
# replaces this checkout's images and no other's.
LEM_CHECKOUT="${REPO_ROOT:-$(git rev-parse --show-toplevel)}"
LEM_CHECKOUT_ID="$(printf '%s' "$LEM_CHECKOUT" | sha256sum | cut -c1-8)"
export LEM_CHECKOUT LEM_CHECKOUT_ID
# shellcheck source=retried.sh
. "$(dirname "${BASH_SOURCE[0]}")/retried.sh"

# Many runs share one machine: agents in several checkouts start whole suites
# at once, beside the programs of the person whose machine it is. A run is
# named by its process, BOOT/PID-NAMESPACE/PID/START, with the start time
# because a process number comes round again. Empty where the system does not
# say (no /proc): nothing below then does anything.
lem_proc_start() { # PID: its start time in REPLY; fails for one that has ended
  REPLY=
  { read -r REPLY <"/proc/$1/stat"; } 2>/dev/null || return 1
  # The command's name, in brackets, may hold spaces and brackets itself.
  # shellcheck disable=SC2086
  set -- ${REPLY##*) }
  REPLY="${20:-}"
  [ "${1:-Z}" != Z ]
}
lem_run_id() {
  local boot ns
  { read -r boot </proc/sys/kernel/random/boot_id; } 2>/dev/null && ns="$(readlink /proc/self/ns/pid)" &&
    lem_proc_start "$$" && printf '%s/%s/%s/%s\n' "$boot" "${ns//[!0-9]/}" "$$" "$REPLY" || true
}
LEM_RUN_LABEL=org.lem.run
LEM_RUN="$(lem_run_id)"
export LEM_RUN

# lem_run_gone RUN: exit 0 only on evidence. A run of another boot, machine or
# process namespace cannot be seen from here, nor another user's where /proc
# hides them (process 1 is hidden then too).
lem_run_gone() {
  [ -n "$LEM_RUN" ] && [[ "$1" =~ ^([0-9a-f-]+/[0-9]+)/([0-9]+)/([0-9]+)$ ]] || return 1
  local at="${BASH_REMATCH[1]}" pid="${BASH_REMATCH[2]}" start="${BASH_REMATCH[3]}"
  [ "$at" = "${LEM_RUN%/*/*}" ] && lem_proc_start 1 || return 1
  ! lem_proc_start "$pid" || [ "$REPLY" != "$start" ]
}

# What the runs of every checkout share is kept in a directory of this user's.
# Exit 1: nothing to hold back here (a CI runner, or a system that does not
# name its runs). Exit 2: the runs cannot be counted, with the reason.
lem_machine_dir() {
  local d="${LEM_MACHINE_DIR:-/tmp/lem-machine-$(id -u)}"
  [ -n "$LEM_RUN" ] && [ "${GITHUB_ACTIONS:-}" != true ] || return 1
  if ! command -v flock >/dev/null 2>&1; then
    echo "lem: flock is missing, and the runs on this machine are counted with it: install util-linux" >&2
    return 2
  fi
  [ -e "$d" ] || mkdir -m 700 -- "$d" 2>/dev/null || true
  # Another user's directory (or a link) is never written into.
  if [ -L "$d" ] || [ ! -d "$d" ] || [ ! -O "$d" ] || [ ! -w "$d" ]; then
    echo "lem: $d is not a directory of this user's own (a link, or someone else's), and the runs on this machine are counted in it: move it away" >&2
    return 2
  fi
  printf '%s\n' "$d"
}

# Made by systemd when the first container starts in it, at a program's own
# weight. Empty, the daemon's default, where there is no systemd and on CI.
LEM_CGROUP=
if [ -d /run/systemd/system ] && [ -d /sys/fs/cgroup/system.slice ] && lem_machine_dir >/dev/null 2>&1; then LEM_CGROUP=lem-tests.slice; fi
export LEM_CGROUP

# The machine stays usable whatever runs on it. The kernel changes and lists
# network interfaces under one lock, and each container on a network is one
# interface more, each network another: enough of them coming and going hold
# up every program that asks for the machine's addresses, and new connections
# to it with them. So a network, and what joins one, starts only
#   - while fewer than LEM_HOST_IFACES interfaces are up, whoever made them;
#   - while listing the addresses takes under LEM_HOST_LIST_MS;
#   - LEM_HOST_STARTS at a time on the whole machine, teardowns included.
# The place is a lock the kernel frees with its holder. Nothing orders those
# that wait, and what fills the machine need not be a harness: after
# LEM_HOST_WAIT seconds, longer than a whole gate takes, a start fails with the
# reason. A clean-up goes on without a place after LEM_HOST_LAST: it lets no
# signal end it, and whoever stopped the run kills it before long. On a CI
# runner, whose one job has all of it, nothing waits.
LEM_HOST_IFACES=350
LEM_HOST_LIST_MS=50
LEM_HOST_STARTS=3
LEM_HOST_WAIT=1200
LEM_HOST_LAST=120
LEM_HOST_NET=/sys/class/net

lem_host_ok() { # fails with the reason in REPLY: 1, there is no room; 2, that cannot be told
  local n s rc=0
  n=("$LEM_HOST_NET"/*)
  # Of several, the first may have gone since they were listed.
  [ "${#n[@]}" -gt 1 ] || [ -e "${n[0]}" ] || { REPLY="the network interfaces of this machine cannot be counted: $LEM_HOST_NET shows none"; return 2; }
  if [ "${#n[@]}" -ge "$LEM_HOST_IFACES" ]; then
    REPLY="${#n[@]} network interfaces are up on this machine, and the limit is $LEM_HOST_IFACES"
    return 1
  fi
  s="${EPOCHREALTIME//[!0-9]/}"
  timeout 2 ip -o addr >/dev/null 2>&1 </dev/null || rc=$?
  s=$(((${EPOCHREALTIME//[!0-9]/} - s) / 1000))
  # Not one that lists with an error, as it may while interfaces come and go.
  case "$rc" in 126 | 127) REPLY="how long this machine takes to list its addresses cannot be told: ip does not run (install iproute2)"; return 2 ;; esac
  [ "$s" -lt "$LEM_HOST_LIST_MS" ] || { REPLY="listing this machine's addresses takes $s ms, and the limit is $LEM_HOST_LIST_MS"; return 1; }
}

# lem_host_who places|room: whose runs hold them, by checkout, in REPLY.
lem_host_who() {
  local n c mine=0 others=""
  while read -r n c; do
    [ -n "$c" ] || continue
    if [ "$c" = "$LEM_CHECKOUT" ]; then mine="$n"; else others="$others, $n of $c"; fi
  done < <(
    if [ "$1" = places ]; then cat "$(lem_machine_dir)"/start.* 2>/dev/null
    else
      command docker ps --filter "label=$LEM_CHECKOUT_LABEL" --format "{{.Networks}}|{{.Label \"$LEM_CHECKOUT_LABEL\"}}" 2>/dev/null |
        sed -n '/^none|/d; s/^[^|]*|//p'
    fi | sort | uniq -c
  )
  [ "$1" = places ] && c="held by" || c="harness containers up:"
  REPLY="$c $mine of this checkout$others"
  [ "$mine" != 0 ] || [ -z "$others" ] ||
    REPLY="$REPLY. Another checkout's run is first: scripts/gate.sh --quick needs little of the machine, and CI runs the whole gate on a pushed branch"
}

# A wait noted for lem_waits, and the note taken back.
lem_wait_note() { # SECONDS WHY WHAT-FOR
  [ -n "${LEM_WAITS:-}" ] || return 0
  printf '%s|%s|%s|%s\n' "$((EPOCHSECONDS - $1))" "${0##*/}${E2E_LANE:+ $E2E_LANE}" "$2" "$3" >"$LEM_WAITS/$BASHPID" 2>/dev/null || true
}
lem_wait_over() { [ -z "${LEM_WAITS:-}" ] || rm -f -- "${LEM_WAITS:?}/${BASHPID:?}"; }

# lem_host_try DIR takes a place that is free now, on descriptor 7. Exit 1:
# none is. Exit 2: they cannot be counted.
LEM_HOST_IN=0
LEM_HOST_UP=0
LEM_CLEANING=0
lem_host_try() {
  local i
  for ((i = 1; i <= LEM_HOST_STARTS; i++)); do
    { exec 7>>"$1/start.$i"; } 2>/dev/null || return 2
    if flock -n 7; then
      : >"$1/start.$i"
      printf '%s\n' "$LEM_CHECKOUT" >&7
      LEM_HOST_IN=1
      return 0
    fi
    exec 7>&-
  done
  return 1
}

# lem_host_enter [--pace] waits for a place, and lem_host_leave gives it back.
# --pace, for what a run already up goes on with, asks for no room: two runs
# half up would wait on each other for ever. So a shell that has had room once
# (LEM_HOST_UP) is not asked again. A place is given back while the machine is
# not ready, as a teardown needs one too. And where a start fails, what is
# paced goes on without a place, saying so: a teardown held back would leave
# the machine full.
lem_host_enter() {
  local d who why pace="${1:-}" asked=$SECONDS say=20 waited rc=0 gave="" t
  [ "$LEM_HOST_IN" = 0 ] || return 0
  [ "$LEM_HOST_UP" = 0 ] || pace=--pace
  d="$(lem_machine_dir)" || rc=$?
  case "$rc" in
    0) ;;
    1) return 0 ;;
    *)
      [ -n "$pace" ] || return 1
      echo "lem: going on uncounted" >&2
      return 0
      ;;
  esac
  while :; do
    rc=0 who=places why="$LEM_HOST_STARTS starts or teardowns are going on already"
    lem_host_try "$d" || rc=$?
    [ "$rc" != 2 ] || why="the files in $d cannot be written, and the starts on this machine are counted in them"
    if [ "$rc" = 0 ] && [ -z "$pace" ]; then
      lem_host_ok || { rc=$? who=room why="$REPLY"; lem_host_leave; }
    fi
    if [ "$rc" = 0 ] && [ -n "$gave" ]; then
      # Its place is let go first: no other start waits for these cores.
      lem_host_leave
      t=$SECONDS gave=""
      LEM_CORES_TICKET="$LEM_CORES_ASKED_AT" lem_cores_take "${LEM_CORES_ASKED[@]}" || return 1
      asked=$((asked + SECONDS - t))
      continue
    fi
    if [ "$rc" = 0 ]; then
      [ -n "$pace" ] || LEM_HOST_UP=1
      lem_wait_over
      return 0
    fi
    # Room comes as other runs end, and those may be waiting for these cores.
    if [ "$who" = room ] && [ -n "${LEM_CORES_SHARE:-}" ]; then
      lem_cores_give
      gave=1
    fi
    waited=$((SECONDS - asked))
    if [ "$rc" = 2 ] || [ "$waited" -ge "$LEM_HOST_WAIT" ]; then
      lem_wait_over
      if [ "$rc" = 1 ]; then lem_host_who "$who"; why="$why ($REPLY)"; fi
      if [ -n "$pace" ]; then
        echo "lem: going on uncounted after $waited s: $why" >&2
        return 0
      fi
      [ "$rc" = 2 ] || why="gave up after waiting $waited s to start on the network: $why"
      echo "lem: $why" >&2
      return 1
    fi
    if [ "$waited" -ge "$say" ]; then
      lem_host_who "$who"
      why="$why ($REPLY)"
      echo "==> waiting for the network, for $waited s: $why" >&2
      lem_wait_note "$waited" "$why" "the network"
      say=$((say + 60))
      # What runs that are gone left up would hold everyone back for good. Not
      # a clean-up's to remove, which has a limit.
      [ "$LEM_CLEANING" = 1 ] || lem_sweep
    fi
    sleep "0.$((RANDOM % 5 + 3))"
  done
}
lem_host_leave() { [ "$LEM_HOST_IN" = 0 ] || { LEM_HOST_IN=0; exec 7>&-; }; }

# lem_waits DIR: for a script whose harnesses write to logs of their own. Their
# waits are noted in DIR (LEM_WAITS) and told here, once a minute while there
# are any, until this script ends or kills it (LEM_WAITS_PID).
lem_waits() {
  mkdir -p -- "$1" || return 1
  export LEM_WAITS="$1"
  (
    said=0 waiting=0
    while kill -0 "$$" 2>/dev/null; do
      out="$(
        for f in "$LEM_WAITS"/*; do
          # One killed while it waited took no note back.
          # One taken back in the meantime is no reason to stop telling.
          ! kill -0 "${f##*/}" 2>/dev/null || cat -- "$f" 2>/dev/null || true
        done | sort -t'|' -k4,4 -k1,1n | awk -F'|' -v now="$EPOCHSECONDS" '
          function tell(i) {
            printf "==> waiting for %s: ", kind
            for (i = 1; i <= k; i++) printf "%s%s (%d, for %d s)", (i > 1 ? ", " : ""), o[i], n[o[i]], t[o[i]]
            print ": " why
            delete n; k = 0
          }
          k && $4 != kind {tell()}
          {if (!k) {kind = $4; why = $3} if (!($2 in n)) {o[++k] = $2; t[$2] = now - $1} n[$2]++}
          END {if (k) tell()}'
      )"
      if [ -n "$out" ]; then
        [ "$waiting" = 1 ] && [ $((SECONDS - said)) -lt 60 ] || { echo "$out"; said=$SECONDS; }
        waiting=1
      elif [ "$waiting" = 1 ]; then
        echo "==> nothing waits now"
        waiting=0
      fi
      sleep 5 >/dev/null 2>&1
    done
  ) &
  LEM_WAITS_PID=$!
}

# lem_reaper COMMANDS [ARG...] runs them, with ARG as $1..., once this script
# is gone, however it ended. Forked twice under setsid, so that a kill of its
# process group or tree does not reach it. It takes this library with it: the
# checkout may be gone by then, and its teardowns take their turn like any.
lem_reaper() {
  local carry
  # shellcheck disable=SC2046 # names
  carry="$(declare -f docker $(compgen -A function lem_); declare -p $(compgen -v LEM_))"
  (
    setsid bash -c '
      trap "" INT TERM HUP
      eval "$1"
      unset LEM_WAITS
      LEM_HOST_IN=0 pid="$2" commands="$3"
      shift 3
      while kill -0 "$pid" 2>/dev/null; do sleep 2; done
      eval "$commands"
    ' reaper "$carry" "$$" "$@" </dev/null >/dev/null 2>&1 &
  )
}

# The harnesses' docker: what makes networks, or joins or leaves one, takes
# its place first; containers and networks carry their run, for lem_sweep (a
# compose project's network does in the compose file), or LEM_OWNER where a
# script means to leave them up; and the containers run in a slice of their
# own, so that they share neither the part of the CPUs of the person's
# programs nor that of the system's services.
docker() {
  local how="" rc=0 mine="$LEM_HOST_IN" up="$LEM_HOST_UP" hold="" shell="$BASHPID"
  local -a args=("$@")
  case "${1:-} ${2:-}" in
    "run "* | "create "*)
      args=("$1" ${LEM_CGROUP:+--cgroup-parent "$LEM_CGROUP"} --label "$LEM_RUN_LABEL=${LEM_OWNER-$LEM_RUN}" --ulimit core=0 "${@:2}")
      # A network it names is one its run has up.
      case "$1 $* " in
        "create "* | *" --network none "* | *" --network=none "*) ;;
        *" --network "* | *" --network="* | *" --net "* | *" --net="*) how=pace hold=1 ;;
        *) how=start hold=1 ;;
      esac
      ;;
    "network create") args=(network create --label "$LEM_RUN_LABEL=${LEM_OWNER-$LEM_RUN}" "${@:3}") how=start ;;
    "network rm" | "rm "*) how=pace ;;
    "compose "*)
      shift
      while [ $# -gt 0 ]; do
        case "$1" in
          -f | --file | -p | --project-name | --profile | --progress | --env-file | --project-directory | --ansi | --parallel) shift 2 || shift ;;
          -*) shift ;;
          *) break ;;
        esac
      done
      case "${1:-}" in up) how=start ;; run | down) how=pace ;; esac
      ;;
  esac
  [ "$mine" = 0 ] || how=""
  case "$how" in
    pace) lem_host_enter --pace ;;
    start) lem_host_enter || return 1 ;;
  esac
  if [ -n "$hold" ] && [ "$LEM_HOST_IN" = 1 ] && [ "$mine" = 0 ]; then
    # It may be up long after its start. A child holds the place until the
    # container has joined its network (or never will), and no longer.
    LEM_HOST_UP="$up"
    if hold="$(mktemp -d "$(lem_machine_dir)/run.XXXXXX")"; then
      args=(run --cidfile "$hold/id" "${args[@]:1}")
      (lem_hold_start "$hold" "$shell" </dev/null >/dev/null 2>&1 &)
    else
      echo "lem: whether this container has started cannot be told: from here on its start is uncounted" >&2
    fi
    lem_host_leave
  else
    hold=""
  fi
  command docker "${args[@]}" || rc=$?
  [ "$mine" = 1 ] || lem_host_leave
  [ -z "$hold" ] || rm -rf -- "${hold:?}"
  return "$rc"
}
lem_hold_start() { # DIRECTORY SHELL: ends once the container is started
  local state
  while [ -d "$1" ] && kill -0 "$2"; do
    [ -s "$1/id" ] && state="$(command docker inspect --format '{{.State.Status}}' "$(cat "$1/id")")" &&
      [ "$state" != created ] && return 0
    sleep 0.1
  done
  kill -0 "$2" || rm -rf -- "${1:?}"
}

# lem_sweep removes what runs that are gone left up: one killed outright tears
# nothing down, and its browsers and servers go on using the machine. In one
# place for all of it, and only if one is free now: whoever sweeps has a start
# of its own to make, and the next one finds the same.
lem_sweep() {
  local d left run what id project last="" gone=0
  d="$(lem_machine_dir 2>/dev/null)" || return 0
  (
    # One at a time: a second would find the same things.
    flock -n 9 || exit 0
    lem_sweep_subnets
    left="$({
      docker ps -a --filter "label=$LEM_RUN_LABEL" --format "{{.Label \"$LEM_RUN_LABEL\"}}|container|{{.ID}}|"
      docker network ls --filter "label=$LEM_RUN_LABEL" \
        --format "{{.Label \"$LEM_RUN_LABEL\"}}|network|{{.ID}}|{{.Label \"com.docker.compose.project\"}}"
    } 2>/dev/null | sort -s -t'|' -k1,1 | while IFS='|' read -r run what id project; do
      if [ "$run" != "$last" ]; then
        last="$run" gone=0
        ! lem_run_gone "$run" || gone=1
      fi
      [ "$gone" = 0 ] || printf '%s|%s|%s|%s\n' "$run" "$what" "$id" "$project"
    done)" || true
    [ -n "$left" ] && lem_host_try "$d" || exit 0
    while IFS='|' read -r run what id project; do
      if [ "$run" != "$last" ]; then
        last="$run" run="${run%/*}"
        echo "==> removing what a run that is gone left up (process ${run##*/})" >&2
      fi
      case "$what $project" in
        "container ") docker rm -f "$id" ;;
        "network ") docker network rm "$id" ;;
        "network lem-"*) lem_teardown_project "$project" ;;
      esac </dev/null >/dev/null 2>&1 || true
    done <<<"$left"
  ) 9>>"$d/sweep.lock"
}

lem_image_ids() {
  local r
  for r in "$@"; do
    printf '%s %s\n' "$r" "$(docker image inspect --format '{{.Id}}' "$r" 2>/dev/null || echo -)"
  done
}

# lem_check_images RECORD PROJECT: run before every `docker compose up` and
# `run`. Compose recreates containers whose image ID changed behind their
# tag, so a moved tag would otherwise silently replace the topology with
# other code.
lem_check_images() {
  local record="$1" project="$2" ref id now ids c name cref cid want bad=0
  while read -r ref id; do
    [ -n "$ref" ] || continue
    now="$(docker image inspect --format '{{.Id}}' "$ref" 2>/dev/null || echo -)"
    if [ "$id" = - ]; then
      echo "lem: image $ref was not built by this run" >&2
      bad=1
    elif [ "$now" != "$id" ]; then
      echo "lem: IMAGE MOVED: $ref is now $now, not $id as this run built it" >&2
      bad=1
    fi
  done <<<"$record"
  # A failed listing fails the check: it must not pass for lack of containers.
  ids="$(docker ps -aq --filter "label=com.docker.compose.project=$project")" ||
    { echo "lem: docker ps failed; cannot check the containers of $project" >&2; return 1; }
  for c in $ids; do
    if ! read -r name cref cid < <(docker inspect --format '{{.Name}} {{.Config.Image}} {{.Image}}' "$c" 2>/dev/null); then
      echo "lem: cannot inspect container $c of $project" >&2
      bad=1
      continue
    fi
    want="$(awk -v r="$cref" '$1 == r {print $2}' <<<"$record")"
    if [ "$cid" != "$want" ]; then
      echo "lem: IMAGE MOVED: container ${name#/} runs $cref as $cid, not ${want:-an image this run built}" >&2
      bad=1
    fi
  done
  return "$bad"
}

# A failed listing, or a network still listed that no inspect answers for,
# fails: a missed subnet could be picked again. A network whose bridge has a
# route in ROUTES is left out: to ask Docker for each of hundreds is slow.
lem_used_subnets() { # [ROUTES]
  local routes=" ${1//$'\n'/ } " all nets="" n s left
  local -A subnets=()
  all="$(docker network ls -q --no-trunc)" || { echo "lem: docker network ls failed" >&2; return 1; }
  for n in $all; do
    [[ "$routes" == *" dev br-${n:0:12} "* ]] || nets="$nets $n"
  done
  [ -n "$nets" ] || return 0
  while read -r n s; do
    [ -z "$n" ] || subnets[$n]="$s"
    # shellcheck disable=SC2086 # ids
  done < <(docker network inspect --format '{{.ID}}{{range .IPAM.Config}} {{.Subnet}}{{end}}' $nets 2>/dev/null)
  for n in $nets; do
    if [ -n "${subnets[$n]+x}" ]; then
      [ -z "${subnets[$n]}" ] || printf '%s\n' ${subnets[$n]}
      continue
    fi
    left="$(docker network ls -q --no-trunc --filter "id=$n")" ||
      { echo "lem: docker network ls failed" >&2; return 1; }
    if [ -n "$left" ]; then
      echo "lem: docker network inspect $n failed, and it still exists" >&2
      return 1
    fi
  done
}

# A /24 picked is used only once compose makes its network, minutes later, so
# concurrent runs (any checkout) could pick the same one: the pick is made
# under a host-wide lock and reserved in LEM_SUBNET_DIR by the picker's pid.
LEM_SUBNET_DIR="${LEM_SUBNET_DIR:-/tmp/lem-subnets-$(id -u)}"

# Every network of the harnesses is a /24 of the 4096 in 10.48.0.0/12. Docker
# places networks of its own in 172.17-31 and 192.168, homes are in 192.168,
# 10.0 and 10.1, CI's runners in 10.1, OpenVPN in 10.8, Weave in 10.32-47, k3s
# in 10.42-43, Mullvad in 10.64-127, Podman in 10.88-89, Kubernetes in 10.96-111
# and 10.244, Google's clouds in 10.128-255, Tailscale in 100.64/10.
# LEM_SUBNET_FROM names another /12, for a machine that has this one in use:
# any of 10/8, 172.16 (Docker's own networks are passed over) or one of
# 100.64/10.
LEM_SUBNET_FROM="${LEM_SUBNET_FROM:-10.48}"

# lem_subnet_first FROM: the first /24 of the /12 it names, as a number, in
# REPLY; fails if tests may not have it.
lem_subnet_first() {
  [[ "$1" =~ ^(10|100|172)\.(0|[1-9][0-9]{0,2})$ ]] || return 1
  local a="${BASH_REMATCH[1]}" b="${BASH_REMATCH[2]}"
  [ $((b % 16)) = 0 ] || return 1
  case "$a" in
    10) [ "$b" -le 240 ] ;;
    100) [ "$b" -ge 64 ] && [ "$b" -le 112 ] ;;
    172) [ "$b" = 16 ] ;;
  esac || return 1
  REPLY=$((a << 16 | b << 8))
}

# lem_subnets_of FIRST CIDR: which of the 4096 from FIRST it overlaps, as
# "START COUNT" in REPLY; fails if none.
lem_subnets_of() {
  [[ "$2" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)\.[0-9]+(/([0-9]+))?$ ]] || return 1
  local a="${BASH_REMATCH[1]}" b="${BASH_REMATCH[2]}" c="${BASH_REMATCH[3]}" len="${BASH_REMATCH[5]:-32}" at n
  [ "$len" -le 24 ] || len=24
  n=$((1 << (24 - len)))
  at=$((((a << 16 | b << 8 | c) & ~(n - 1)) - $1))
  [ "$at" -lt 4096 ] && [ $((at + n)) -gt 0 ] || return 1
  if [ "$at" -lt 0 ]; then n=$((n + at)) at=0; fi
  [ $((at + n)) -le 4096 ] || n=$((4096 - at))
  REPLY="$at $n"
}

# lem_subnets_else CIDR...: a LEM_SUBNET_FROM that none of them covers, in
# REPLY; fails if there is none.
lem_subnets_else() {
  local from cidr first
  for from in 10.176 10.16 10.224 172.16 100.80; do
    lem_subnet_first "$from"
    first="$REPLY"
    for cidr in "$@"; do
      if lem_subnets_of "$first" "$cidr" && [ "${REPLY#* }" = 4096 ]; then continue 2; fi
    done
    REPLY="$from"
    return 0
  done
  return 1
}

# lem_pick_subnet WHAT [PREFIX...] prints A.B.C, a free /24 not among PREFIX.
# Every run on the machine takes the lock, so all that is slow comes before it.
# A network made since then has its run's reservation, or, that run gone, its
# route. A gone run's reservation is written over by who picks that one next.
lem_pick_subnet() (
  what="$1"
  shift
  d="$LEM_SUBNET_DIR"
  lem_subnet_first "$LEM_SUBNET_FROM" ||
    { echo "$what: LEM_SUBNET_FROM names the first of sixteen: 10.0, 10.16 and so on to 10.240, 172.16, or 100.64, 100.80, 100.96, 100.112, not $LEM_SUBNET_FROM" >&2; exit 1; }
  first="$REPLY"
  range="$LEM_SUBNET_FROM.0.0/12"
  command -v flock >/dev/null 2>&1 || { echo "$what: flock not found (util-linux)" >&2; exit 1; }
  [ -e "$d" ] || mkdir -m 700 -- "$d" 2>/dev/null || [ -d "$d" ] ||
    { echo "$what: cannot make $d" >&2; exit 1; }
  # Another user's directory (or a link) is refused, never written into.
  if [ -L "$d" ] || [ ! -d "$d" ] || [ ! -O "$d" ]; then
    echo "$what: $d is not a directory of this user's; refusing it (LEM_SUBNET_DIR names another)" >&2
    exit 1
  fi
  # Where Docker runs in a machine of its own (macOS) there may be no ip.
  routes_now() { ! command -v ip >/dev/null 2>&1 || ip -4 route show table all; }
  routes="$(routes_now)" || { echo "$what: this machine's routes cannot be listed (ip -4 route show table all)" >&2; exit 1; }
  used="$(lem_used_subnets "$routes")" || exit 1
  # A route for everything, or for half of it, is the way out.
  routes="$(sed -nE 's/^([a-z]+ )?([0-9]+(\.[0-9]+){3}(\/([89]|[1-3][0-9]))?) .*/\2/p' <<<"$routes")"
  mapfile -t all < <(printf '%s\n' "$used" "$routes" | sort -u)
  taken=()
  for cidr in "${all[@]}" "${@/%/.0/24}"; do
    lem_subnets_of "$first" "$cidr" || continue
    read -r at n <<<"$REPLY"
    if [ "$n" = 4096 ]; then
      if lem_subnets_else "${all[@]}"; then or=", or name other addresses: LEM_SUBNET_FROM=$REPLY is $REPLY.0.0/12"; else or=; fi
      echo "$what: a Docker network or a route of this machine, $cidr, holds all of $range, which the tests' networks are in. Find whose it is (docker network inspect, ip route: a VPN, or another project) and take it down for as long as this runs$or" >&2
      exit 1
    fi
    for ((; n > 0; n--)); do taken[at++]=1; done
  done
  start=$((RANDOM % 4096))
  exec 8>"$d/.lock" || { echo "$what: cannot open $d/.lock" >&2; exit 1; }
  flock --timeout 120 8 || { echo "$what: $d/.lock held for 120 s; giving up" >&2; exit 1; }
  routes="$(routes_now)" || { echo "$what: this machine's routes cannot be listed (ip -4 route show table all)" >&2; exit 1; }
  routes=" ${routes//$'\n'/ }"
  for ((i = 0; i < 4096; i++)); do
    n=$(((start + i) % 4096))
    [ -z "${taken[n]:-}" ] || continue
    net="$(((first + n) >> 16)).$(((first + n) >> 8 & 255)).$((n % 256))"
    pid=
    [ ! -f "$d/$net" ] || read -r pid <"$d/$net" || true
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi
    [[ "$routes" != *" $net."* ]] || continue
    echo "$$" >"$d/$net" || { echo "$what: cannot reserve $net.0/24 in $d" >&2; exit 1; }
    echo "$net"
    exit 0
  done
  echo "$what: no free /24 in $range: networks and other runs hold all 4096. Wait for a run to end, or free what killed ones left with scripts/e2e-clean.sh --mine (and --stale)" >&2
  exit 1
)

# lem_sweep_subnets removes the reservations of runs that are gone, under the
# picker's lock: outside it a pick made meanwhile could be one of them.
lem_sweep_subnets() (
  d="$LEM_SUBNET_DIR"
  [ ! -L "$d" ] && [ -d "$d" ] && [ -O "$d" ] && exec 8>>"$d/.lock" && flock --timeout 10 8 || exit 0
  gone=()
  for f in "$d"/*.*.*; do
    [ -f "$f" ] || continue
    pid=
    read -r pid <"$f" || true
    [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || gone+=("$f")
  done
  [ "${#gone[@]}" = 0 ] || rm -f -- "${gone[@]}"
)

# lem_make_network WHAT NAME ARG...: an --internal network on a /24 of its own,
# which is in REPLY. One that a run whose reservations cannot be seen from here
# (another user's, or in a container) took first is passed over.
lem_make_network() {
  local what="$1" name="$2" net err rc mine="$LEM_HOST_IN"
  shift 2
  for _ in 1 2 3 4 5; do
    net="$(lem_pick_subnet "$what")" || return 1
    lem_host_enter || return 1
    rc=0
    err="$(docker network create --internal --subnet "$net.0/24" "$@" "$name" 2>&1 >/dev/null)" || rc=$?
    [ "$mine" = 1 ] || lem_host_leave
    if [ "$rc" = 0 ]; then REPLY="$net.0/24"; return 0; fi
    case "$err" in *[Oo]verlap*) ;; *) break ;; esac
  done
  echo "$err" >&2
  return 1
}

# lem_build_retry COMMAND...: a build pulls base images and packages, and a
# runner's network drops a connection now and then, which fails the job before
# any test has run. On a runner the build alone is tried up to three times
# (LEM_BUILD_ATTEMPTS, anywhere), and only where it says that the network or
# the daemon failed it (lem_infra_cause) and the job has the switch that decides
# on a record of it (LEM_RETRIED_PASS); a push, which proves nothing, on any
# runner. Elsewhere once, so the person at the keyboard sees the error at once.
# Each attempt prints what it printed, so a build that is wrong fails with its
# own error.
lem_build_retry() {
  local n="${LEM_BUILD_ATTEMPTS:-}" i=1 rc log cause="" first=""
  if [ -z "$n" ]; then
    n=1
    if [ "${GITHUB_ACTIONS:-}" = true ] && { [ -n "${LEM_RETRIED_PASS:-}" ] || [ "$1 ${2:-}" = "docker push" ]; }; then n=3; fi
  fi
  case "$n" in *[!0-9]*) n=1 ;; esac
  [ "$n" -gt 1 ] || { "$@"; return; }
  log="$(mktemp)" || return 1
  while :; do
    rc=0
    (set -o pipefail; "$@" 2>&1 >&3 | tee "$log" >&2) 3>&1 || rc=$?
    [ "$rc" != 0 ] || break
    # A push holds nothing the change can break: all it can fail on is the registry.
    if [ "$1 ${2:-}" = "docker push" ]; then cause="image registry"; else cause="$(lem_infra_cause "$log")"; fi || {
      echo "lem: build attempt $i of $n failed (exit $rc) and names no fault of the network's or the daemon's: not tried again (lem_infra_cause, scripts/lib/retried.sh)" >&2
      break
    }
    [ -n "$first" ] || { first="$cause"; cp -- "$log" "$log.first"; }
    echo "lem: build attempt $i of $n failed (exit $rc): infrastructure, $cause" >&2
    [ "$i" -lt "$n" ] || break
    echo "lem: trying again in $((i * ${LEM_BUILD_BACKOFF:-10})) s" >&2
    sleep "$((i * ${LEM_BUILD_BACKOFF:-10}))"
    i=$((i + 1))
  done
  if [ "$rc" = 0 ] && [ -n "$first" ] && [ "${LEM_RETRIED_PASS:-}" = report ]; then
    lem_retried_row infrastructure "an image build: $first" ERROR "$log.first" || rc=1
  fi
  rm -f -- "$log" "$log.first"
  return "$rc"
}

# lem_compose_build COMPOSE-COMMAND... prints "<tag> <image ID>", the IDs from
# the build's own metadata, not from the tags afterwards.
lem_compose_build() {
  local def meta rc=0 rows tag id now
  def="$(mktemp)"
  meta="$(mktemp)"
  if ! "$@" build --print >"$def"; then
    echo "lem: $* build --print failed" >&2
    rm -f "$def" "$meta"
    return 1
  fi
  local -a deps=()
  mapfile -t deps < <(lem_deps_bake_sets "$def")
  if ! lem_build_retry docker buildx bake --builder "$LEM_BUILDER" --progress "${LEM_BAKE_PROGRESS:-auto}" \
    --file "$def" --metadata-file "$meta" "${deps[@]}" >&2; then
    rm -f "$def" "$meta"
    return 1
  fi
  rows="$(awk '
    /^  "[^"]+": \{/ { if (t != "") print t, c, m; t = "-"; c = "-"; m = "-" }
    /^    "image.name": "/ { t = $0; sub(/^[^:]*: "/, "", t); sub(/",?$/, "", t) }
    /^    "containerimage.config.digest": "/ { c = $0; sub(/^[^:]*: "/, "", c); sub(/",?$/, "", c) }
    /^    "containerimage.digest": "/ { m = $0; sub(/^[^:]*: "/, "", m); sub(/",?$/, "", m) }
    END { if (t != "") print t, c, m }' "$meta")"
  rm -f "$def" "$meta"
  [ -n "$rows" ] || { echo "lem: the build left no metadata" >&2; return 1; }
  while read -r tag c m; do
    # The image store's ID is the config digest (overlay2) or the manifest
    # digest (containerd store): whichever names an image.
    if docker image inspect "$c" >/dev/null 2>&1; then id="$c"
    elif docker image inspect "$m" >/dev/null 2>&1; then id="$m"
    else echo "lem: the image built as $tag ($c) is not in the image store" >&2; rc=1; continue
    fi
    for tag in ${tag//,/ }; do
      case "$tag" in
        docker.io/library/*) tag="${tag#docker.io/library/}" ;;
        docker.io/*) tag="${tag#docker.io/}" ;;
      esac
      now="$(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null || echo -)"
      if [ "$now" != "$id" ]; then
        echo "lem: IMAGE MOVED: $tag is $now right after this build made it $id (another build of this checkout?)" >&2
        rc=1
      fi
      printf '%s %s\n' "$tag" "$id"
    done
  done <<<"$rows"
  return "$rc"
}

# lem_build_once FILE COMMAND...: prints the image record: FILE's, if a run
# sharing FILE has built, else what COMMAND builds and prints, kept in FILE.
# A build names new image IDs even when nothing changed, so two runs of one
# checkout that each build abort each other on the moved tags: runs started
# together (a gate's checks) share one build. FILE is the caller's to make
# fresh: a record from an earlier run names another tree's images.
lem_build_once() {
  local file="$1" rec
  shift
  command -v flock >/dev/null 2>&1 || { echo "lem: flock not found (util-linux)" >&2; return 1; }
  (
    flock 9 || exit 1
    [ ! -s "$file" ] || exit 0
    rec="$("$@")" || exit 1
    printf '%s\n' "$rec" >"$file.tmp" && mv -- "$file.tmp" "$file"
  ) 9>>"$file.lock" || return 1
  cat -- "$file"
}

# On a runner (the daemon's builder, never a release build) each stage of
# LEM_DEPS_SPECS may come prebuilt from publish-main.yml, used only by a digest
# whose keyless signature names that workflow on main of this repository.
LEM_DEPS_REPO=ghcr.io/lem-app/lem-ci-deps
LEM_DEPS_IDENTITY=https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main
# "<Dockerfile> <stage> [ARG=value...]", the build arguments as the job passes them.
LEM_DEPS_SPECS='docker/go.Dockerfile go-deps
web/tests-runtime/images/Dockerfile go-deps
web/tests-runtime/images/Dockerfile dash-deps
web/tests-runtime/images/Dockerfile playwright-deps
e2e/images/Dockerfile go-deps
e2e/images/Dockerfile dash-deps
e2e/images/Dockerfile playwright-deps
e2e/images/Dockerfile turnserver'

lem_deps_stage() {
  awk -v want="$2" '
    /^[ \t]*#/ { next }
    /^[ \t]*$/ { next }
    {
      s = $0; sub(/^[ \t]+/, "", s); sub(/[ \t\r]+$/, "", s)
      if (s ~ /\\$/) { sub(/[ \t]*\\$/, "", s); buf = buf (buf == "" ? "" : " ") s; next }
      s = buf (buf == "" ? "" : " ") s; buf = ""
      if (toupper(s) ~ /^FROM[ \t]/) { n = split(s, w, /[ \t]+/); on = (n >= 4 && toupper(w[n - 1]) == "AS" && w[n] == want) }
      if (on) print s
    }' "$1"
}

# lem_deps_hash FILE STAGE [ARG=value...]: the hash covers every input of the
# stage, so it fails unless every image is pinned by digest, only regular
# files are copied, and there is no ADD or mount.
lem_deps_hash() {
  local file="$1" stage="$2" root="$LEM_CHECKOUT" stages todo seen=" " s text line img src i all given=" " a ign
  shift 2
  local -a w
  [ -f "$root/$file" ] || { echo "lem: deps: no $file" >&2; return 1; }
  for a in "$@"; do given="$given${a%%=*} "; done
  stages=" $(awk 'toupper($1) == "FROM" && toupper($(NF - 1)) == "AS" {printf "%s ", $NF}' "$root/$file")"
  # The .dockerignore BuildKit reads: the Dockerfile's own, else the context's.
  ign="$root/$file.dockerignore"
  [ -f "$ign" ] || ign="$root/.dockerignore"
  all="lem-deps 1"$'\n'"platform $(lem_deps_platform)"$'\n'"args $*"$'\n'
  all="${all}dockerignore $([ -f "$ign" ] && sha256sum <"$ign" | cut -c1-64)"$'\n'
  todo="$stage"
  while [ -n "$todo" ]; do
    s="${todo%% *}"
    todo="${todo#"$s"}"
    todo="${todo# }"
    case "$seen" in *" $s "*) continue ;; esac
    seen="$seen$s "
    text="$(lem_deps_stage "$root/$file" "$s")"
    [ -n "$text" ] || { echo "lem: deps: $file has no stage $s" >&2; return 1; }
    all="$all$text"$'\n'
    while IFS= read -r line; do
      read -ra w <<<"$line"
      img=
      case "${w[0]^^}" in
        FROM) img="${w[1]}" ;;
        COPY)
          if [[ "${w[1]}" == --from=* ]]; then
            img="${w[1]#--from=}"
          else
            for ((i = 1; i < ${#w[@]} - 1; i++)); do
              src="${w[i]}"
              case "$src" in --chown=* | --chmod=* | --link) continue ;; esac
              if [[ "$src" == -* || "$src" == *[][*?\"\$]* || "$src" == /* || "$src" == *..* ]] ||
                [ ! -f "$root/$src" ] || [ -L "$root/$src" ]; then
                echo "lem: deps: $file stage $s copies $src: only named regular files" >&2
                return 1
              fi
              all="${all}file $src $(sha256sum <"$root/$src" | cut -c1-64)"$'\n'
            done
          fi ;;
        ARG)
          for ((i = 1; i < ${#w[@]}; i++)); do
            [[ "$given" == *" ${w[i]%%=*} "* ]] ||
              { echo "lem: deps: $file stage $s: ARG ${w[i]%%=*} is not among the given values" >&2; return 1; }
          done ;;
        ADD | ONBUILD) echo "lem: deps: $file stage $s: no ${w[0]}" >&2; return 1 ;;
        RUN) [[ "$line" != *--mount* ]] || { echo "lem: deps: $file stage $s: no RUN --mount" >&2; return 1; } ;;
      esac
      [ -n "$img" ] || continue
      if [[ "$stages" == *" $img "* ]]; then
        todo="${todo:+$todo }$img"
      elif ! [[ "$img" =~ ^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$ ]]; then
        echo "lem: deps: $file stage $s uses $img: not pinned by digest" >&2
        return 1
      fi
    done <<<"$text"
  done
  printf '%s' "$all" | sha256sum | cut -c1-64
}

lem_deps_platform() {
  local m
  m="$(uname -m)"
  case "$m" in x86_64) m=amd64 ;; aarch64) m=arm64 ;; esac
  printf 'linux/%s\n' "$m"
}

lem_deps_digest() {
  local d
  d="$(docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' 2>/dev/null | jq -r .digest 2>/dev/null)" &&
    [[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] && printf '%s\n' "$d"
}

lem_deps_verify() {
  "$1" verify \
    --certificate-identity "$LEM_DEPS_IDENTITY" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-github-workflow-repository lem-app/lem \
    --certificate-github-workflow-ref refs/heads/main \
    --certificate-github-workflow-trigger push \
    -a "lem-deps-hash=$3" \
    "$LEM_DEPS_REPO@$2" >/dev/null 2>&1
}

# A cosign that ignored -a would let any digest main signed stand for any hash.
LEM_DEPS_NOHASH=0000000000000000000000000000000000000000000000000000000000000000
lem_deps_enforces() {
  ! lem_deps_verify "$1" "$2" "$LEM_DEPS_NOHASH"
}

lem_deps_cosign() {
  local pins="$LEM_CHECKOUT/deploy/pins.env" v sum bin
  v="$(sed -n 's/^COSIGN_VERSION=\(v[0-9][0-9.]*\)$/\1/p' "$pins" 2>/dev/null)"
  sum="$(sed -n 's/^COSIGN_LINUX_AMD64_SHA256=\([0-9a-f]\{64\}\)$/\1/p' "$pins" 2>/dev/null)"
  [ -n "$v" ] && [ -n "$sum" ] && [ -n "${RUNNER_TEMP:-}" ] || return 1
  bin="$RUNNER_TEMP/lem-cosign-$v"
  if ! echo "$sum  $bin" | sha256sum -c - >/dev/null 2>&1; then
    rm -f "$bin"
    curl -fsSL --retry 3 -o "$bin" "https://github.com/sigstore/cosign/releases/download/$v/cosign-linux-amd64" &&
      echo "$sum  $bin" | sha256sum -c - >/dev/null 2>&1 || { rm -f "$bin"; return 1; }
    chmod 0755 "$bin"
  fi
  printf '%s\n' "$bin"
}

lem_deps_image() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "$LEM_BUILDER_DAEMON" = 1 ] && [ "${LEM_BUILDER_OWN:-}" != 1 ] || return 1
  local h digest cosign
  h="$(lem_deps_hash "$@")" || return 1
  digest="$(lem_deps_digest "$LEM_DEPS_REPO:deps-$h")" || { echo "==> deps: $1 $2: none published; building it" >&2; return 1; }
  cosign="$(lem_deps_cosign)" || { echo "==> deps: no verified cosign; building $1 $2" >&2; return 1; }
  lem_deps_verify "$cosign" "$digest" "$h" || { echo "==> deps: $LEM_DEPS_REPO@$digest is not signed by main; building $1 $2" >&2; return 1; }
  if [ ! -e "$RUNNER_TEMP/lem-deps-enforced" ]; then
    lem_deps_enforces "$cosign" "$digest" || { echo "==> deps: cosign ignores the signed hash; building $1 $2" >&2; return 1; }
    : >"$RUNNER_TEMP/lem-deps-enforced"
  fi
  printf '%s@%s\n' "$LEM_DEPS_REPO" "$digest"
}

# Pulled side by side: the daemon unpacks the layers of one image one after another.
lem_deps_contexts() {
  local file="$1" f stage args ref i pids=() stages=() refs=()
  shift
  while read -r f stage args; do
    [ "$f" = "$file" ] && [ "$args" = "$*" ] || continue
    # shellcheck disable=SC2086
    ref="$(lem_deps_image "$f" "$stage" $args)" || continue
    docker pull -q "$ref" >/dev/null 2>&1 &
    pids+=("$!") stages+=("$stage") refs+=("$ref")
  done <<<"$LEM_DEPS_SPECS"
  for i in "${!pids[@]}"; do
    wait "${pids[i]}" || { echo "==> deps: pull failed; building $file ${stages[i]}" >&2; continue; }
    echo "==> deps: $file ${stages[i]} from ${refs[i]}" >&2
    printf '%s\n' --build-context "${stages[i]}=docker-image://${refs[i]}"
  done
}

lem_deps_bake_sets() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "$LEM_BUILDER_DAEMON" = 1 ] && [ "${LEM_BUILDER_OWN:-}" != 1 ] || return 0
  local t ctx df f c
  jq -r '.target // {} | to_entries[] | "\(.key)\t\(.value.context // ".")\t\(.value.dockerfile // "Dockerfile")"' "$1" 2>/dev/null |
    while IFS=$'\t' read -r t ctx df; do
      case "$df" in /*) f="$df" ;; *) f="$ctx/$df" ;; esac
      # Built from another context, the stages' files would be other files.
      [ "$(realpath -m -- "$ctx")" = "$(realpath -m -- "$LEM_CHECKOUT")" ] || continue
      f="$(realpath -m -- "$f")"
      f="${f#"$(realpath -m -- "$LEM_CHECKOUT")/"}"
      printf '%s %s\n' "$f" "$t"
    done | sort | while read -r f t; do
      if [ "$f" != "${last:-}" ]; then
        mapfile -t c < <(lem_deps_contexts "$f")
        last="$f"
      fi
      for ((i = 1; i < ${#c[@]}; i += 2)); do
        printf '%s\n' --set "$t.contexts.${c[i]%%=*}=${c[i]#*=}"
      done
    done
}

lem_deps_publish() {
  local f stage args h ref digest seen=" " a out v
  local -a ba
  while read -r f stage args; do
    # shellcheck disable=SC2086
    h="$(lem_deps_hash "$f" "$stage" $args)" || return 1
    case "$seen" in *" $h "*) continue ;; esac
    seen="$seen$h "
    ref="$LEM_DEPS_REPO:deps-$h"
    if digest="$(lem_deps_digest "$ref")" && lem_deps_verify "$COSIGN" "$digest" "$h"; then
      lem_deps_enforces "$COSIGN" "$digest" ||
        { echo "lem: deps: cosign accepts $LEM_DEPS_REPO@$digest for any hash; refusing to publish" >&2; return 1; }
      echo "==> $f $stage ($args): $ref published and signed"
      continue
    fi
    ba=()
    for a in $args; do ba+=(--build-arg "$a"); done
    # BuildKit resolves every FROM, whatever the target: a global ARG with no
    # default gets deploy/pins.env's value, else scratch. The hash refuses it
    # in the stages built, so it cannot change them.
    for a in $(awk 'toupper($1) == "FROM" {exit} toupper($1) == "ARG" && $2 !~ /=/ {print $2}' "$LEM_CHECKOUT/$f"); do
      [[ " $args " == *" $a="* ]] && continue
      v="$(sed -n "s/^$a=//p" "$LEM_CHECKOUT/deploy/pins.env" 2>/dev/null | tail -1)"
      ba+=(--build-arg "$a=${v:-scratch}")
    done
    lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --provenance=false --sbom=false "${ba[@]}" \
      --label org.opencontainers.image.source=https://github.com/lem-app/lem \
      --label "org.opencontainers.image.description=CI dependency layers of $f $stage; not a release" \
      --target "$stage" --file "$LEM_CHECKOUT/$f" --tag "$ref" "$LEM_CHECKOUT" || return 1
    out="$(mktemp)"
    lem_build_retry docker push "$ref" | tee "$out"
    digest="$(sed -n 's/.*digest: \(sha256:[0-9a-f]\{64\}\).*/\1/p' "$out" | tail -1)"
    rm -f "$out"
    [ -n "$digest" ] && [ "$(lem_deps_digest "$ref")" = "$digest" ] ||
      { echo "lem: deps: $ref does not name the digest its push gave (${digest:-none})" >&2; return 1; }
    "$COSIGN" sign --yes -a "lem-deps-hash=$h" "$LEM_DEPS_REPO@$digest" || return 1
    lem_deps_verify "$COSIGN" "$digest" "$h" || { echo "lem: deps: $LEM_DEPS_REPO@$digest does not verify" >&2; return 1; }
    lem_deps_enforces "$COSIGN" "$digest" ||
      { echo "lem: deps: cosign accepts $LEM_DEPS_REPO@$digest for any hash; refusing to publish" >&2; return 1; }
    docker image rm "$ref" >/dev/null 2>&1 || true
    echo "==> $f $stage ($args): pushed and signed $LEM_DEPS_REPO@$digest"
  done <<<"$LEM_DEPS_SPECS"
}

# A quarter of the cores, 1 to 32: past 32 the wall time is set by the
# slowest single tests.
lem_runners() {
  local n
  n="$(nproc 2>/dev/null || echo 4)"
  n=$((n / 4))
  [ "$n" -ge 1 ] || n=1
  [ "$n" -le 32 ] || n=32
  # Where the machine's cores cannot be counted (lib/cores.sh), few.
  [ "${LEM_CORES_OFF:-}" != 1 ] || [ "$n" -le 4 ] || n=4
  echo "$n"
}

lem_checkout_footprint() {
  local ids size
  ids="$(lem_ended 30 image ls --filter "label=$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --format '{{.ID}}' 2>/dev/null | sort -u)" || return 0
  size="$(xargs -r timeout -s KILL 30 docker image inspect --format '{{.Size}}' <<<"$ids" 2>/dev/null | awk '{s+=$1} END {printf "%.2f", s/1e9}')" || true
  echo "==> this checkout's images: $(grep -c . <<<"$ids") ($size GB nominal, shared layers counted in each); remove them with: scripts/e2e-clean.sh --mine --yes"
}

# lem_retried_record_ok COPIED DIR LOG: with LEM_RETRIED_PASS=report a test
# that passed only on retry does not fail the run, nor does one that asked for
# a navigation again, so its retried.json record is all that names it.
lem_retried_record_ok() {
  [ "${LEM_RETRIED_PASS:-}" = report ] || return 0
  local copied="$1" dir="$2" log="$3" n m j
  if [ "$copied" != 0 ]; then
    echo "lem: the runner's results were not copied out: a pass only on retry would go unrecorded" >&2
    return 1
  fi
  n="$(grep -cE '^(PASSED ONLY ON RETRY|NAVIGATION ASKED AGAIN):' "$log" 2>/dev/null)" || n=0
  [ "$n" -gt 0 ] || return 0
  j="$dir/retried.json"
  m=-1
  if [ -s "$j" ] && [ "$(head -c 1 "$j")" = '[' ] && [ "$(tr -d ' \n' <"$j" | tail -c 1)" = ']' ]; then
    m="$(grep -o '"passed_on_retry"' "$j" | wc -l)"
  fi
  if [ "$m" != "$n" ]; then
    echo "lem: $n test(s) passed only on retry or asked for a navigation again, and $j does not record them" >&2
    return 1
  fi
}

# lem_quarantine_record_ok DIR LOG: a quarantined test fails no run, so the
# record is all that names it (web/tests-runtime/tests/lib/deal.mjs).
lem_quarantine_record_ok() {
  local n m
  n="$(sed -nE 's/^deal: quarantined here: ([0-9]+), .*/\1/p' "$2")"
  [ -n "$n" ] || return 0
  m="$(jq length "$1/quarantine.json" 2>/dev/null)" || m=none
  [ "$m" = "$n" ] || {
    echo "lem: $n quarantined test(s) ran here, and $1/quarantine.json records $m: what they did would go unseen. Run it again; if it stays so, the runner's results are not copied out" >&2
    return 1
  }
}

# lem_checkout_gone PATH succeeds only on positive evidence that the checkout
# is gone. Exit 1: it exists; 2: cannot tell.
lem_checkout_gone() {
  local p="$1" parent
  case "$p" in /?*) ;; *) return 2 ;; esac
  p="${p%/}"
  parent="$(dirname -- "$p")"
  if [ -d "$parent" ] && [ -x "$parent" ] && [ ! -e "$p" ] && [ ! -L "$p" ]; then
    return 0
  fi
  if [ -d "$p" ] && [ -x "$p" ]; then
    [ -e "$p/.git" ] && return 1
    return 0
  fi
  return 2
}

# Output directories are deleted before a run and may point anywhere, so a
# path must be inside this checkout or a temporary directory and not hold the
# checkout or HOME, and a directory is deleted only if it carries
# LEM_OUT_MARKER. Parents created are never marked, so they are never emptied
# with whatever was put in them since.
LEM_OUT_MARKER=.lem-harness-out

lem_out_check() {
  local p r root ok=0 home checkout
  p="$1"
  [ -n "$p" ] || { echo "lem: empty output directory" >&2; return 1; }
  r="$(realpath -m -- "$p")" || { echo "lem: cannot resolve output directory $p" >&2; return 1; }
  checkout="$(realpath -m -- "$LEM_CHECKOUT")"
  home="$(realpath -m -- "${HOME:-/}")"
  for root in "$checkout" /tmp "${TMPDIR:-}" "${RUNNER_TEMP:-}"; do
    [ -n "$root" ] || continue
    root="$(realpath -m -- "$root")"
    [ "$root" = / ] && continue
    case "$r" in "$root"/?*) ok=1 ;; esac
  done
  if [ "$ok" = 0 ]; then
    echo "lem: refusing output directory $p ($r): not inside this checkout or a temporary directory" >&2
    return 1
  fi
  # The only check that stops a marked directory being emptied when it is
  # the checkout, HOME, or holds either.
  for root in "$checkout" "$home"; do
    if [ "$r" = "$root" ]; then
      echo "lem: refusing output directory $p ($r): it is $root" >&2
      return 1
    fi
    case "$root" in "$r"/*)
      echo "lem: refusing output directory $p ($r): it holds $root" >&2
      return 1 ;;
    esac
  done
  printf '%s\n' "$r"
}

lem_out_dir() {
  local r
  r="$(lem_out_check "$1")" || return 1
  if [ ! -e "$r" ] && [ ! -L "$r" ]; then
    mkdir -p -- "$r" || { echo "lem: cannot create $r" >&2; return 1; }
  fi
  if [ ! -d "$r" ] || [ -L "$r" ]; then
    echo "lem: refusing output directory $r: not a directory" >&2
    return 1
  fi
  if [ ! -e "$r/$LEM_OUT_MARKER" ]; then
    local entries
    entries="$(ls -A -- "$r")" || { echo "lem: refusing output directory $r: cannot list it" >&2; return 1; }
    if [ -z "$entries" ]; then
      : >"$r/$LEM_OUT_MARKER" || return 1
    else
      echo "lem: refusing output directory $r: it exists, is not empty and has no $LEM_OUT_MARKER (not made by these scripts). Remove it yourself, or choose another." >&2
      return 1
    fi
  fi
  printf '%s\n' "$r"
}

# lem_fresh_out PATH [DEFAULT]: an unmarked, non-empty DEFAULT (an older
# harness's output) is moved aside, never deleted.
lem_fresh_out() {
  local r entries old
  r="$(lem_out_check "$1")" || return 1
  if [ -n "${2:-}" ] && [ "$r" = "$(realpath -m -- "$2")" ] && [ -d "$r" ] && [ ! -L "$r" ] &&
    [ ! -e "$r/$LEM_OUT_MARKER" ]; then
    entries="$(ls -A -- "$r")" || { echo "lem: refusing output directory $r: cannot list it" >&2; return 1; }
    if [ -n "$entries" ]; then
      old="$r.old-$(date +%Y%m%d-%H%M%S)"
      [ ! -e "$old" ] || old="$old-$$"
      mv -- "$r" "$old" || { echo "lem: cannot move $r aside" >&2; return 1; }
      echo "==> $r held an older run's output (no $LEM_OUT_MARKER): moved to $old, not deleted" >&2
    fi
  fi
  r="$(lem_out_dir "$r")" || return 1
  [ -f "$r/$LEM_OUT_MARKER" ] || { echo "lem: $r lost its marker" >&2; return 1; }
  rm -rf --one-file-system -- "$r" || return 1
  lem_out_dir "$r"
}

# LEM_BUILDER comes from the environment, so nothing prunes or removes a
# builder without this mark.
LEM_BUILDER_MARK=LEM_HARNESS_BUILDER=1

lem_builder_is_ours() {
  local name="${1:-$LEM_BUILDER}"
  [ "$(docker buildx inspect "$name" 2>/dev/null | awk '/^Driver:/ {print $2; exit}')" = docker-container ] || return 1
  docker inspect "buildx_buildkit_${name}0" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null |
    grep -x "$LEM_BUILDER_MARK" >/dev/null
}

# Docker Hub refuses some of GitHub's runners outright, which no further attempt
# on the same runner gets past. So there, its images are asked for from
# Google's public cache of it first, with no account; what the cache lacks or
# fails to answer comes from Docker Hub as before. The digests the images are
# pinned by are checked whoever answers. LEM_HUB_MIRROR=0 leaves a run on
# Docker Hub alone; 1 gives the cache to a builder of Lem's own as well, which
# a release's does not have. Never on anyone's own machine, a self-hosted
# runner's included: it restarts the daemon.
LEM_HUB_MIRROR_HOST=mirror.gcr.io

lem_hub_mirror_on() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] &&
    [ "${LEM_HUB_MIRROR:-$LEM_BUILDER_DAEMON}" = 1 ]
}

lem_hub_mirror_set() {
  docker info --format '{{json .RegistryConfig.Mirrors}}' 2>/dev/null | grep -F "//$LEM_HUB_MIRROR_HOST" >/dev/null
}

# lem_hub_mirror fails no build: without the cache, Docker Hub is still there.
lem_hub_mirror() {
  lem_hub_mirror_on || return 0
  lem_hub_mirror_set && return 0
  local conf=/etc/docker/daemon.json old new running rc=1
  # The restart would stop them.
  running="$(docker ps -q)" && [ -z "$running" ] ||
    { echo "lem: containers are running; images come from Docker Hub alone" >&2; return 0; }
  old="$(mktemp)"
  new="$(mktemp)"
  sudo cat "$conf" >"$old" 2>/dev/null || echo '{}' >"$old"
  # A restart, not a reload: the daemon's BuildKit reads its mirrors once.
  if jq --arg m "https://$LEM_HUB_MIRROR_HOST" '."registry-mirrors" = [$m]' "$old" >"$new" &&
    sudo dockerd --validate --config-file "$new" >/dev/null 2>&1 &&
    sudo install -m 0644 "$new" "$conf"; then
    if sudo systemctl restart docker && lem_hub_mirror_set; then
      rc=0
    else
      { sudo install -m 0644 "$old" "$conf"; sudo systemctl reset-failed docker; sudo systemctl restart docker; } || true
    fi
  fi
  rm -f "$old" "$new"
  if [ "$rc" = 0 ]; then
    echo "==> Docker Hub's images: from $LEM_HUB_MIRROR_HOST first, then Docker Hub" >&2
  else
    echo "lem: could not set $LEM_HUB_MIRROR_HOST up; images come from Docker Hub alone" >&2
  fi
  return 0
}

# GitHub's runners come signed in to Docker Hub with an account of GitHub's.
# When Docker Hub refuses that account it refuses every pull, public images and
# those the cache has included, so they are asked for with no account, for a
# release's build too: who serves the images is the same. Never on anyone's own
# machine, whose sign-in is theirs.
lem_hub_logout() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || return 0
  docker logout >/dev/null 2>&1 || true
}

# Out of space in the middle of a run, Docker leaves a build half made and every
# other program on the machine without room.
LEM_DISK_MIN="${LEM_DISK_MIN:-10}" # GB
lem_disk_room() {
  local free
  free="$(df -Pk / | awk 'NR == 2 {print int($4 / 1048576)}')"
  [ "${free:-0}" -lt "$LEM_DISK_MIN" ] || return 0
  echo "lem: ${free:-an unknown number of} GB free on /, and a build may need $LEM_DISK_MIN: scripts/e2e-clean.sh --mine --yes removes what this checkout keeps in Docker, --stale --yes what removed checkouts left; LEM_DISK_MIN=<GB> before the command asks for less" >&2
  return 1
}

lem_builder() {
  lem_sweep
  lem_hub_logout
  lem_hub_mirror
  if [ "$LEM_BUILDER_DAEMON" = 1 ]; then
    [ "$(docker buildx inspect "$LEM_BUILDER" 2>/dev/null | awk '/^Driver:/ {print $2; exit}')" = docker ] && return 0
    echo "lem: builder $LEM_BUILDER is not the daemon's own (driver docker); set LEM_BUILDER to build on another" >&2
    return 1
  fi
  lem_disk_room || return 1
  if docker buildx inspect "$LEM_BUILDER" >/dev/null 2>&1; then
    lem_builder_is_ours && return 0
    echo "lem: builder $LEM_BUILDER exists and is not one these scripts created; set LEM_BUILDER to another name" >&2
    return 1
  fi
  local conf
  conf="$(mktemp)"
  cat >"$conf" <<EOF
[worker.oci]
  gc = true
  [[worker.oci.gcpolicy]]
    all = true
    keepBytes = $LEM_BUILD_CACHE_MAX
EOF
  if lem_hub_mirror_on; then
    printf '[registry."docker.io"]\n  mirrors = ["%s"]\n' "$LEM_HUB_MIRROR_HOST" >>"$conf"
  fi
  docker buildx create --name "$LEM_BUILDER" --driver docker-container \
    --driver-opt "env.$LEM_BUILDER_MARK" --buildkitd-config "$conf" --bootstrap >/dev/null
  local rc=$?
  rm -f "$conf"
  return "$rc"
}

lem_after_build() {
  docker image prune --force --filter "label=$LEM_LABEL" >/dev/null 2>&1 || true
  lem_builder_is_ours || return 0
  docker buildx prune --builder "$LEM_BUILDER" --force --max-used-space "$LEM_BUILD_CACHE_MAX" >/dev/null 2>&1 ||
    docker buildx prune --builder "$LEM_BUILDER" --force --keep-storage "$LEM_BUILD_CACHE_MAX" >/dev/null 2>&1 || true
}

lem_footprint() {
  local images cache
  images="$(docker image ls --filter "label=$LEM_LABEL" --format '{{.ID}}' | sort -u |
    xargs -r docker image inspect --format '{{.Size}}' | awk '{s+=$1} END {printf "%.2f", s/1e9}')"
  cache="$(docker buildx du --builder "$LEM_BUILDER" 2>/dev/null | awk '/^Total:/ {print $2}')"
  echo "lem images: ${images:-0} GB (sum of image sizes, shared base layers counted in each); builder $LEM_BUILDER cache: ${cache:-0}"
}

# For a script's clean-up. It lets no signal end it, nor does the trap that
# leads to it, from its first word on: a second one half way would leave the
# rest up, and one before it began would leave everything. So nothing but KILL
# ends it, and each step has a limit, for a daemon that does not answer.
# `timeout` starts the program, not the function above: the place is taken once,
# for all of it.
lem_ended() { timeout -s KILL "$1" docker "${@:2}"; } # SECONDS ARGS...
# lem_clean_place: one place for everything the clean-up removes. It says when
# it waits, so it is not to be silenced.
lem_clean_place() {
  LEM_CLEANING=1
  LEM_HOST_WAIT="$LEM_HOST_LAST" lem_host_enter --pace
  # Without one, the rest does not wait again.
  LEM_HOST_IN=1
}
# lem_clean CONTAINER... [-- NETWORK...]: in one place. lem_clean_alone: what
# has no network needs none.
lem_clean() {
  local c=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do c+=("$1"); shift; done
  lem_clean_place
  lem_clean_alone "${c[@]}"
  [ $# -le 1 ] || lem_ended 60 network rm "${@:2}" >/dev/null 2>&1 || true
}
lem_clean_alone() { [ $# = 0 ] || lem_ended 60 rm -f "$@" >/dev/null 2>&1 || true; }

# lem_teardown_project goes by the project label, so it works whatever state
# the run or the compose file's interpolation is in.
lem_teardown_project() {
  local rc=0 mine="$LEM_HOST_IN"
  # One place for all of it, as xargs calls docker itself.
  lem_host_enter --pace
  lem_teardown_up "$1" || rc=1
  [ "$mine" = 1 ] || lem_host_leave
  return "$rc"
}
lem_teardown_up() {
  local p="$1" label="label=com.docker.compose.project=$1" c v n left
  lem_ended 120 compose --project-name "$p" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  # A listing that fails is a failed teardown, never "nothing left".
  c="$(lem_ended 30 ps -aq --filter "$label")" && v="$(lem_ended 30 volume ls -q --filter "$label")" &&
    n="$(lem_ended 30 network ls -q --filter "$label")" ||
    { echo "lem: docker listing failed while tearing down $p" >&2; return 1; }
  xargs -r timeout -s KILL 60 docker rm -f <<<"$c" >/dev/null 2>&1
  xargs -r timeout -s KILL 60 docker volume rm -f <<<"$v" >/dev/null 2>&1
  xargs -r timeout -s KILL 60 docker network rm <<<"$n" >/dev/null 2>&1
  c="$(lem_ended 30 ps -aq --filter "$label")" && v="$(lem_ended 30 volume ls -q --filter "$label")" &&
    n="$(lem_ended 30 network ls -q --filter "$label")" ||
    { echo "lem: docker listing failed while checking the teardown of $p" >&2; return 1; }
  left="$(printf '%s\n%s\n%s\n' "$c" "$v" "$n" | grep -c . || true)"
  if [ "$left" != 0 ]; then
    echo "lem: $left containers, volumes or networks of $p are left" >&2
    return 1
  fi
}
