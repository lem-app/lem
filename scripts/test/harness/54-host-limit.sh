#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh after 12 (not); not run alone.
#
# The machine stays usable whatever runs on it (scripts/lib/build.sh): the
# limit on networks and what joins them, what a gone run leaves up, the
# containers' slice, and the guard on checkouts older than the limit.

HL="$(mktemp -d /tmp/ht-hl.XXXXXX)"
HL_LIB="$REPO/scripts/lib/build.sh"
HL_N=0
HL_PIDS=()
declare -A HL_PID=()
mkdir -p "$HL/bin"
# A docker that takes $HD/hold seconds, or until $HD/go is there where that
# says "go", and records when it starts and ends; its
# containers are in state $HD/state (running), and ps prints $HD/ps. An ip that
# takes $HD/slow seconds. And a sleep that is over at once and counts itself:
# a run that waits is known by its tries, not by the time they take.
cat >"$HL/bin/docker" <<'EOS'
#!/bin/bash
case "$1" in
  inspect) cat "$HD/state" 2>/dev/null || echo running; exit ;;
  ps) cat "$HD/ps" 2>/dev/null; exit ;;
esac
# All of it before the start is told: a test changes them once it sees that.
hold="$(cat "$HD/hold" 2>/dev/null)"
[ "$1 $2" != "run --cidfile" ] || echo c1 >"$3"
echo "start $*" >>"$HD/log"
if [ "$hold" = go ]; then until [ -e "$HD/go" ]; do /bin/sleep 0.02; done
elif [ -n "$hold" ]; then /bin/sleep "$hold"; fi
echo "end $*" >>"$HD/log"
EOS
cat >"$HL/bin/ip" <<'EOS'
#!/bin/bash
[ ! -s "$HD/slow" ] || /bin/sleep "$(cat "$HD/slow")"
EOS
cat >"$HL/bin/sleep" <<'EOS'
#!/bin/sh
echo >>"$HL_OUT.tries"
exec /bin/sleep 0.01
EOS
chmod +x "$HL/bin/docker" "$HL/bin/ip" "$HL/bin/sleep"

hl_ifaces() { # N: that many interfaces are up, from one moment to the next
  local d
  d="$(mktemp -d "$HD/net.XXXXXX")" && (cd "$d" && seq "$1" | xargs -r touch) && ln -s "$d" "$d.to" && mv -T "$d.to" "$HD/net"
}
hl_reset() { # a machine of its own, 40 interfaces up
  local p
  for p in "${HL_PIDS[@]}"; do kill -9 "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
  HL_PIDS=() HL_PID=() HL_N=$((HL_N + 1))
  export HD="$HL/$HL_N"
  mkdir -p "$HD" && mkdir -m 700 "$HD/dir" && : >"$HD/log"
  hl_ifaces 40
}
# A run of its own that sources the library and does $2; "done" in $HD/$1.
# Where listing the addresses is not what is tested (HL_LISTS), a machine too
# busy to start a program in time does not count.
hl_run() { # NAME COMMANDS
  LEM_MACHINE_DIR="$HD/dir" PATH="$HL/bin:$PATH" HL_OUT="$HD/$1" bash -c '. "$1" || exit 1
    LEM_HOST_NET="$HD/net"
    [ -n "${HL_LISTS:-}" ] || LEM_HOST_LIST_MS=5000
    eval "$2"; echo done >>"$HL_OUT"' _ "$HL_LIB" "$2" >/dev/null 2>"$HD/$1.err" &
  HL_PIDS+=("$!") HL_PID[$1]=$!
}
hl_held() { # every place is taken, by runs h1 to h3
  local i
  for i in 1 2 3; do hl_run "h$i" "${1:-} lem_host_enter; echo in >\"\$HL_OUT.in\"; exec /bin/sleep 120"; done
  for i in 1 2 3; do hl_until test -e "$HD/h$i.in" || return 1; done
}
hl_until() { local i; for i in $(seq 1 1000); do "$@" && return 0; /bin/sleep 0.02; done; return 1; }
hl_tries() { [ ! -e "$HD/$1.tries" ] || wc -l <"$HD/$1.tries"; }
# hl_sees NAME COMMAND...: until COMMAND succeeds; not once NAME has tried
# HL_MAX more times in vain, or has ended.
HL_MAX=60
hl_sees() {
  local name="$1" from i
  shift
  from="$(hl_tries "$name")"
  for i in $(seq 1 1000); do
    "$@" && return 0
    [ $(($(hl_tries "$name") + 0)) -lt $((from + HL_MAX)) ] && kill -0 "${HL_PID[$name]}" 2>/dev/null || { "$@"; return; }
    /bin/sleep 0.01
  done
  return 1
}
hl_has() { hl_sees "$1" grep -qsx done "$HD/$1"; }
hl_turned() { # NAME TRIES: it has tried that often by now, or is in, or has ended
  [ -e "$HD/$1" ] || ! kill -0 "${HL_PID[$1]}" 2>/dev/null || [ $(($(hl_tries "$1") + 0)) -ge "$2" ]
}
hl_waits() { # NAME: it is turned away five times more, and has not got in
  hl_until hl_turned "$1" $(($(hl_tries "$1") + 5)) && [ ! -e "$HD/$1" ] && kill -0 "${HL_PID[$1]}" 2>/dev/null
}

# What needs room on the machine waits on a full one; what does not, does not.
HL_STARTS=("docker network create --internal n" "docker compose --file f --project-name p up --detach" "docker compose -p p --profile run up"
  "docker run --rm img true")
HL_GOES=("docker run --detach --network n img" "docker run --rm --net=container:c img" "docker run --rm --network none img" "docker run --rm --network=none img" "docker ps -a" "docker network rm n"
  "docker compose --project-name p down --volumes" "docker compose -p p --profile run run --detach playwright" "docker compose -p p --profile up logs" "docker rm -f c")
hl_full() { # every start waits, and goes once there is room
  local c
  for c in "${HL_STARTS[@]}"; do
    hl_reset; hl_ifaces 200; hl_run a "$c"
    hl_waits a && [ ! -s "$HD/log" ] || { echo "did not wait: $c" >&2; return 1; }
    hl_ifaces 199; hl_has a && grep -q "^end " "$HD/log" || { echo "did not go on: $c" >&2; return 1; }
  done
}
check "host limit: at 200 interfaces what makes or joins a network waits, and goes on below it" hl_full
hl_goes() {
  local c
  for c in "${HL_GOES[@]}"; do
    hl_reset; hl_ifaces 200; hl_run a "$c"
    hl_has a || { echo "waited: $c" >&2; return 1; }
  done
}
check "host limit: ... and what a run already up goes on with, a teardown and what has no network do not wait" hl_goes
hl_slow() {
  hl_reset; echo 0.12 >"$HD/slow"; HL_LISTS=1 hl_run a "docker network create n"
  hl_waits a || return 1
  : >"$HD/slow"; HL_MAX=1000 hl_has a
}
check "host limit: a start waits while listing the machine's addresses is slow" hl_slow
HL_FAST='sleep() { SECONDS=$((SECONDS + 50)); command sleep 0; };' # a clock that runs with the tries
# One that runs for its first six tries: a wait to tell of, and never its end.
HL_MINUTE='tries=0; sleep() { case $((tries += 1)) in [1-6]) SECONDS=$((SECONDS + 10)) ;; esac; command sleep 0; };'
hl_says() {
  hl_reset; hl_ifaces 230
  hl_run a "$HL_FAST docker network create n"
  hl_sees a grep -q '^==> waiting for the network, for [0-9]* s: 230 network interfaces are up on this machine, and the limit is 200 (harness containers up: 0 of this checkout)$' "$HD/a.err"
}
check "host limit: one that waits says why" hl_says

hl_whose() { # whose they are: containers on a network, by checkout
  hl_reset; hl_ifaces 230
  printf '%s\n' "n|$LEM_CHECKOUT" "m|/else" "m|/else" "none|/else" >"$HD/ps"
  hl_run a "$HL_FAST docker network create n"
  hl_sees a grep -qF "(harness containers up: 1 of this checkout, 2 of /else)" "$HD/a.err"
}
check "host limit: ... and whose containers are up" hl_whose
hl_first() { # another checkout's runs have every place
  hl_reset; hl_held "LEM_CHECKOUT=/else;" || return 1
  hl_run a "$HL_FAST docker network create n"
  hl_sees a grep -q "are going on already (held by 0 of this checkout, 3 of /else. Another checkout's run is first: scripts/gate.sh --quick " "$HD/a.err"
}
check "host limit: ... and that another checkout's run is first, with what to run instead" hl_first
hl_gives_up() {
  hl_reset; hl_ifaces 230
  hl_run a "$HL_FAST docker network create n || echo \"code \$?\" >\"\$HL_OUT.code\""
  hl_has a && grep -qx "code 1" "$HD/a.code" && ! grep -q "network create" "$HD/log" &&
    grep -q '^lem: gave up after waiting 12[0-9][0-9] s to start on the network: 230 network interfaces are up' "$HD/a.err"
}
check "host limit: a start gives up after its longest wait, with the reason, and makes nothing" hl_gives_up
hl_never_down() { # a teardown never gives up its work
  hl_reset; hl_held || return 1
  hl_run a "$HL_FAST LEM_HOST_UP=${1:-0}; docker compose -p p ${2:-down}"
  hl_has a && grep -q "^end compose -p p ${2:-down}" "$HD/log" &&
    grep -q '^lem: going on uncounted after 12[0-9][0-9] s: 3 starts or teardowns are going on already (held by 3 of this checkout)$' "$HD/a.err"
}
check "host limit: ... and a teardown then goes on without a place, saying so" hl_never_down
check "host limit: ... and so does a later start of a run that has something up" hl_never_down 1 up
hl_once() { # a run with something up is not asked for room again
  hl_reset
  hl_run a 'docker network create n; until [ -e "$HD/full" ]; do sleep 0.05; done; docker compose -p p up; docker run --rm img'
  hl_until grep -qs "^end network create" "$HD/log" || return 1
  hl_ifaces 230; : >"$HD/full"; hl_has a
}
check "host limit: a run asks for room once, not again with something up" hl_once
hl_bridge() { # ... but one container that came and went is nothing up
  hl_reset
  hl_run a 'docker run --rm img; echo x >"$HL_OUT.one"; until [ -e "$HD/full" ]; do sleep 0.05; done; docker run --rm img'
  hl_until test -e "$HD/a.one" || return 1
  hl_ifaces 230; : >"$HD/full"; hl_waits a
}
check "host limit: ... and a container by itself, once ended, counts for nothing" hl_bridge

# What cannot be counted is not let through without a word.
hl_refused() { # COMMANDS PATTERN: the start fails with the reason; a teardown goes on
  hl_run a "$1 docker network create n; echo \"code \$?\" >\"\$HL_OUT.code\"; docker compose -p p down"
  hl_has a && grep -qx "code 1" "$HD/a.code" && grep -q "$2" "$HD/a.err" && grep -q "^lem: going on uncounted" "$HD/a.err" && ! grep -q "network create" "$HD/log" && grep -q "^end compose" "$HD/log"
}
hl_linked() { hl_reset; mv "$HD/dir" "$HD/real"; ln -s real "$HD/dir"; hl_refused "" "dir is not a directory of this user's own"; }
check "host limit: a link in place of the machine's directory fails a start with the reason" hl_linked
# /tmp is someone else's that this user may write into.
hl_owned() { hl_reset; [ ! -O /tmp ] && [ -w /tmp ] && hl_refused "LEM_MACHINE_DIR=/tmp;" "/tmp is not a directory of this user's own"; }
check "host limit: ... and so does someone else's" hl_owned
hl_unwritten() { hl_reset; mkdir "$HD/dir/start.1"; hl_refused "" "dir cannot be written"; }
check "host limit: ... and one whose files cannot be written" hl_unwritten
hl_unlisted() { # what cannot be measured is not taken for nothing
  hl_reset; hl_run a "$1 docker network create n; echo \"code \$?\" >\"\$HL_OUT.code\"; docker compose -p p down"
  hl_has a && grep -qx "code 1" "$HD/a.code" && grep -q "^lem: .*$2" "$HD/a.err" && ! grep -q "network create" "$HD/log" && grep -q "^end compose" "$HD/log"
}
check "host limit: ... and a machine whose interfaces cannot be counted" hl_unlisted 'LEM_HOST_NET=/nowhere;' "interfaces of this machine cannot be counted: /nowhere shows none"
hl_noip() {
  local rc=0
  mv "$HL/bin/ip" "$HL/ip"; mv "$BIN/ip" "$HL/ip.lib"
  ! command -v ip >/dev/null && hl_unlisted "" "ip does not run (install iproute2)" || rc=1
  mv "$HL/ip" "$HL/bin/ip"; mv "$HL/ip.lib" "$BIN/ip"
  return "$rc"
}
check "host limit: ... and one without the program that lists its addresses" hl_noip
hl_noflock() { hl_reset; hl_refused 'command() { [ "$*" != "-v flock" ] || return 1; builtin command "$@"; };' "flock is missing"; }
check "host limit: ... and a machine without flock" hl_noflock

hl_most() { # the most starts and teardowns that were going on at once
  awk '$1 == "start" {n++; if (n > m) m = n} $1 == "end" {n--} END {print m + 0}' "$HD/log"
}
hl_in_or_out() { grep -q "^start compose -p p$2 $1" "$HD/log" || [ $(($(hl_tries "$1$2") + 0)) -ge 5 ]; }
hl_paced() {
  local i
  hl_reset; echo go >"$HD/hold"
  for i in 1 2 3 4; do hl_run "up$i" "docker compose -p p$i up"; hl_run "down$i" "docker compose -p p$i down"; done
  # Each is in by now, or has been turned away time and again.
  for i in 1 2 3 4; do hl_until hl_in_or_out up "$i" && hl_until hl_in_or_out down "$i" || return 1; done
  : >"$HD/go"
  for i in 1 2 3 4; do hl_until test -e "$HD/up$i" && hl_until test -e "$HD/down$i" || return 1; done
  [ "$(hl_most)" -le 3 ] && [ "$(grep -c ^end "$HD/log")" = 8 ]
}
check "host limit: of eight starts and teardowns at once, never more than three go on together" hl_paced
hl_killed() {
  hl_reset; hl_held || return 1
  hl_run a "docker network create n"; hl_waits a || return 1
  kill -9 "${HL_PIDS[1]}"; wait "${HL_PIDS[1]}" 2>/dev/null; hl_has a
}
check "host limit: a run killed outright gives its place back" hl_killed
hl_free() { # those that wait for room leave the places to a teardown
  local i
  hl_reset; hl_ifaces 200
  for i in 1 2 3 4; do hl_run "w$i" "docker network create n"; done
  hl_until eval '[ "$(cat "$HD"/w?.tries 2>/dev/null | wc -l)" -ge 8 ]' || return 1
  hl_run a "docker compose -p p down"
  hl_has a && [ ! -e "$HD/w1" ]
}
check "host limit: starts that wait for room keep no teardown waiting" hl_free
hl_long() { # a container in the foreground holds its place for its start, not its life
  local i
  hl_reset; echo 30 >"$HD/hold"; echo created >"$HD/state"
  for i in 1 2 3; do hl_run "r$i" "docker run --rm --network n img"; done
  hl_until eval '[ "$(grep -c ^start "$HD/log")" = 3 ]' || return 1
  : >"$HD/hold"; hl_run a "docker network create n"
  hl_waits a || { echo "its place was given up before it had started" >&2; return 1; }
  echo running >"$HD/state"; hl_has a
}
check "host limit: a run holds its place until its container is started, however long, and no longer" hl_long
hl_unheld() { # neither one that ended before anybody looked, nor one killed, keeps it
  local i
  hl_reset; echo created >"$HD/state"
  # Their scripts go on with other things.
  for i in 1 2 3 4; do hl_run "q$i" 'docker run --rm --network n img; echo x >"$HL_OUT.on"; exec /bin/sleep 120'; hl_sees "q$i" test -e "$HD/q$i.on" || return 1; done
  echo 30 >"$HD/hold"
  for i in 1 2 3; do hl_run "r$i" "docker run --rm --network n img"; done
  hl_until eval '[ "$(grep -c ^start "$HD/log")" = 7 ]' || return 1
  : >"$HD/hold"
  for i in 1 2 3; do kill -9 "${HL_PIDS[-$i]}"; wait "${HL_PIDS[-$i]}" 2>/dev/null; done
  hl_run a "docker network create n"; hl_has a && hl_until eval '[ -z "$(ls -d "$HD"/dir/run.* 2>/dev/null)" ]'
}
check "host limit: ... nor does one that has ended or was killed, and it leaves nothing behind" hl_unheld

# A gate's checks and e2e's lanes write to logs of their own: their waits are
# told where the person looks.
hl_told() {
  local i
  hl_reset; hl_ifaces 230; mkdir "$HD/waits"
  export LEM_WAITS="$HD/waits"
  for i in 1 2; do hl_run "w$i" "$HL_MINUTE E2E_LANE=smoke; docker network create n"; done
  unset LEM_WAITS
  hl_sees w1 test -e "$HD/waits/${HL_PID[w1]}" && hl_sees w2 test -e "$HD/waits/${HL_PID[w2]}" || return 1
  hl_run gate 'exec 2>&1 >"$HD/gate.out"; lem_waits "$HD/waits"; until [ -e "$HD/stop" ]; do /bin/sleep 0.05; done; kill "$LEM_WAITS_PID"'
  hl_until grep -qsE '^==> waiting for the network: .* \(2, for [0-9]+ s\): 230 network interfaces are up' "$HD/gate.out" || return 1
  hl_ifaces 40
  hl_has w1 && hl_has w2 && hl_until grep -qx "==> nothing waits now" "$HD/gate.out" && [ -z "$(ls -A "$HD/waits")" ] && : >"$HD/stop" && hl_has gate
}
check "host limit: waits in logs of their own are told by the script that runs them, and their end" hl_told
check "host limit: gate.sh and e2e.sh do so" test "$(grep -c '^lem_waits "\$LOGS/waits"$' scripts/gate.sh)$(grep -c '^  \[ -n "\${LEM_WAITS:-}" \] || lem_waits "\$OUT/waits"$' scripts/e2e.sh)" = 11
hl_vanishes() { # a note taken back as it is read does not end the telling
  hl_reset; mkdir -p "$HD/waits/$$"
  hl_run gate 'set -euo pipefail; exec 2>&1 >"$HD/gate.out"; lem_waits "$HD/waits"; until [ -e "$HD/stop" ]; do /bin/sleep 0.05; done; kill "$LEM_WAITS_PID"'
  # It reads every few tries: this one's note, a directory, cannot be read.
  hl_until hl_turned gate 3 || return 1
  rmdir "$HD/waits/$$"; echo "$EPOCHSECONDS|x|why|the network" >"$HD/waits/$$"
  hl_sees gate grep -qs '^==> waiting for the network: x (1, for ' "$HD/gate.out" && : >"$HD/stop" && hl_has gate
}
check "host limit: ... and a note taken back as it is read does not end that" hl_vanishes
hl_nomktemp() { # a start that cannot be followed says so
  hl_reset; hl_run a 'mktemp() { return 1; }; docker run --rm --network n img'
  hl_has a && grep -q "^end run .*--network n img" "$HD/log" && grep -q "^lem: whether this container has started cannot be told" "$HD/a.err"
}
check "host limit: a start that cannot be followed to its end says so" hl_nomktemp
hl_reaps() { # killed outright, what is to go goes, in its turn
  local to
  hl_reset
  hl_run a 'LEM_CHECKOUT_LABEL=x; lem_reaper "docker compose -p \"\$1\" down; echo reaped >\"\$2\"" "p q" "$HD/reaped"; echo in >"$HL_OUT.in"; exec /bin/sleep 60'
  hl_until test -e "$HD/a.in" || return 1
  hl_held || return 1
  # Its reaper counts on under its name: ten tries on, it has seen the end.
  to=$(($(hl_tries a) + 10))
  kill -9 "${HL_PIDS[0]}"; wait "${HL_PIDS[0]}" 2>/dev/null
  hl_until eval '[ -e "$HD/reaped" ] || [ "$(hl_tries a)" -ge "$to" ]'
  [ ! -e "$HD/reaped" ] || { echo "it did not wait for its turn" >&2; return 1; }
  kill -9 "${HL_PIDS[1]}"; wait "${HL_PIDS[1]}" 2>/dev/null
  hl_until test -e "$HD/reaped" && grep -qx "end compose -p p q down" "$HD/log"
}
check "host limit: the teardown of a script killed outright takes its turn too" hl_reaps
hl_left() { # N: a run that is gone left N containers up
  local pid
  sleep 60 & pid=$!
  lem_proc_start "$pid"; kill -9 "$pid"; wait "$pid" 2>/dev/null
  seq -f "${LEM_RUN%/*/*}/$pid/$REPLY|container|c%g|" "$1" >"$HD/ps"
}
hl_wakes() { # what holds a start back may be what a gone run left up
  hl_reset; hl_ifaces 230; hl_left 2
  hl_run a "$HL_FAST docker network create n"
  hl_sees a grep -qs "^end rm -f c2" "$HD/log"
}
check "host limit: a start that waits removes what gone runs left up" hl_wakes
hl_ends() { # ... and its own wait is no longer for it: no place is free for that either
  hl_reset; hl_left 5; hl_held || return 1
  hl_run a "$HL_FAST docker network create n"
  hl_until hl_turned a 100
  [ "$(hl_tries a)" -lt 40 ] && grep -q "^lem: gave up after waiting 12" "$HD/a.err" && ! grep -q "^start rm" "$HD/log"
}
check "host limit: ... and still gives up after its longest wait, whatever there is to remove" hl_ends
hl_downs() { # a whole teardown is one place
  hl_reset
  hl_run a 'lem_ended() { echo "$LEM_HOST_IN $2" >>"$HL_OUT.in"; }; xargs() { cat >/dev/null; }; lem_teardown_project p; echo "$LEM_HOST_IN" >>"$HL_OUT.in"'
  hl_has a && [ "$(sort -u "$HD/a.in" | paste -sd' ')" = "0 1 compose 1 network 1 ps 1 volume" ]
}
check "host limit: a project is torn down in one place, given back" hl_downs
hl_ci() { hl_reset; hl_ifaces 500; hl_run a 'export GITHUB_ACTIONS=true; docker network create n; docker compose -p p up'; hl_has a && [ -z "$(ls -A "$HD/dir")" ]; }
check "host limit: on a CI runner nothing waits and nothing is written" hl_ci
hl_status() { hl_reset; hl_run a 'command() { [ "$1" != docker ] || return 7; builtin command "$@"; }; docker network create n; [ $? = 7 ] || exit; docker run --network none i; [ $? = 7 ] || exit'; hl_has a; }
check "host limit: docker's own exit code comes back" hl_status

hl_plant() { # NAME SED TEST
  sed "$2" scripts/lib/build.sh >"$HL/build.sh"
  if cmp -s scripts/lib/build.sh "$HL/build.sh"; then bad "host limit guard: $1 (the plant changed nothing)"; return; fi
  HL_LIB="$HL/build.sh"
  if "$3" 2>/dev/null; then bad "host limit guard: $1 fails"; else ok "host limit guard: $1 fails"; fi
  HL_LIB="$REPO/scripts/lib/build.sh"
}
hl_plant "no limit on interfaces" 's/^  if \[ "\${#n\[@\]}" -ge "\$LEM_HOST_IFACES" \]; then$/  if false; then/' hl_full
hl_plant "compose up not held" 's/up) how=start ;;/up) how=pace ;;/' hl_full
hl_plant "a container by itself not held" 's/^        \*) how=start hold=1 ;;$/        *) ;;/' hl_full
hl_plant "a run on its own network held for room" 's/how=pace hold=1 ;;$/how=start hold=1 ;;/' hl_goes
hl_plant "room asked for again" 's/^  \[ "\$LEM_HOST_UP" = 0 \] || pace=--pace$//' hl_once
hl_plant "no longest wait" 's/^LEM_HOST_WAIT=1200$/LEM_HOST_WAIT=99999999/' hl_gives_up
hl_plant "someone else's directory written into" 's/ || \[ ! -O "\$d" \] || \[ ! -w "\$d" \]; then$/; then/' hl_owned
hl_plant "going on uncounted without a word" 's/^        echo "lem: going on uncounted after .*$//' hl_never_down
hl_plant "no ip taken for a quick one" 's/^  case "\$rc" in 126 | 127) .*$//' hl_noip
hl_plant "a wait that sweeps nothing" 's/^      \[ "\$LEM_CLEANING" = 1 \] || lem_sweep$//' hl_wakes
hl_plant "a sweep that waits for places" 's/^    \[ -n "\$left" \] \&\& lem_host_try "\$d" || exit 0$/    [ -n "$left" ] || exit 0/' hl_ends
hl_plant "a place held for one that has ended" 's/^  while \[ -d "\$1" \] \&\& kill -0 "\$2"; do$/  while kill -0 "$2"; do/' hl_unheld
hl_plant "a note that vanishes ending the telling" 's/ cat -- "\$f" 2>\/dev\/null || true$/ cat -- "$f" 2>\/dev\/null/' hl_vanishes
hl_plant "a link written into" 's/^  if \[ -L "\$d" \] || \[ ! -d "\$d" \] .*$/  if [ ! -d "$d" ]; then/' hl_linked
hl_plant "no flock and no word" 's/^    return 2$/    return 1/' hl_noflock
hl_plant "a place given back before the start" 's/^      \[ "\$state" != created \] && return 0$/      return 0/' hl_long
hl_plant "waits told to nobody" 's/^      lem_wait_note .*$//' hl_told
hl_plant "a reaper out of turn" 's/^  carry="\$(declare -f docker /  carry="$(declare -f /' hl_reaps
hl_plant "a teardown held for room" 's/run | down) how=pace/run | down) how=start/' hl_goes
hl_plant "no limit on the listing" 's/^  \[ "\$s" -lt "\$LEM_HOST_LIST_MS" \] ||.*$/  true/' hl_slow
hl_plant "more places" 's/^LEM_HOST_STARTS=3$/LEM_HOST_STARTS=8/' hl_paced
hl_plant "teardowns without a place" 's/run | down) how=pace/run) how=pace/' hl_paced
hl_plant "a place kept while waiting for room" 's/why="\$REPLY"; lem_host_leave; }$/why="$REPLY"; \/bin\/sleep 30; }/' hl_free
hl_plant "a place kept for a run's whole life" 's/^    lem_host_leave$/    true/' hl_long
hl_plant "a teardown in no place" 's/^  lem_host_enter --pace$//' hl_downs
hl_plant "a CI runner held too" 's/ && \[ "\${GITHUB_ACTIONS:-}" != true \] || return 1$/ || return 1/' hl_ci

# What a gone run left up, which would hold every start back. The fake docker
# lists four runs' containers and networks: one gone, one alive (this
# process), one of another process namespace and one of another boot.
hl_reset
sleep 60 & HL_GONE=$!
lem_proc_start "$HL_GONE"
HL_RUN="$LEM_RUN"
HL_AT="${HL_RUN%/*/*}"
HL_GONE_RUN="$HL_AT/$HL_GONE/$REPLY"
kill -9 "$HL_GONE"; wait "$HL_GONE" 2>/dev/null
HL_OTHER_NS="${HL_RUN%%/*}/1/$HL_GONE/5"
HL_OTHER_BOOT="00000000-0000-0000-0000-000000000000/${HL_AT#*/}/$HL_GONE/5"
hl_sweeps() { # LIBRARY: it removes what the gone run left, and that alone
  fake_reset
  {
    echo "$HL_GONE_RUN|container|c-gone|"
    echo "$HL_RUN|container|c-live|"
    echo "$HL_OTHER_NS|container|c-ns|"
    echo "$HL_OTHER_BOOT|container|c-boot|"
    echo "|container|c-none|"
    echo "kept|container|c-kept|"
  } >"$FAKE/ps_ids"
  {
    echo "$HL_GONE_RUN|network|n-gone|"
    echo "$HL_GONE_RUN|network|n-proj|lem-rt-abc-1"
    echo "$HL_GONE_RUN|network|n-else|someone-elses"
    echo "$HL_RUN|network|n-live|lem-rt-live-1"
    echo "$HL_OTHER_NS|network|n-ns|lem-rt-ns-1"
  } >"$FAKE/networks"
  (
    LEM_MACHINE_DIR="$HD/dir"
    . "$1"
    LEM_RUN="$HL_RUN"
    # One place for all of it.
    lem_teardown_project() { echo "REMOVAL: project $1$([ "$LEM_HOST_IN" = 1 ] || echo " in no place")" >>"$FAKE/calls"; }
    lem_sweep
  ) 2>"$HD/err"
  [ "$(sed -n 's/^REMOVAL: //p' "$FAKE/calls" | sort | paste -sd';')" = "network rm n-gone;project lem-rt-abc-1;rm -f c-gone" ]
}
check "sweep: what a gone run left up goes; a live run's, another namespace's or boot's, and what is not Lem's stay" hl_sweeps scripts/lib/build.sh
check "sweep: ... saying so, once" test "$(grep -c "removing what a run that is gone left up (process $HL_GONE)" "$HD/err")" = 1
hl_sweep_plant() { # NAME SED
  sed "$2" scripts/lib/build.sh >"$HL/build.sh"
  if cmp -s scripts/lib/build.sh "$HL/build.sh"; then bad "sweep guard: $1 (the plant changed nothing)"; return; fi
  check "sweep guard: $1 fails" not hl_sweeps "$HL/build.sh"
}
hl_sweep_plant "a run of another namespace or boot taken for gone" 's/^  \[ "\$at" = "\${LEM_RUN%\/\*\/\*}" \] && lem_proc_start 1 || return 1$//'
hl_sweep_plant "a sweep in no place" 's/ \&\& lem_host_try "\$d" || exit 0$/ || exit 0/'
hl_sweep_plant "a live run taken for gone" 's/^  ! lem_proc_start "\$pid" || .*/  true/'
hl_sweep_plant "a project not Lem's torn down" 's/^        "network lem-"\*)/        "network "*)/'
check "sweep: every harness that builds sweeps first" bash -c 'sed -n "/^lem_builder() {/,/^}/p" scripts/lib/build.sh | sed -n 2p | grep -qx "  lem_sweep"'

# Every container is in the slice and names its run.
hl_reset
hl_labelled() {
  hl_run a 'LEM_CGROUP=lem-tests.slice; docker run --rm --network none img; docker create img; docker network create n'
  hl_run k 'LEM_OWNER=kept; docker run --rm --network none keep; docker network create keep'
  hl_has k && [ "$(grep -cE '^start .*--label org\.lem\.run=kept (--ulimit core=0 --rm --network none )?keep$' "$HD/log")" = 2 ] || return 1
  hl_has a && [ "$(grep -cE '^start (run|create) --cgroup-parent lem-tests\.slice --label org\.lem\.run=[^ ]+/[0-9]+ ' "$HD/log")" = 2 ] &&
    grep -qE '^start network create --label org\.lem\.run=[^ ]+/[0-9]+ n$' "$HD/log"
}
check "slice: a harness's docker run and create name the slice and the run, a network the run" hl_labelled
hl_coreless() { [ "$(grep -cE '^start (run|create) .*--ulimit core=0 ' "$HD/log")" = 3 ]; }
check "core files: a harness's docker run and create leave no core file" hl_coreless
hl_noslice() { hl_reset; hl_run a 'LEM_CGROUP=; docker run --rm --network none img'; hl_has a && ! grep -q cgroup-parent "$HD/log"; }
check "slice: none where there is no systemd, or on CI" hl_noslice
# Each service of a compose file is in it, or merges an anchor that is.
HL_SLICE='cgroup_parent: "${LEM_CGROUP:-}"'
HL_NO_CORE='ulimits: { core: 0 }'
hl_compose() { # FILE [LINE]: services that are not, or have not that line
  awk -v line="${2:-$HL_SLICE}" '
    /^x-[a-z-]+: &/ {top = $2; sub(/^&/, "", top); svc = ""; next}
    /^services:/ {on = 1; top = ""; next}
    /^[a-z]/ {top = ""; on = 0; next}
    on && /^  [a-z0-9-]+:$/ {svc = $1; sub(/:$/, "", svc); all[svc] = 1; next}
    /^ +<<: \*/ {a = $2; sub(/^\*/, "", a); if (top != "") up[top] = a; else if (svc != "" && $0 ~ /^    <</) up["s:" svc] = a}
    {s = $0; sub(/^ +/, "", s)}
    s == line {if (top != "") has[top] = 1; else if (svc != "") has["s:" svc] = 1}
    END {n = 0; for (s in all) {n++; k = "s:" s; while (k != "" && !(k in has)) k = up[k]; if (k == "") print s}; if (n < 4) print "too few services read: " n}' "$1" || echo unread
}
for f in /work/carriers/web/tests-runtime/compose.yaml /work/carriers/e2e/compose.yaml; do
  check "slice: every service of ${f#/work/carriers/} is in it [$(hl_compose "$f" | paste -sd' ')]" test -z "$(hl_compose "$f")"
  sed '0,/^    cgroup_parent: /{/^    cgroup_parent: /d}' "$f" >"$HL/c.yaml"
  check "slice guard: a service of ${f#/work/carriers/} without it is found" test "$(hl_compose "$HL/c.yaml")" = certs
  check "sweep: each network of ${f#/work/carriers/} names its run" test "$(grep -c '^        - subnet: ' "$f")" = "$(grep -cxF '    labels: { org.lem.run: "${LEM_RUN:-}" }' "$f")"
done
# bcontrol is built and never run.
for f in /work/carriers/web/tests-runtime/compose.yaml /work/carriers/e2e/compose.yaml /work/carriers/deploy/test/world.yaml /work/carriers/deploy/test/peers.yaml; do
  check "core files: no service of ${f#/work/carriers/} leaves a core file" test -z "$(hl_compose "$f" "$HL_NO_CORE" | grep -vx bcontrol)"
  sed '/^x-/,/^$/{/^  ulimits: /d}' "$f" >"$HL/c.yaml"
  check "core files guard: services of ${f#/work/carriers/} without the limit are found" test -n "$(hl_compose "$HL/c.yaml" "$HL_NO_CORE" | grep -vx bcontrol)"
done
# A docker run or network that goes round the function: another program's
# child, or a script without the library. One with no network is let be.
hl_bypass() { # DIR: the scripts that hold one
  local f
  for f in $(find "$1" -name '*.sh' -not -path '*/test/*' -not -path '*/hooks/*' -not -path '*/lib/*'); do
    ! grep -E '(exec|command|env|nohup|setsid|xargs|timeout)( +[^ |;&]+)* +docker +(run|network create|compose [^|;&]*(up|run))( |$)' "$f" | grep -v -- '--network none' >/dev/null || echo "$f"
  done
  for f in $(grep -lE '(^|[^a-z`-])docker +(run|create|network create) +(-|")' $(find "$1" -name '*.sh' -not -path '*/test/*' -not -path '*/hooks/*' -not -path '*/lib/*')); do
    grep -q '^ *\. .*lib/build\.sh"$' "$f" || echo "$f"
  done
}
check "host limit: no script's docker goes round it [$(hl_bypass scripts | paste -sd' ')]" test -z "$(hl_bypass scripts)"
mkdir -p "$HL/by"
printf 'timeout 5 docker run --rm x\n' >"$HL/by/a.sh"; printf 'docker run --rm x\n' >"$HL/by/b.sh"
printf '. "$R/scripts/lib/build.sh"\ndocker run --rm x\nexec docker run --network none x\n' >"$HL/by/c.sh"
check "host limit guard: one that goes round it is found" test "$(hl_bypass "$HL/by" | sed 's#.*/##' | sort -u | paste -sd' ')" = "a.sh b.sh"

# Where docker is that function, `command -v` names it and no program: a
# stand-in on the PATH that hands on to it by that name runs itself for good.
hl_named() { grep -rlE '(command -v|type -p|which) docker\)' "$1" --include='*.sh' | xargs -r grep -lE '^ *\. .*lib/build\.sh"$' | grep -v '/test/' || true; }
check "host limit: no script takes docker's function for its program [$(hl_named scripts | paste -sd' ')]" test -z "$(hl_named scripts)"
printf '. "$R/scripts/lib/build.sh"\nd="$(command -v docker)"\n' >"$HL/by/d.sh"
check "host limit guard: one that does is found" test "$(hl_named "$HL/by" | sed 's#.*/##')" = d.sh

check "host limit: lem_make_network, which reads what docker says of its network, takes its place where a wait is seen" \
  test "$(sed -n '/^lem_make_network() {/,/^}/p' scripts/lib/build.sh | grep -oE 'lem_host_(enter|leave)|docker network create' | paste -sd' ')" = "lem_host_enter docker network create lem_host_leave"

# The runtime suite takes a topology down as its runner ends, so its own next
# one has room; and each is checked for containment, whichever container it is.
hl_topology() { # SCRIPT
  sed -n '/^topology() {/,/^}$/p' "$1" >"$HL/topology"
  sed -n '/^collect() {/,/^}$/p' "$1" >"$HL/collect"
  grep -qxF '  collect "$i" "$(cat "$STATE/$i.code")"' "$HL/topology" && grep -qF 'lem_teardown_project "$(project_of "$i")"' "$HL/collect" &&
    awk '/^  lem_host_enter \|\| return 1$/ {e = NR} /up --detach/ {u = NR} /^  lem_host_leave$/ {l = NR} END {exit !(e && e < u && u < l)}' "$HL/topology" &&
    grep -qxF '  check_containment "$i" || return 1' "$HL/topology"
}
check "host limit: a runtime topology starts in its place and goes as its runner ends" hl_topology scripts/runtime-e2e.sh
hl_contained() ( # SCRIPT CONTAINERS: "name privileged mode ports mounts", one a line
  docker() { case "$1" in network) echo true ;; inspect) sed -n "${!#}p" "$HL/containers" ;; esac; }
  rt() { seq "$(wc -l <"$HL/containers")"; }
  project_of() { echo p; }
  printf '%s\n' "$2" >"$HL/containers"
  eval "$(sed -n '/^check_containment() {/,/^}$/p' "$1")"
  check_containment 1 2>/dev/null || return 1
)
HL_GOOD='/a false p_rt 0 volume
/b false container:x 0
/c false none 0 volume'
check "containment: a runtime topology as it is made passes" hl_contained scripts/runtime-e2e.sh "$HL_GOOD"
for l in "/b true p_rt 0" "/b false host 0" "/b false p_rt 1" "/b false p_rt 0 bind"; do
  check "containment: [$l] among good ones is refused" not hl_contained scripts/runtime-e2e.sh "/a false p_rt 0
$l
/c false none 0"
done
sed '/^check_containment() {/,/^}$/s/^    } || return 1$/    }/' scripts/runtime-e2e.sh >"$HL/rt.sh"
check "containment guard: only the last container counting is seen" hl_contained "$HL/rt.sh" "/a false p_rt 0
/b true p_rt 0
/c false none 0"

# The guard on agents' commands: a checkout whose scripts are older than the
# limit makes no networks.
HG="$HL/guard"
mkdir -p "$HG/new/scripts/lib" "$HG/new/.worktrees/old/scripts/lib" "$HG/else"
cp scripts/lib/build.sh "$HG/new/scripts/lib/build.sh"
sed 's/^lem_host_enter() {/lem_host_other() {/' scripts/lib/build.sh >"$HG/new/.worktrees/old/scripts/lib/build.sh"
hl_guard() { # DIR COMMAND: the guard's exit code
  (cd "$1" && HOME="$HG/new" PATH=/usr/bin:/bin bash "${HG_SCRIPT:-$REPO/scripts/hooks/pipeline-guard.sh}" --command "$2") 2>"$HL/guard.err"
}
hl_guard_refuses() { hl_guard "$@"; [ $? = 2 ] && grep -q "git fetch origin && git merge origin/main" "$HL/guard.err"; }
OLD="$HG/new/.worktrees/old"
mkdir -p "$OLD/web/src"
: >"$OLD/.git"; mkdir "$HG/new/.git"
# A checkout inside the older one, as worktrees lie in the main one.
mkdir -p "$OLD/.worktrees/x/web"; : >"$OLD/.worktrees/x/.git"
for s in gate runtime-e2e e2e rt-box burn-in bundle-test preview term-bench; do
  check "guard: refused in an older checkout: $s.sh" hl_guard_refuses "$OLD" "scripts/$s.sh a"
  check "guard: allowed in one that has the limit, such as a release's: $s.sh" hl_guard "$HG/new" "scripts/$s.sh --full-local a"
done
check "guard: ... telling who cannot merge main what to do" grep -q 'gh pr checks <number>.*scripts/go-test.sh' <(hl_guard "$OLD" "scripts/e2e.sh"; cat "$HL/guard.err")
# However it is called, and wherever from.
while IFS='|' read -r d c; do
  check "guard: refused in an older checkout: $c" hl_guard_refuses "$d" "$c"
done <<EOT
$OLD|./scripts/rt-box.sh own-tab
$OLD|bash scripts/rt-box.sh own-tab
$OLD|bash -x ./scripts/rt-box.sh own-tab
$OLD|bash -c 'scripts/rt-box.sh own-tab'
$OLD|/usr/bin/env bash scripts/rt-box.sh own-tab
$OLD|env RT_BOX_SHARDS=2 scripts/rt-box.sh own-tab
$OLD|E2E_LANES=smoke timeout 600 scripts/e2e.sh >x.log 2>&1
$OLD|(scripts/rt-box.sh own-tab)
$OLD|out="\$(scripts/rt-box.sh own-tab)"
$OLD|nohup setsid scripts/gate.sh --quick &
$OLD|echo own-tab | xargs scripts/rt-box.sh
$OLD|echo own-tab | xargs -n 1 -P2 bash scripts/rt-box.sh
$OLD|scripts/e2e.sh -h
$OLD|scripts/rt-box.sh own-tab --plan
$OLD|(cd $HG/new && git status); scripts/rt-box.sh own-tab
$OLD|bash -c 'cd $HG/new'; scripts/rt-box.sh own-tab
$OLD|x="\$(cd $HG/new && pwd)"; scripts/rt-box.sh own-tab
$HG/new|W=$OLD; cd "\$W" && scripts/e2e.sh
$HG/new|W=$OLD && cd "\${W}/web" && ../scripts/e2e.sh
$HG/new|export R=$HG/new; cd -- \$R/.worktrees/old && scripts/e2e.sh
$HG/new|W=$OLD; bash "\$W/scripts/e2e.sh"
$HG/new|cd ~/.worktrees/old && scripts/e2e.sh
$OLD|git status; true && scripts/rt-box.sh own-tab | tail -3
$OLD/web/src|../../scripts/rt-box.sh own-tab
$OLD/scripts|./rt-box.sh own-tab
$OLD/scripts|bash rt-box.sh own-tab
$HG/new|cd .worktrees/old && scripts/runtime-e2e.sh keybar
$HG/new|cd $OLD; git status; scripts/burn-in.sh specs/a.spec.ts
$HG/new|(cd $OLD/scripts && bash e2e.sh)
$HG/new|bash -c 'cd $OLD && scripts/rt-box.sh own-tab'
$HG/new|env -C $OLD scripts/e2e.sh
$HG/new|W=$OLD bash -c 'cd \$W && scripts/e2e.sh'
$OLD/web|cd \$(git rev-parse --show-toplevel) && scripts/e2e.sh
$OLD|cd "\$(git rev-parse --show-toplevel)/web" && ../scripts/e2e.sh
$HG/new|cd $OLD; cd $HG/new; cd - && scripts/e2e.sh
$OLD|(cd $HG/new && git merge origin/main); scripts/e2e.sh
$OLD|git merge origin/other && scripts/e2e.sh
$OLD/.worktrees/x|git merge origin/main && ../../scripts/e2e.sh
$OLD|(cd .worktrees/x/web && git merge origin/main); scripts/e2e.sh
$HG/else|$OLD/scripts/rt-box.sh own-tab
$HG/else|bash $OLD/scripts/rt-box.sh own-tab
EOT
while IFS='|' read -r d c; do
  check "guard: allowed: $c" hl_guard "$d" "$c"
done <<EOT
$OLD|cd $HG/new && scripts/rt-box.sh own-tab
$OLD|scripts/go-test.sh -run TestX ./internal/cp
$OLD|bash scripts/go-test.sh
$OLD|scripts/dev.sh
$OLD|scripts/harness-test.sh
$OLD|scripts/e2e-clean.sh --mine --yes
$OLD|scripts/gate.sh --dry-run
$OLD|scripts/burn-in.sh --plan
$OLD|scripts/rt-box.sh --help
$HG/new|(cd $OLD && git status); scripts/rt-box.sh own-tab
$HG/new|(cd $OLD; (cd web); pwd) && cd web/.. && scripts/rt-box.sh own-tab
$OLD|W=$HG/new; cd "\$W" && scripts/e2e.sh
$OLD|cd "\$SOMEWHERE" && scripts/e2e.sh
$OLD|git merge origin/main
$OLD|git fetch origin && git merge origin/main && scripts/rt-box.sh a
$OLD/web|git merge origin/main && ../scripts/rt-box.sh a
$OLD|env -C $HG/new scripts/e2e.sh
$OLD|bash -n scripts/e2e.sh
$HG/new|pushd $OLD; git status; popd; scripts/e2e.sh
$HG/new|cd $OLD; git status; cd -; scripts/e2e.sh
$HG/new|cd $OLD && git status; cd "\$OLDPWD" && scripts/e2e.sh
$HG/new|env -C $OLD git status; scripts/e2e.sh
$HG/new|W=$OLD bash -c 'cd \$W'; cd "\$W"; cd $HG/new; scripts/e2e.sh
$OLD|grep -n x scripts/rt-box.sh
$HG/else|scripts/rt-box.sh own-tab
EOT
sed 's/^  \[ -f "\$lib" \] || return 0$/  return 0/' scripts/hooks/pipeline-guard.sh >"$HL/pipeline-guard.sh"
cp scripts/hooks/guard-lib.sh "$HL/guard-lib.sh"
HG_SCRIPT="$HL/pipeline-guard.sh"
check "guard: without its rule an older checkout's suite is allowed" hl_guard "$OLD" "scripts/rt-box.sh own-tab"
unset HG_SCRIPT
hl_reset
fake_reset
