#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.
# needs: 12-
#
# Every script's clean-up ends in time, whoever holds the machine's places and
# whether or not Docker answers, and says when it waits (scripts/lib/build.sh).

# Every image a script tags for its checkout is one e2e-clean.sh takes: missed, each worktree leaves its own.
cu_unknown_images() { # e2e-clean.sh
  local lem_tag
  eval "$(grep '^lem_tag=' "$1")"
  grep -rhoE 'lem-[a-z-]+:(local-)?\$LEM_CHECKOUT_ID' "$REPO"/scripts/*.sh | sed 's/\$LEM_CHECKOUT_ID$/0123abcd/' | grep -vE "$lem_tag"
}
check "e2e-clean.sh knows every image a script tags for its checkout" test -z "$(cu_unknown_images "$REPO/scripts/e2e-clean.sh")"
# Planted: one it was not told of.
check "... and one missing from its list is found" \
  test "$(cu_unknown_images <(sed 's/lem-agents-test:[^|]*|//' "$REPO/scripts/e2e-clean.sh"))" = lem-agents-test:local-0123abcd

CU="$(mktemp -d /tmp/ht-cu.XXXXXX)"
CU_LIB="$REPO/scripts/lib/build.sh"
mkdir "$CU/bin"
# A docker whose removals never answer. Under a timeout, whatever its length,
# they are killed a tenth of a second after they were noted.
cat >"$CU/bin/docker" <<'EOS'
#!/bin/bash
echo "$*" >>"$CD/log"
case " $* " in
  # Nor does the listing a wait looks for left things in.
  " ps -a "* | " rm "* | " network rm "* | " volume rm "* | *" down "* | " cp "*)
    [ -z "${CU_LIMITED:-}" ] || { /bin/sleep 0.1; kill -KILL $$; }
    exec /bin/sleep 1000
    ;;
  " ps "* | " image ls "* | " network ls "*) echo left ;;
esac
EOS
cat >"$CU/bin/timeout" <<'EOS'
#!/bin/bash
[ "$1" != -s ] || shift 2
shift
CU_LIMITED=1 exec "$@"
EOS
chmod +x "$CU/bin/docker" "$CU/bin/timeout"

CU_ENDS_IN=1000
export CU_ENDS=
cu_until() { local i; for i in $(seq 1 1000); do "$@" && return 0; /bin/sleep 0.02; done; return 1; }
# cu_stopped SCRIPT SETUP: its cleanup(), in a run with the variables SETUP
# gives and its own trap, while others hold every place and will not let go.
cu_stopped() {
  local p i held=() rc=0
  export CD="$CU/run"
  rm -rf -- "${CU:?}/run"; mkdir -p "$CD/out" "$CD/state" && mkdir -m 700 "$CD/dir"
  for i in 1 2 3; do flock --no-fork "$CD/dir/start.$i" /bin/sleep 100 & held+=("$!"); done
  for i in 1 2 3; do cu_until eval '! flock -n "$CD/dir/start.'"$i"'" true'; done
  LEM_MACHINE_DIR="$CD/dir" PATH="$CU/bin:$PATH" bash -c '. "$1" || exit 1
    # A clock that runs with the tries.
    sleep() { SECONDS=$((SECONDS + 10)); command sleep 0.01; }
    say() { echo "$*"; }
    OUT="$CD/out" STATE="$CD/state"
    eval "$2"
    eval "$(awk "/^cleanup\\(\\) \\{/,/^}/" "$3")"
    # Stopped, a second signal comes before the clean-up has said a word, and a
    # third while it is at work; ended by itself (CU_ENDS), one while it is.
    trap "${CU_ENDS:+:} kill -TERM $$; cleanup" EXIT
    eval "$(grep -E "^trap .* INT TERM HUP$" "$3")"
    echo >"$CD/up"
    [ -z "$CU_ENDS" ] || exit 0
    while :; do /bin/sleep 0.02; done' _ "$CU_LIB" "$2" "$1" >"$CD/said" 2>&1 &
  p=$!
  cu_until test -e "$CD/up" || rc=1
  [ -n "$CU_ENDS" ] || kill -TERM "$p"
  cu_until eval '[ -s "$CD/log" ] || grep -q "waiting for the network" "$CD/said" || ! kill -0 '"$p"' 2>/dev/null'
  kill -TERM "$p" 2>/dev/null
  timeout "$((CU_ENDS_IN / 50))" tail --pid="$p" -s 0.05 -f /dev/null || { echo "$1: it does not end" >&2; rc=1; }
  # Its docker programs may outlive it only where nothing limits them.
  kill -KILL "$p" 2>/dev/null; wait "$p" 2>/dev/null
  kill "${held[@]}" 2>/dev/null; wait "${held[@]}" 2>/dev/null
  return "$rc"
}
cu_waited() { grep -c '^lem: going on uncounted after ' "$CD/said"; }
cu_removes() { # REMOVAL...: each was tried
  local r
  for r in "$@"; do grep -qE -- "$r" "$CD/log" || { echo "not tried: $r" >&2; return 1; }; done
}

# SCRIPT | its variables | how often it waits | what it removes. A script whose
# clean-up removes something is to be added here.
CU_ALL="rt-box.sh|boxes=(b1 b2) NAME=n|1|^rm -f b1 b2 left$|^network rm n$
go-test.sh|NETWORK_MADE=1 FORMATTED= CACHE_VOLUME= CONTAINER=c NETWORK=n|1|^rm -f c$|^network rm n$
preview.sh|CONTAINER=c NETWORK=n|1|^rm -f c$|^network rm n$
own-tab-measure.sh|CONTAINER=c NETWORK=n|1|^rm -f c$|^network rm n$
panes-measure.sh|CONTAINER=c NETWORK=n|1|^rm -f c$|^network rm n$
draw-box.sh|NAME=c|0|^rm -f c$
installer-test.sh|containers=(c1 c2)|0|^rm -f c1 c2$
vt-bench.sh|CONTAINER=c IIDFILE=\$CD/iid|0|^rm -f c$
vt-corpus.sh|CONTAINER=c IIDFILE=\$CD/iid|0|^rm -f c$
e2e.sh|COMPOSE=(docker compose -p p) E2E_PROJECT=lem-e2e-p started=0|1|^compose --project-name lem-e2e-p down |^rm -f left$|^network rm left$
bundle-test.sh|declare -A LANE_PID=(); WORLDC=(docker compose -p w) CPC=(docker compose -p c) TURNC=(docker compose -p t) P=p WORLD=w CP=c TURN=t RESULTS=/dev/null rc=0 started=0|1|^rm -f c-echo c-hang w-probe w-probe2$|^compose --project-name w down |^compose --project-name p-peers down 
runtime-e2e.sh|PROJECT=lem-rt-p TOPOS='1 2' NETS=(x x x) pids=(99999999); eval \"\$(grep -E '^[a-z_]+_of\\(\\)' scripts/runtime-e2e.sh; awk '/^rt\\(\\)/,/^}/; /^collect\\(\\)/,/^}/' scripts/runtime-e2e.sh)\"|2|^compose --project-name lem-rt-p-1 down |^compose --project-name lem-rt-p-2 down 
e2e-clean-test.sh|fake=f other=o rtfake=r shim=\$CD/shim|1|^rm -f f-c o-c$|^volume rm r-v$"
cu_script() { # LINE [SCRIPT-FILE]
  local s setup n r
  IFS='|' read -r s setup n r <<<"$1"
  local -a want
  IFS='|' read -ra want <<<"$r"
  cu_stopped "${2:-scripts/$s}" "$setup" && cu_removes "${want[@]}" && [ "$(cu_waited)" = "$n" ] &&
    [ "$(grep -c '^==> waiting for the network, for ' "$CD/said")" -ge "$n" ]
}
while IFS= read -r l; do
  check "clean-ups: ${l%%|*}, stopped again and again, ends with no place to be had and removals that never answer" cu_script "$l"
  CU_ENDS=1
  check "clean-ups: ... and one that ended by itself does all of it, stopped or not" cu_script "$l"
  CU_ENDS=
done <<<"$CU_ALL"

cu_missing() { # DIR: the scripts that hold a clean-up and are not in the list
  local f
  for f in $(grep -l '^cleanup() {' "$1"/*.sh); do
    awk '/^cleanup\(\) \{/,/^}/' "$f" | grep -E 'docker|lem_(clean|ended|teardown)' >/dev/null && ! grep -q "^${f##*/}|" <<<"$CU_ALL" && echo "${f##*/}"
  done
}
check "clean-ups: each script that has one is tried here [$(cu_missing scripts | paste -sd' ')]" test -z "$(cu_missing scripts)"
printf 'cleanup() {\n  docker rm -f x\n}\n' >"$CU/new.sh"
check "clean-ups guard: one that is not is found" test "$(cu_missing "$CU")" = new.sh

# Without its rule each fails. Those that would not end are given less time:
# with it they take under one second.
CU_ENDS_IN=100
cu_line() { grep "^$1|" <<<"$CU_ALL"; }
cu_plant() { # NAME SED SCRIPT: planted in the library
  sed "$2" scripts/lib/build.sh >"$CU/build.sh"
  if cmp -s scripts/lib/build.sh "$CU/build.sh"; then bad "clean-ups guard: $1 (the plant changed nothing)"; return; fi
  CU_LIB="$CU/build.sh"
  check "clean-ups guard: $1 fails" not cu_script "$(cu_line "$3")"
  CU_LIB="$REPO/scripts/lib/build.sh"
}
cu_plant "a wait for each removal" 's/^  LEM_HOST_IN=1$//; s/lem_ended() { timeout -s KILL "\$1" docker/lem_ended() { docker/' preview.sh
cu_plant "a wait as long as a start's" 's/^LEM_HOST_LAST=120$/LEM_HOST_LAST=100000/' preview.sh
cu_plant "a removal without a limit" 's/lem_ended() { timeout -s KILL "\$1" docker/lem_ended() { command docker/' preview.sh
cu_plant "a teardown without one" 's/^  xargs -r timeout -s KILL 60 docker rm/  xargs -r docker rm/' e2e.sh
cu_plant "a clean-up that removes what other runs left" 's/^      \[ "\$LEM_CLEANING" = 1 \] || lem_sweep$/      lem_sweep/' preview.sh
cu_plant "a place for what has no network" 's/^lem_clean_alone() { /&lem_clean_place; /' draw-box.sh
cu_silent() { sed 's/^  lem_clean .*/& >\/dev\/null 2>\&1/' scripts/preview.sh >"$CU/preview.sh" && cu_script "$(cu_line preview.sh)" "$CU/preview.sh"; }
check "clean-ups guard: a wait nobody sees fails" not cu_silent
cu_half() { local CU_ENDS=1; sed "/^cleanup() {/,/^}/s/^  trap '' INT TERM HUP\$//" scripts/preview.sh >"$CU/preview.sh" && cu_script "$(cu_line preview.sh)" "$CU/preview.sh"; }
check "clean-ups guard: one that a second signal ends half way fails" not cu_half
cu_early() { sed "s/^trap 'trap .* INT TERM HUP; exit 143'/trap 'exit 143'/" scripts/preview.sh >"$CU/preview.sh" && cu_script "$(cu_line preview.sh)" "$CU/preview.sh"; }
check "clean-ups guard: one that a second signal ends before it begins fails" not cu_early
