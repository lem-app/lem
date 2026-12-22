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
mkdir -p "$HL/bin"
# A docker that takes $HD/hold seconds and records when it starts and ends,
# and an ip that takes $HD/slow seconds.
cat >"$HL/bin/docker" <<'EOS'
#!/bin/bash
echo "start $*" >>"$HD/log"
[ ! -s "$HD/hold" ] || sleep "$(cat "$HD/hold")"
echo "end $*" >>"$HD/log"
EOS
cat >"$HL/bin/ip" <<'EOS'
#!/bin/bash
[ ! -s "$HD/slow" ] || sleep "$(cat "$HD/slow")"
EOS
chmod +x "$HL/bin/docker" "$HL/bin/ip"

hl_ifaces() { # N: that many interfaces are up
  rm -rf -- "${HD:?}/net" && mkdir "$HD/net" && (cd "$HD/net" && seq "$1" | xargs -r touch)
}
hl_reset() { # a machine of its own, 40 interfaces up
  local p
  for p in "${HL_PIDS[@]}"; do kill -9 "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
  HL_PIDS=() HL_N=$((HL_N + 1))
  export HD="$HL/$HL_N"
  mkdir -p "$HD" && mkdir -m 700 "$HD/dir" && : >"$HD/log"
  hl_ifaces 40
}
# A run of its own that sources the library and does $2; "done" in $HD/$1.
hl_run() { # NAME COMMANDS
  LEM_MACHINE_DIR="$HD/dir" PATH="$HL/bin:$PATH" HL_OUT="$HD/$1" bash -c '. "$1" || exit 1
    LEM_HOST_NET="$HD/net"
    eval "$2"; echo done >>"$HL_OUT"' _ "$HL_LIB" "$2" >/dev/null 2>"$HD/$1.err" &
  HL_PIDS+=("$!")
}
hl_until() { local i; for i in $(seq 1 400); do "$@" && return 0; sleep 0.05; done; return 1; }
hl_has() { hl_until grep -qsx done "$HD/$1"; }
hl_waits() { sleep 2.5; [ ! -e "$HD/$1" ] && kill -0 "${HL_PIDS[-1]}" 2>/dev/null; }

# What needs room on the machine waits on a full one; what does not, does not.
HL_STARTS=("docker network create --internal n" "docker compose --file f --project-name p up --detach" "docker compose -p p --profile run up"
  "docker run --detach --network n img" "docker run --rm img true")
HL_GOES=("docker run --rm --network none img" "docker run --rm --network=none img" "docker ps -a" "docker network rm n"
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
  hl_reset; echo 0.12 >"$HD/slow"; hl_run a "docker network create n"
  hl_waits a || return 1
  : >"$HD/slow"; hl_has a
}
check "host limit: a start waits while listing the machine's addresses is slow" hl_slow
hl_says() { # after twenty seconds, here made to pass at once
  hl_reset; hl_ifaces 230
  hl_run a 'sleep() { SECONDS=$((SECONDS + 10)); command sleep 0.05; }; docker network create n'
  hl_until grep -q '^==> waiting to start on the network, for [0-9]* s: 230 network interfaces are up on this machine, and the limit is 200$' "$HD/a.err"
}
check "host limit: one that waits says why" hl_says

hl_most() { # the most starts and teardowns that were going on at once
  awk '$1 == "start" {n++; if (n > m) m = n} $1 == "end" {n--} END {print m + 0}' "$HD/log"
}
hl_paced() {
  local i
  hl_reset; echo 0.6 >"$HD/hold"
  for i in 1 2 3 4; do hl_run "a$i" "docker compose -p p$i up"; hl_run "b$i" "docker compose -p p$i down"; done
  for i in 1 2 3 4; do hl_has "a$i" && hl_has "b$i" || return 1; done
  [ "$(hl_most)" -le 3 ] && [ "$(grep -c ^end "$HD/log")" = 8 ]
}
check "host limit: of eight starts and teardowns at once, never more than three go on together" hl_paced
hl_killed() {
  local i
  hl_reset
  for i in 1 2 3; do hl_run "h$i" 'lem_host_enter; echo in >"$HL_OUT.in"; exec sleep 60'; done
  for i in 1 2 3; do hl_until test -e "$HD/h$i.in" || return 1; done
  hl_run a "docker network create n"; hl_waits a || return 1
  kill -9 "${HL_PIDS[1]}"; wait "${HL_PIDS[1]}" 2>/dev/null; hl_has a
}
check "host limit: a run killed outright gives its place back" hl_killed
hl_free() { # those that wait for room leave the places to a teardown
  local i
  hl_reset; hl_ifaces 200
  for i in 1 2 3 4; do hl_run "w$i" "docker network create n"; done
  sleep 1; hl_run a "docker compose -p p down"
  hl_until grep -qsx done "$HD/a" && [ ! -e "$HD/w1" ]
}
check "host limit: starts that wait for room keep no teardown waiting" hl_free
hl_long() { # a container in the foreground holds its place for its start, not its life
  local i
  hl_reset; echo 30 >"$HD/hold"
  for i in 1 2 3; do hl_run "r$i" "docker run --rm --network n img"; done
  hl_until eval '[ "$(grep -c ^start "$HD/log")" = 3 ]' || return 1
  : >"$HD/hold"; hl_run a "docker network create n"; hl_has a
}
check "host limit: a long run holds a place only while it starts" hl_long
hl_ci() { hl_reset; hl_ifaces 500; hl_run a 'export GITHUB_ACTIONS=true; docker network create n; docker compose -p p up'; hl_has a && [ -z "$(ls -A "$HD/dir")" ]; }
check "host limit: on a CI runner nothing waits and nothing is written" hl_ci
hl_status() { hl_reset; hl_run a 'command() { return 7; }; docker network create n; [ $? = 7 ] || exit; docker run --network none i; [ $? = 7 ] || exit'; hl_has a; }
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
hl_plant "a run on a network not held" 's/|| how=run ;; esac$/|| how= ;; esac/' hl_full
hl_plant "a teardown held for room" 's/run | down) how=pace/run | down) how=start/' hl_goes
hl_plant "no limit on the listing" 's/^  \[ "\$s" -lt "\$LEM_HOST_LIST_MS" \] ||.*$/  true/' hl_slow
hl_plant "more places" 's/^LEM_HOST_STARTS=3$/LEM_HOST_STARTS=8/' hl_paced
hl_plant "teardowns without a place" 's/run | down) how=pace/run) how=pace/' hl_paced
hl_plant "a place kept while waiting for room" 's/^        exec 7>&-$/        sleep 30/' hl_free
hl_plant "a place kept for a run's whole life" 's/^    lem_host_leave$/    true/' hl_long
hl_plant "a CI runner held too" 's/ && \[ "\${GITHUB_ACTIONS:-}" != true \]//' hl_ci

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
    lem_teardown_project() { echo "REMOVAL: project $1" >>"$FAKE/calls"; }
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
hl_sweep_plant "a live run taken for gone" 's/^  ! lem_proc_start "\$pid" || .*/  true/'
hl_sweep_plant "a project not Lem's torn down" 's/^        "network lem-"\*)/        "network "*)/'
check "sweep: every harness that builds sweeps first" bash -c 'sed -n "/^lem_builder() {/,/^}/p" scripts/lib/build.sh | sed -n 2p | grep -qx "  lem_sweep"'

# Every container is in the slice and names its run.
hl_reset
hl_labelled() {
  hl_run a 'LEM_CGROUP=lem-tests.slice; docker run --rm --network none img; docker create img; docker network create n'
  hl_has a && [ "$(grep -cE '^start (run|create) --cgroup-parent lem-tests\.slice --label org\.lem\.run=[^ ]+/[0-9]+ ' "$HD/log")" = 2 ] &&
    grep -qE '^start network create --label org\.lem\.run=[^ ]+/[0-9]+ n$' "$HD/log"
}
check "slice: a harness's docker run and create name the slice and the run, a network the run" hl_labelled
hl_noslice() { hl_reset; hl_run a 'LEM_CGROUP=; docker run --rm --network none img'; hl_has a && ! grep -q cgroup-parent "$HD/log"; }
check "slice: none where there is no systemd, or on CI" hl_noslice
# Each service of a compose file is in it, or merges an anchor that is.
hl_compose() { # FILE: services that are not
  awk '
    /^x-[a-z-]+: &/ {top = $2; sub(/^&/, "", top); svc = ""; next}
    /^services:/ {on = 1; top = ""; next}
    /^[a-z]/ {top = ""; on = 0; next}
    on && /^  [a-z-]+:$/ {svc = $1; sub(/:$/, "", svc); all[svc] = 1; next}
    /^ +<<: \*/ {a = $2; sub(/^\*/, "", a); if (top != "") up[top] = a; else if (svc != "" && $0 ~ /^    <</) up["s:" svc] = a}
    /^ +cgroup_parent: "\$\{LEM_CGROUP:-\}"$/ {if (top != "") has[top] = 1; else if (svc != "") has["s:" svc] = 1}
    END {n = 0; for (s in all) {n++; k = "s:" s; while (k != "" && !(k in has)) k = up[k]; if (k == "") print s}; if (n < 5) print "too few services read: " n}' "$1" || echo unread
}
for f in /work/carriers/web/tests-runtime/compose.yaml /work/carriers/e2e/compose.yaml; do
  check "slice: every service of ${f#/work/carriers/} is in it [$(hl_compose "$f" | paste -sd' ')]" test -z "$(hl_compose "$f")"
  sed '0,/^    cgroup_parent: /{/^    cgroup_parent: /d}' "$f" >"$HL/c.yaml"
  check "slice guard: a service of ${f#/work/carriers/} without it is found" test "$(hl_compose "$HL/c.yaml")" = certs
  check "sweep: each network of ${f#/work/carriers/} names its run" test "$(grep -c '^        - subnet: ' "$f")" = "$(grep -cxF '    labels: { org.lem.run: "${LEM_RUN:-}" }' "$f")"
done
# A docker run or network that goes round the function: another program's
# child, or a script without the library. One with no network is let be.
hl_bypass() { # DIR: the scripts that hold one
  local f
  for f in $(find "$1" -name '*.sh' -not -path '*/test/*' -not -path '*/hooks/*' -not -name build.sh); do
    ! grep -E '(exec|command|env|nohup|setsid|xargs|timeout)( +[^ |;&]+)* +docker +(run|network create|compose [^|;&]*(up|run))( |$)' "$f" | grep -qv -- '--network none' || echo "$f"
  done
  for f in $(grep -lE '(^|[^a-z`-])docker +(run|create|network create) +(-|")' $(find "$1" -name '*.sh' -not -path '*/test/*' -not -path '*/hooks/*' -not -name build.sh)); do
    grep -q '^ *\. .*lib/build\.sh"$' "$f" || echo "$f"
  done
}
check "host limit: no script's docker goes round it [$(hl_bypass scripts | paste -sd' ')]" test -z "$(hl_bypass scripts)"
mkdir -p "$HL/by"
printf 'timeout 5 docker run --rm x\n' >"$HL/by/a.sh"; printf 'docker run --rm x\n' >"$HL/by/b.sh"
printf '. "$R/scripts/lib/build.sh"\ndocker run --rm x\nexec docker run --network none x\n' >"$HL/by/c.sh"
check "host limit guard: one that goes round it is found" test "$(hl_bypass "$HL/by" | sed 's#.*/##' | sort -u | paste -sd' ')" = "a.sh b.sh"

check "host limit: go-test.sh, which reads what docker says of its network, takes its place where a wait is seen" \
  test "$(grep -A2 -x lem_host_enter scripts/go-test.sh | paste -sd' ')" = "lem_host_enter create_network lem_host_leave"

# The runtime suite takes a topology down as its runner ends, so its own next
# one has room; and each is checked for containment, whichever container it is.
hl_topology() { # SCRIPT
  sed -n '/^topology() {/,/^}$/p' "$1" >"$HL/topology"
  sed -n '/^collect() {/,/^}$/p' "$1" >"$HL/collect"
  grep -qxF '  collect "$i" "$(cat "$STATE/$i.code")"' "$HL/topology" && grep -qF 'lem_teardown_project "$(project_of "$i")"' "$HL/collect" &&
    awk '/^  lem_host_enter$/ {e = NR} /up --detach/ {u = NR} /^  lem_host_leave$/ {l = NR} END {exit !(e && e < u && u < l)}' "$HL/topology" &&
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
  (cd "$1" && PATH=/usr/bin:/bin bash "${HG_SCRIPT:-$REPO/scripts/hooks/pipeline-guard.sh}" --command "$2") 2>"$HL/guard.err"
}
hl_guard_refuses() { hl_guard "$@"; [ $? = 2 ] && grep -q "git fetch origin && git merge origin/main" "$HL/guard.err"; }
OLD="$HG/new/.worktrees/old"
mkdir -p "$OLD/web/src"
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
$OLD|git status; true && scripts/rt-box.sh own-tab | tail -3
$OLD/web/src|../../scripts/rt-box.sh own-tab
$OLD/scripts|./rt-box.sh own-tab
$OLD/scripts|bash rt-box.sh own-tab
$HG/new|cd .worktrees/old && scripts/runtime-e2e.sh keybar
$HG/new|cd $OLD; git status; scripts/burn-in.sh specs/a.spec.ts
$HG/new|(cd $OLD/scripts && bash e2e.sh)
$HG/new|bash -c 'cd $OLD && scripts/rt-box.sh own-tab'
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
$OLD|git merge origin/main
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
