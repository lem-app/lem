#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.
# needs: 12-
#
# The machine's cores shared by the suites of every checkout
# (scripts/lib/cores.sh).

CO="$(mktemp -d /tmp/ht-co.XXXXXX)"
CO_LIB="$REPO/scripts/lib"
CO_N=0
CO_PIDS=()
declare -A CO_PID=()
mkdir "$CO/bin"
# A docker that writes down what it is told, an ip that answers at once, and a
# sleep that is short and counted: a run that waits is known by its tries.
cat >"$CO/bin/docker" <<'EOS'
#!/bin/bash
[ "$1" = info ] || echo "$*" >>"$CD/log"
EOS
printf '#!/bin/sh\n' >"$CO/bin/ip"
cat >"$CO/bin/sleep" <<'EOS'
#!/bin/sh
echo >>"$CO_OUT.tries"
exec /bin/sleep 0.02
EOS
printf '#!/bin/sh\necho >>"$CO_OUT.flock"\nexec %s "$@"\n' "$(command -v flock)" >"$CO/bin/flock"
chmod +x "$CO/bin/docker" "$CO/bin/ip" "$CO/bin/sleep" "$CO/bin/flock"

co_reset() { # a machine of its own, 8 cores to hand out
  local p
  for p in "${CO_PIDS[@]}"; do kill -9 "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
  CO_PIDS=() CO_PID=() CO_N=$((CO_N + 1))
  export CD="$CO/$CO_N"
  mkdir -p "$CD/net" && mkdir -m 700 "$CD/dir" && : >"$CD/log" && : >"$CD/net/lo" && : >"$CD/net/eth0"
}
# A run of its own that does $2; then "done" in $CD/$1, and it stays until it
# is killed. `on NAME` waits for the test to say so.
co_run() { # NAME COMMANDS
  LEM_MACHINE_DIR="$CD/dir" PATH="$CO/bin:$PATH" CO_OUT="$CD/$1" bash -c '
    . "$1/build.sh" && . "$1/cores.sh" || exit 1
    LEM_CORES_ALL=8 LEM_CORES_KEPT=0 LEM_CORES_LOOK=0 LEM_HOST_NET="$CD/net" LEM_HOST_LIST_MS=5000
    on() { until [ -e "$CD/on.$1" ]; do /bin/sleep 0.02; done; }
    eval "$2"; echo done >>"$CO_OUT"; exec /bin/sleep 120' _ "$CO_LIB" "$2" >/dev/null 2>"$CD/$1.err" &
  CO_PIDS+=("$!") CO_PID[$1]=$!
}
CO_TRIES=500
co_until() { local i; for i in $(seq 1 "$CO_TRIES"); do "$@" && return 0; /bin/sleep 0.02; done; return 1; }
co_tries() { if [ -e "$CD/$1.tries" ]; then wc -l <"$CD/$1.tries"; else echo 0; fi; }
co_ended() { [ -s "$CD/$1" ] || [ "$(co_tries "$1")" -ge "$2" ] || ! kill -0 "${CO_PID[$1]}" 2>/dev/null; }
co_has() { # NAME: it got through; not once it has asked sixty times more
  co_until co_ended "$1" $(($(co_tries "$1") + 60)) && [ -s "$CD/$1" ]
}
co_turned() { [ -s "$CD/$1" ] || [ "$(co_tries "$1")" -ge "$2" ]; }
co_waits() { # NAME: it has asked ten times more, and has not got it
  co_until co_turned "$1" $(($(co_tries "$1") + 10)) && [ ! -s "$CD/$1" ]
}
co_kill() { kill -9 "${CO_PID[$1]}"; wait "${CO_PID[$1]}" 2>/dev/null; true; }
co_got() { echo "echo \"\$LEM_CORES_GOT\" >\"\$CO_OUT.got\""; }
co_is() { [ "$(cat "$CD/$1.got" 2>/dev/null)" = "$2" ]; } # NAME CORES
# A clock that runs with the tries, and one that does for the first few: a
# wait to tell of, and never its end.
CO_CLOCK='sleep() { SECONDS=$((SECONDS + 50)); command sleep 0; };'
CO_MINUTE='tries=0; sleep() { case $((tries += 1)) in [1-3]) SECONDS=$((SECONDS + 10)) ;; esac; command sleep 0; };'

co_alone() {
  co_reset
  co_run a 'for i in 1 2 3 4; do lem_cores_take topology; done'
  co_has a && [ ! -s "$CD/a.err" ] && [ "$(co_tries a)" = 0 ]
}
check "cores: a run alone starts everything at once, and says nothing" co_alone
co_strict() { # as the suites run
  co_reset
  co_run a 'set -euo pipefail; lem_cores_take topology; lem_cores_give'
  co_has a && [ ! -s "$CD/a.err" ]
}
check "cores: ... so it does where any failure ends it" co_strict

co_full() {
  co_reset
  co_run a 'lem_cores_take topology 6 6; lem_cores_take lane'
  co_has a || return 1
  co_run b "$CO_MINUTE lem_cores_take topology"
  co_waits b
}
check "cores: with none free, a part waits" co_full
check "cores: ... and says for what, for how long and who holds them" \
  grep -qE "^==> topology: waiting for cores \(2\), for [0-9]+ s: 8 of 8 are taken \(topology of $LEM_CHECKOUT 6, lane of $LEM_CHECKOUT 2\); 1 waiting\$" "$CD/b.err"
# Of 7 cores it hands out 8, as these runs do.
mkdir "$CO/np"
co_nproc() { printf '#!/bin/sh\necho %s\n' "$1" >"$CO/np/nproc"; chmod +x "$CO/np/nproc"; }
co_nproc 7
LEM_MACHINE_DIR="$CD/dir" PATH="$CO/np:$PATH" bash scripts/cores.sh >"$CD/shown" 2>&1
co_shown() {
  grep -qE '^8 of 8 cores are taken \(the machine has 7\); 1 parts wait$' "$CD/shown" &&
    grep -qE "^  held +6 cores  topology +x1 +[0-9]+ s  $LEM_CHECKOUT \(process ${CO_PID[a]}\)\$" "$CD/shown" &&
    grep -qE "^  waiting +2 cores  topology +x1 +[0-9]+ s  $LEM_CHECKOUT \(process ${CO_PID[b]}\)\$" "$CD/shown"
}
check "cores: scripts/cores.sh shows who holds and who waits, at any time" co_shown

co_dead() { co_full && co_kill a && co_has b; }
check "cores: a holder killed outright frees its parts" co_dead
co_give() {
  co_reset
  co_run a 'lem_cores_take topology 8 8; echo in >"$CO_OUT.in"; on go; lem_cores_give'
  co_until test -e "$CD/a.in" || return 1
  # It looks for no dead: what it gets, it is given.
  co_run b 'LEM_CORES_LOOK=1000; lem_cores_take topology'
  co_waits b && : >"$CD/on.go" && co_has b
}
check "cores: a part that ends gives its cores to the next" co_give
co_disk() { # the disk is full as they are handed on: the next count does it
  co_reset
  co_run a 'lem_cores_take topology 8 8; echo in >"$CO_OUT.in"; on go; (trap "" XFSZ; ulimit -f 0; lem_cores_give)'
  co_until test -e "$CD/a.in" || return 1
  co_run b 'LEM_CORES_LOOK=1000; lem_cores_take topology'
  co_waits b && : >"$CD/on.go" && co_has a && co_waits b || return 1
  co_run c 'lem_cores_take topology'
  co_has c && co_has b
}
check "cores: a disk that is full as cores are handed on loses nobody's place" co_disk
# A part of a process number that came round again is nobody's.
co_reused() {
  local f
  co_reset
  co_run a 'lem_cores_take topology 8 8'
  co_has a || return 1
  f="$(basename "$(ls "$CD/dir"/part.*)")"
  mv "$CD/dir/$f" "$CD/dir/$(awk -F. -v OFS=. '{$(NF - 1) = 1} {print}' <<<"$f")"
  co_run b 'lem_cores_take topology'
  co_has b
}
check "cores: a part of a process number used again counts for nothing" co_reused

# What can do with fewer takes what is free, down to its least.
co_fewer() {
  co_reset
  co_run a 'lem_cores_take topology 3 3'
  co_has a || return 1
  co_run b "lem_cores_take go-test; $(co_got)"
  co_has b && co_is b 5
}
check "cores: a Go run takes what is free where that is less than it asks" co_fewer
co_least() {
  co_reset
  co_run a 'lem_cores_take topology 5 5'
  co_has a && co_run b "lem_cores_take go-test; $(co_got)" && co_waits b
}
check "cores: ... and waits for its least" co_least
# On a machine of 16 cores, 20 are handed out; 14 are taken.
co_nproc 16
co_held_to() {
  co_reset
  co_run a 'LEM_CORES_ALL=20; lem_cores_take topology 14 14'
  co_has a || return 1
  fake_reset
  LEM_MACHINE_DIR="$CD/dir" PATH="$CO/np:$PATH" LEM_GO_TEST_RACE=cp bash scripts/go-test.sh >"$CD/go.out" 2>&1
  grep -qE -- '^run .*--cpus 6 --env GOMAXPROCS=6 ' "$FAKE/calls" || { tail -5 "$CD/go.out" >&2; return 1; }
}
check "cores: ... and go-test.sh holds the container to what it got" co_held_to
co_workers() {
  co_reset
  co_run a 'LEM_CORES_ALL=20; lem_cores_take topology 8 8'
  co_has a || return 1
  co_run b 'LEM_CORES=16 LEM_CORES_ALL=20; lem_dashboard_run img'
  co_has b && grep -qE -- '^run .*--env VITEST_MAX_WORKERS=11 img$' "$CD/log" && [ "$(ls "$CD/dir" | grep -c '^part\.')" = 1 ]
}
check "cores: the dashboard's check has as many test workers as it got cores, and gives them back" co_workers

# A stream of small parts does not starve a large one: two at a time come
# free, and it needs four.
co_fair() {
  co_reset
  co_run a 'n=0; for i in 1 2 3 4; do lem_cores_take topology; s[i]=$LEM_CORES_SHARE; done; echo in >"$CO_OUT.in"
    for i in 1 2; do on "$i"; lem_cores_give "${s[i]}"; echo >"$CO_OUT.gave$i"; done'
  co_until test -e "$CD/a.in" || return 1
  co_run big "lem_cores_take go-test; $(co_got)"
  co_waits big || return 1
  co_run small 'lem_cores_take topology'
  co_waits small || return 1
  : >"$CD/on.1"; co_until test -e "$CD/a.gave1" && co_waits small || return 1
  : >"$CD/on.2"; co_has big && co_is big 4 && co_waits small
}
check "cores: small parts do not pass a large one that waits before them" co_fair
# The last of them are for runs that hold nothing.
co_kept() {
  co_reset
  co_run a 'LEM_CORES_KEPT=2; for i in 1 2 3 4; do lem_cores_take topology; done'
  co_waits a && [ "$(grep -l '^held' "$CD/dir"/part.* | wc -l)" = 3 ] || return 1
  co_run b 'LEM_CORES_KEPT=2; lem_cores_take topology'
  co_has b && co_waits a
}
check "cores: a new run starts beside a full suite, whose further parts wait" co_kept
co_first() { # a holds 4 and h 4; a asks for more before c asks for its first
  co_reset
  co_run a 'lem_cores_take topology 4 4; echo in >"$CO_OUT.in"; on more; lem_cores_take topology'
  co_run h 'lem_cores_take topology 4 4; echo in >"$CO_OUT.in"; on go; lem_cores_give; lem_cores_take topology 8 8'
  co_until test -e "$CD/a.in" && co_until test -e "$CD/h.in" || return 1
  : >"$CD/on.more"; co_waits a || return 1
  co_run c 'lem_cores_take topology 4 4'
  co_waits c || return 1
  : >"$CD/on.go"; co_has c && co_waits a
}
check "cores: a run that holds nothing goes before the further parts of one that does" co_first

# Many at once never have more than there is, and none is left out.
co_many() {
  local i
  co_reset
  for i in $(seq 1 12); do
    co_run "m$i" 'on go; lem_cores_take topology; n="$LEM_CORES_N"
      (flock 9; cat "$CD/dir"/part.* 2>/dev/null | awk -F"|" "\$1 == \"held\" {n += \$3} END {print n}") 9>>"$CD/dir/cores.lock" >>"$CD/sums"
      /bin/sleep 0.2; [ -z "$LEM_CORES_SHARE" ] || lem_cores_give; echo >"$CO_OUT"; exit'
  done
  /bin/sleep 0.5
  : >"$CD/on.go"
  for i in $(seq 1 12); do co_has "m$i" || return 1; done
  [ "$(grep -c . "$CD/sums")" = 12 ] && ! awk '$1 > 8 {f = 1} END {exit !f}' "$CD/sums" && [ -z "$(cat "$CD"/m*.err)" ]
}
check "cores: twelve runs asking at once never hold more than the machine hands out" co_many
co_asked() { [ -e "$CD/$1.flock" ] || [ -s "$CD/$1" ]; }
co_locked() { # while another has the lock a run writes nothing down
  local fd rc=0
  co_reset
  exec {fd}>>"$CD/dir/cores.lock"
  flock "$fd"
  co_run a 'lem_cores_take topology'
  { co_until co_asked a && [ -e "$CD/a.flock" ] && [ ! -s "$CD/a" ] && ! compgen -G "$CD/dir/part.*" >/dev/null; } || rc=1
  flock -u "$fd"
  exec {fd}>&-
  co_has a && return "$rc"
}
check "cores: the count and what is written wait for the lock" co_locked
co_closed() { # what a run starts afterwards does not have the lock
  co_reset
  co_run a 'lem_cores_take topology; /bin/sleep 120 & echo "$!" >"$CO_OUT.child"'
  co_has a && co_kill a || return 1
  co_run b 'lem_cores_take topology; [ -n "$LEM_CORES_SHARE" ] || exit'
  co_has b
  local rc=$?
  kill "$(cat "$CD/a.child")"
  return "$rc"
}
check "cores: the lock is let go before anything else starts" co_closed

# One that waits for room on the network holds no cores: the runs whose end
# would make that room may be waiting for them.
co_holds() { grep -qs "^held|" "$CD/dir"/part.*."${CO_PID[$1]}".*; }
co_room() {
  co_reset
  co_run a 'LEM_HOST_IFACES=2; lem_cores_take topology 8 8; docker compose up'
  co_until test -s "$CD/a.tries" || return 1
  co_run b 'lem_cores_take topology; on go; lem_cores_give'
  co_until co_holds b || return 1
  rm "$CD/net/eth0"
  # There is room now, and its cores are another's.
  co_waits a && [ ! -s "$CD/log" ] || return 1
  : >"$CD/on.go"; co_has a && grep -qx "compose up" "$CD/log" && grep -qs '^held|[0-9]*|8|' "$CD/dir"/part.*
}
check "cores: a run without room on the network gives its cores back, and has them again before it starts" co_room
co_again() { # a run held to what it got first asks for just that again
  co_reset
  co_run c 'lem_cores_take topology 3 3'
  co_has c || return 1
  co_run a 'LEM_HOST_IFACES=2; lem_cores_take go-test; docker compose up'
  co_until test -s "$CD/a.tries" && co_kill c || return 1
  rm "$CD/net/eth0"
  co_has a && grep -qs '^held|[0-9]*|5|' "$CD/dir"/part.*
}
check "cores: ... the same number, which its container is held to" co_again

# Of eight topologies whose starts wait for others', three hold cores.
CO_TOPOLOGY="$(awk '/^topology\(\) \{/,/^}/' scripts/runtime-e2e.sh)"
co_line() {
  local i
  co_reset
  for i in 1 2 3; do flock --no-fork "$CD/dir/start.$i" /bin/sleep 120 & CO_PIDS+=("$!"); done
  for i in 1 2 3; do co_until eval '! flock -n "$CD/dir/start.'"$i"'" true' || return 1; done
  # The last to ask says so; each is a run's part, and its docker does nothing.
  co_run a 'LEM_CORES_ALL=100 STATE="$CD/state"; mkdir "$STATE"
    PART=topology; pick_net() { :; }; check_images() { :; }; check_containment() { exit 0; }; rt() { echo up >>"$CD/ups"; }
    '"$CO_TOPOLOGY"'
    for i in 1 2 3 4 5 6 7 8; do topology "$i" & done; wait'
  co_until co_turned a 100 && [ "$(grep -ls "^held|" "$CD/dir"/part.* | wc -l)" = 3 ] || return 1
  # And each has its turn.
  kill "${CO_PIDS[@]:0:3}"
  co_has a && [ "$(wc -l <"$CD/ups")" = 8 ]
}
check "cores: of a run's topologies only as many hold cores as may start at once" co_line

# A count is everyone's and takes the lock: a hundred that wait and each count
# every few seconds keep it taken, until one cannot have it in time.
co_beside() { # held|waiting TRIES: a hundred of those, and b, which asks so often, a second each
  local i f
  co_reset
  co_run a 'lem_cores_take topology 8 8'
  co_has a || return 1
  f="$(compgen -G "$CD/dir/part.*")"
  for i in $(seq 101 200); do sed "s/^held|[0-9]*/$1|1/" "$f" >"${f%.*}.$i"; done
  co_run b 'LEM_CORES_LOOK=1; sleep() { SECONDS=$((SECONDS + 1)); command sleep; }; lem_cores_take topology'
  co_until co_turned b "$2"
}
co_turns() { co_beside waiting 200 && [ "$(wc -l <"$CD/b.flock")" -le 30 ]; }
check "cores: of a hundred that wait, one counts as seldom as makes a few counts together" co_turns
co_only() { co_beside held 40 && [ "$(wc -l <"$CD/b.flock")" -ge 12 ]; }
check "cores: ... and one that waits alone counts as often beside a hundred that hold" co_only

# Where they cannot be counted: at the smallest size, and said once.
co_uncounted() {
  co_reset
  mkdir "$CD/dir/cores.lock"
  co_run a "lem_cores_take go-test; $(co_got); lem_cores_take topology; lem_cores_give; nproc() { echo 128; }; lem_runners >\"\$CO_OUT.runners\""
  co_has a && co_is a 4 && [ "$(cat "$CD/a.runners")" = 4 ] && [ "$(grep -cx 'lem: going on uncounted, with as few cores as it can' "$CD/a.err")" = 1 ]
}
check "cores: where they cannot be counted a run goes on at its smallest, and says so" co_uncounted
co_unlocked() { # the lock is not to be had in time
  co_reset
  co_run a "flock() { return 1; }; lem_cores_take go-test; $(co_got)"
  co_has a && co_is a 4 && [ "$(grep -cx 'lem: going on uncounted, with as few cores as it can' "$CD/a.err")" = 1 ] && ! compgen -G "$CD/dir/part.*" >/dev/null
}
check "cores: ... so it does where the lock is not to be had in time" co_unlocked
co_gone_place() { # its place in line removed under it
  co_full || return 1
  rm "$CD/dir"/part.*."${CO_PID[b]}".*
  co_has b && grep -q '^lem: topology: going on uncounted, with 2 cores: its place in line is gone' "$CD/b.err"
}
check "cores: ... and so does one whose place in line is gone" co_gone_place
co_nothing() { # one without a share gives no other part's back
  co_reset
  co_run a 'lem_cores_take lane; lem_cores_give ""'
  co_has a && [ "$(grep -ls "^held|" "$CD/dir"/part.* | wc -l)" = 1 ]
}
check "cores: ... and as it ends it gives back no other part's" co_nothing
co_never() { # NAME-THAT-WAITS: past the limit on waiting
  co_reset
  co_run a 'lem_cores_take topology 6 6'
  co_has a || return 1
  co_run b "$CO_CLOCK lem_cores_take topology; echo in >\"\$CO_OUT.in\"; lem_cores_take topology"
  co_run c "$CO_CLOCK on c; lem_cores_take topology; $(co_got)"
  co_until test -e "$CD/b.in" && : >"$CD/on.c" && co_has c && grep -q 'going on uncounted, with 2 cores: nothing came free in' "$CD/c.err" && co_waits b
}
check "cores: a run that got nothing in $LEM_HOST_WAIT s goes on; one that has a part waits for its next" co_never
co_ci() {
  co_reset
  co_run a "export GITHUB_ACTIONS=true; for i in 1 2 3 4 5; do lem_cores_take go-test; done; $(co_got); [ -z \"\$LEM_CORES_SHARE\" ] || exit"
  co_has a && co_is a 16 && [ -z "$(ls -A "$CD/dir")" ] && [ ! -s "$CD/a.err" ]
}
check "cores: on a CI runner nothing is counted, written or waited for" co_ci

# A whole gate alone never waits: every check of it at once, on 128 cores, each
# a run of its own that starts what the check does. The end-to-end lanes on
# Firefox and WebKit, which security code alone asks for, take their turn.
# A check gate.sh gets later is to be added here with what it takes.
CO_QUEUE_LANES="$(bash scripts/gate.sh --all --dry-run | sed -n 's/.*(e2e_cp: \([^)]*\)).*/\1/p' | tr ' ' '\n' | grep -vcE '^(firefox|webkit):')"
CO_128='nproc() { echo 128; }; LEM_CORES=128 LEM_CORES_ALL=$((128 * 5 / 4)) LEM_CORES_KEPT=$((128 / 8));'
co_gate() {
  local c
  co_reset
  grep -qx '  for c in dashboard go harness runtime e2e e2e_cp burn_in; do need "$c" && checks+=("$c"); done' scripts/gate.sh &&
    grep -q 'RT_SPLIT=2 RT_OUT' scripts/burn-in.sh && grep -qxF 'PARTS="${LEM_HARNESS_PARTS:-4}"' scripts/harness-test.sh && [ "$CO_QUEUE_LANES" -ge 6 ] || return 1
  co_run dashboard "$CO_128 lem_cores_take dashboard; $(co_got)"
  co_run go "$CO_128 lem_cores_take go-test; $(co_got)"
  co_run harness "$CO_128 for i in 1 2 3 4; do lem_cores_take harness-test; done"
  co_run runtime "$CO_128"' for i in $(seq "$(lem_runners)"); do lem_cores_take topology; done'
  co_run e2e "$CO_128 lem_cores_take lane"
  co_run e2e_cp "$CO_128 for i in \$(seq $CO_QUEUE_LANES); do lem_cores_take lane; done"
  co_run burn_in "$CO_128 for i in 1 2; do lem_cores_take topology-webkit; done"
  for c in dashboard go harness runtime e2e e2e_cp burn_in; do
    co_has "$c" && [ "$(co_tries "$c")" = 0 ] && [ ! -s "$CD/$c.err" ] || { echo "$c waited" >&2; return 1; }
  done
  co_is dashboard 16 && co_is go 16
}
check "cores: every check of a whole gate starts at once, at full size, when it is alone" co_gate

# Each suite takes its part, under the name that has its cost.
co_takes() {
  local s
  for s in "go-test.sh go-test" "harness-test.sh harness-test" "preview.sh preview" "bundle-test.sh bundle"; do
    grep -qE "^ *lem_cores_take ${s#* }( |\$)" "scripts/${s% *}" || { echo "$s" >&2; return 1; }
  done
  # What a browser costs is the engine's.
  for s in "rt-box.sh box" "runtime-e2e.sh topology" "e2e.sh lane"; do
    grep -A9 "^lem_cores_browser ${s#* } " "scripts/${s% *}" | grep '"$REPLY"' >/dev/null && grep -qE '^ *lem_cores_take "\$(PART|REPLY)"' "scripts/${s% *}" || { echo "$s" >&2; return 1; }
  done
  grep -q '^lem_dashboard_run ' scripts/dev.sh && grep -q '^        lem_dashboard_run ' scripts/gate.sh
}
check "cores: every suite takes what it starts" co_takes
co_told() { # the script that decides how many start, before it does
  local s
  for s in "gate.sh RT_SPLIT=" "rt-box.sh ^DEFAULT_SHARDS=" "e2e.sh ^  run_lanes "; do
    grep -A2 '^ *lem_cores_on || true$' "scripts/${s%% *}" | grep -- "${s#* }" >/dev/null || { echo "$s" >&2; return 1; }
  done
}
check "cores: what starts several asks first whether they can be counted" co_told

# Without its rule each fails. The planted library is what the runs source.
# Some would wait for good; with the rule each is through in two seconds.
CO_TRIES=150
co_plant() { # NAME FILE SED TEST
  rm -rf -- "${CO:?}/lib"
  cp -r scripts/lib "$CO/lib"
  sed -i "$3" "$CO/lib/$2"
  if cmp -s "scripts/lib/$2" "$CO/lib/$2"; then bad "cores guard: $1 (the plant changed nothing)"; return; fi
  CO_LIB="$CO/lib"
  check "cores guard: $1 fails" not "$4"
  CO_LIB="$REPO/scripts/lib"
}
co_plant "a part outliving its process" cores.sh 's/ || lem_run_gone "\${id\[1\]}.*"; then/; then/' co_dead
co_plant "the start time not compared" build.sh 's/ || \[ "\$REPLY" != "\$start" \]$//' co_reused
co_plant "one that ends handing nothing on" cores.sh 's/^  lem_cores_deal "\${f%\/\*}" "\$f" || rm/  rm/' co_give
co_plant "a hand-out written over the old line" cores.sh 's/ >"\$d\/cores.new" \&\& mv .*; } 2/ >"$f"; } 2/' co_disk
co_plant "a Go run asking for all or nothing" cores.sh 's/go-test) REPLY="16 4"/go-test) REPLY="16 16"/' co_fewer
co_plant "workers whatever it got" cores.sh 's/ --env VITEST_MAX_WORKERS=.*" "\$@"/ "$@"/' co_workers
co_plant "passing the one in front" cores.sh "s/^      \[ \"\\\$total\" = 0 \] || break\$/      [ \"\$total\" = 0 ] || { unset 'line[\$f]'; continue; }/" co_fair
co_plant "none kept for a first part" cores.sh 's/^    \[ "\${best:0:1}" = 0 \] || limit=.*//' co_kept
co_plant "first come, whoever holds what" cores.sh 's/"\${held\[\$run\]:-0}" "\$ticket"/0 "$ticket"/' co_first
co_plant "counting without the lock" cores.sh 's/^  flock --timeout 10 8 ||.*//' co_locked
co_plant "the lock left open" cores.sh 's/^  exec 8>&-$//' co_closed
co_plant "cores held while there is no room" build.sh 's/^      lem_cores_give$//' co_room
co_plant "not taken again" build.sh 's/^      LEM_CORES_TICKET=.*lem_cores_take.*//' co_room
co_plant "asking for the first number again" cores.sh 's/ LEM_CORES_ASKED=("\$what" "\$n" "\$n")$//' co_again
co_unlined() { local CO_TOPOLOGY; CO_TOPOLOGY="$(awk '/^topology\(\) \{/,/^}/' scripts/runtime-e2e.sh | sed 's/^    flock 9$//')"; co_line; }
check "cores guard: every topology asking at once fails" not co_unlined
co_plant "each of a hundred counting as if it were alone" cores.sh 's/ \* \${#waiting\[@\]} + 1/ + 1/' co_turns
co_plant "nobody waiting taken for a failure" cores.sh 's/^  mapfile -t waiting < <(\(.*\))$/  waiting="$(\1 | wc -l)"/' co_strict
co_plant "those that hold given a turn too" cores.sh "s/ -ls '^waiting|' / -ls '' /" co_only
co_plant "a count that fails unnoticed" cores.sh 's/LEM_CORES_GOT="\$least"; lem_cores_cap; return 0/return 0/' co_uncounted
co_plant "going on without the lock" cores.sh 's/^  flock --timeout 10 8 ||.*/  flock --timeout 10 8 || true/' co_unlocked
co_plant "waiting for good" cores.sh 's/^    if \[ "\$waited" -ge "\$LEM_HOST_WAIT" \].*//' co_never
co_plant "a CI runner counting too" build.sh 's/ && \[ "\${GITHUB_ACTIONS:-}" != true \] || return 1/ || return 1/' co_ci
co_plant "less handed out than a gate asks" cores.sh 's/limit="\$LEM_CORES_ALL"/limit=112/' co_gate
co_reset
fake_reset
