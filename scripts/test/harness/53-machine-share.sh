#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.
#
# The machine's cores shared between runs, what a gone run leaves up, and no
# core dumps (scripts/lib/build.sh).

MS="$(mktemp -d /tmp/ht-ms.XXXXXX)"
MS_LIB="$REPO/scripts/lib/build.sh"
MS_N=0

# A machine of 8 cores, with nobody on it: a new directory each time.
ms_reset() {
  local p
  for p in "${MS_PIDS[@]}"; do kill -9 "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
  MS_PIDS=()
  MS_N=$((MS_N + 1))
  MD="$MS/$MS_N"
  mkdir -p "$MD" && mkdir -m 700 "$MD/dir"
}
MS_PIDS=()
# A run in checkout $2, a process of its own that sources the library, does
# $3 and stays until killed; "done" in $MD/<name> once $3 is through.
ms_run() { # NAME CHECKOUT COMMANDS
  REPO_ROOT="$2" LEM_MACHINE_DIR="$MD/dir" MS_OUT="$MD/$1" bash -c 'nproc() { echo 8; }
    . "$1" || exit 1
    eval "$2"; echo done >>"$MS_OUT"
    exec sleep 60' _ "$MS_LIB" "$3" >/dev/null 2>"$MD/$1.err" &
  MS_PIDS+=("$!")
}
ms_until() { # COMMAND...: true within 30 s
  local i
  for i in $(seq 1 600); do "$@" && return 0; sleep 0.05; done
  return 1
}
ms_has() { ms_until grep -qsx done "$MD/$1"; }
ms_asked() { ms_until grep -qs 'waiting for' "$MD/$1.err"; }
# Asked at least twice more, still waiting.
ms_waits() { ms_asked "$1" && sleep 2.2 && [ ! -e "$MD/$1" ]; }
ms_kill() { # NTH: that run, killed outright
  kill -9 "${MS_PIDS[$1]}"; wait "${MS_PIDS[$1]}" 2>/dev/null; true
}

ms_alone() {
  ms_reset
  ms_run a /a 'for i in 1 2 3 4; do lem_cores_take 2 runtime; done'
  ms_has a && [ ! -s "$MD/a.err" ]
}
check "cores: a run alone starts everything at once, and says nothing" ms_alone

ms_full() {
  ms_reset
  ms_run a /x/one 'lem_cores_take 6 runtime; lem_cores_take 2 e2e'
  ms_has a || return 1
  ms_run b /x/one 'lem_cores_take 2 runtime'
  ms_waits b
}
check "cores: with none free, a part waits" ms_full
check "cores: ... and says for what, and who holds them" \
  grep -qxF "==> runtime: waiting for 2 of the machine's 8 cores; held by one (runtime): 6, one (e2e): 2" "$MD/b.err"
ms_dead() { ms_full && ms_kill 0 && ms_has b; }
check "cores: a holder killed outright frees its share" ms_dead

ms_give() {
  ms_reset
  ms_run a /x/one 'lem_cores_take 8 runtime; until [ -e "$MS_OUT.go" ]; do sleep 0.1; done; lem_cores_give "$LEM_CORES_SHARE"'
  ms_run b /x/one 'until ls "$LEM_MACHINE_DIR"/share.* >/dev/null 2>&1; do sleep 0.1; done; lem_cores_take 2 runtime'
  ms_waits b && : >"$MD/a.go" && ms_has b
}
check "cores: a part that ends gives its share to the next" ms_give

# A share of a process number that came round again is nobody's.
ms_reused() {
  ms_reset
  ms_run a /x/one 'lem_cores_take 8 runtime'
  ms_has a || return 1
  local f
  f="$(basename "$(ls "$MD/dir"/share.*)")"
  mv "$MD/dir/$f" "$MD/dir/$(awk -F. -v OFS=. '{$(NF - 1) = 1} {print}' <<<"$f")"
  ms_run b /x/one 'lem_cores_take 8 runtime'
  ms_has b
}
check "cores: a share of a process number used again counts for nothing" ms_reused

# A new run starts one part past the cores, up to a quarter; the next waits.
ms_quarter() {
  ms_reset
  ms_run a /x/one 'lem_cores_take 8 runtime'
  ms_has a || return 1
  ms_run b /x/two 'lem_cores_take 2 runtime'
  ms_has b || return 1
  ms_run c /x/three 'lem_cores_take 2 runtime'
  ms_waits c
}
check "cores: a new run starts one part beside full suites, and the next waits" ms_quarter
ms_now() { ms_quarter && ms_run d /x/one 'lem_cores_take --now 2 go-test' && ms_has d; }
check "cores: a selection someone waits on never does" ms_now

# Who is next, when cores come free: /x/one holds 4 and /x/two 2; both ask,
# /x/one first.
ms_next() { # CLASS-OF-ONE: ends when either has its part, and a little after
  ms_reset
  ms_run h /x/three 'lem_cores_take 2 runtime'
  ms_run a /x/one 'lem_cores_take 4 runtime'
  ms_run b /x/two 'lem_cores_take 2 runtime'
  ms_has h && ms_has a && ms_has b || return 1
  ms_run c /x/one "lem_cores_take $1 2 runtime"
  ms_asked c || return 1
  ms_run d /x/two 'lem_cores_take 2 runtime'
  ms_asked d || return 1
  ms_kill 0
  ms_until eval '[ -e "$MD/c" ] || [ -e "$MD/d" ]' && sleep 1.5
}
ms_least() { ms_next "" && [ -e "$MD/d" ] && [ ! -e "$MD/c" ]; }
check "cores: next is the checkout that holds the least, not who asked first" ms_least
ms_small() { ms_next --small && [ -e "$MD/c" ] && [ ! -e "$MD/d" ]; }
check "cores: a selection goes before a whole suite" ms_small

# Many at once never take more than there is.
ms_many() {
  ms_reset
  local i
  for i in $(seq 1 16); do
    ms_run "m$i" /x/one 'until [ -e "$LEM_MACHINE_DIR/../go" ]; do sleep 0.05; done
      lem_cores_take 2 runtime
      (flock 9; cat "$LEM_MACHINE_DIR"/share.* | awk -F"|" "\$2 == \"held\" {n += \$1} END {print n}") 9>>"$LEM_MACHINE_DIR/cores.lock" >>"$LEM_MACHINE_DIR/../sums"
      sleep 0.5
      lem_cores_give "$LEM_CORES_SHARE"'
  done
  sleep 1
  : >"$MD/go"
  for i in $(seq 1 16); do ms_has "m$i" || return 1; done
  [ "$(grep -c . "$MD/sums")" = 16 ] && ! awk '$1 > 8 {f = 1} END {exit !f}' "$MD/sums"
}
check "cores: sixteen runs asking at once never hold more than the machine has" ms_many

ms_ci() {
  ms_reset
  ms_run a /x/one 'export GITHUB_ACTIONS=true; for i in 1 2 3 4 5 6 7 8 9; do lem_cores_take 8 runtime; done; [ -z "$LEM_CORES_SHARE" ] || exit'
  ms_has a && [ -z "$(ls -A "$MD/dir")" ] && [ ! -s "$MD/a.err" ]
}
check "cores: on a CI runner nothing is taken, written or waited for" ms_ci
ms_link() {
  ms_reset
  mv "$MD/dir" "$MD/other" && ln -s "$MD/other" "$MD/dir"
  ms_run a /x/one 'lem_cores_take 8 runtime'
  ms_has a && [ -z "$(ls -A "$MD/other")" ]
}
check "cores: a link in the directory's place is never written into" ms_link

# Without its rule each fails. The planted library is what the runs source.
ms_plant() { # NAME SED TEST
  sed "$2" scripts/lib/build.sh >"$MS/build.sh"
  if cmp -s scripts/lib/build.sh "$MS/build.sh"; then bad "cores guard: $1 (the plant changed nothing)"; return; fi
  MS_LIB="$MS/build.sh"
  check "cores guard: $1 fails" not "$3"
  MS_LIB="$REPO/scripts/lib/build.sh"
}
ms_plant "a share outliving its process" 's/^    \[ "\${live\[\$pid\.\$start\]}" = 1 \] ||.*//' ms_dead
ms_plant "the start time not compared" 's/lem_proc_start "\$pid" && \[ "\$REPLY" = "\$start" \]/lem_proc_start "$pid"/' ms_reused
ms_plant "no part past the cores" 's/total \* 5 \/ 4/total/' ms_quarter
ms_plant "--now waiting like the rest" 's/--now) class=now;/--now) class=0;/' ms_now
ms_plant "first come, first served" 's/"\${by\[\$co\]:-0}" "\$n"$/0 "$n"/' ms_least
ms_plant "a selection queued as a suite" 's/--small) class=0;/--small) class=1;/' ms_small
# The gap between the count and the claim is what the lock closes.
ms_plant "counting without the lock" 's/^  flock --timeout 30 9 ||.*//; s/^  t=\$((ticket + 1)) state=held$/&; sleep 0.3/' ms_many
ms_plant "a CI runner counting too" 's/ && \[ "\${GITHUB_ACTIONS:-}" != true \]//' ms_ci
ms_plant "a link followed" 's/^  \[ ! -L "\$d" \] && /  /' ms_link

# The sweep. The fake docker lists four runs' containers and networks: one
# gone, one alive (this process), one of another process namespace and one of
# another boot.
ms_reset
sleep 60 & MS_GONE=$!
lem_proc_start "$MS_GONE"
MS_RUN="$LEM_RUN"
MS_AT="${MS_RUN%/*/*}"
MS_GONE_RUN="$MS_AT/$MS_GONE/$REPLY"
kill -9 "$MS_GONE"; wait "$MS_GONE" 2>/dev/null
MS_OTHER_NS="${MS_RUN%%/*}/1/$MS_GONE/5"
MS_OTHER_BOOT="00000000-0000-0000-0000-000000000000/${MS_AT#*/}/$MS_GONE/5"
ms_sweeps() { # LIBRARY: it removes what the gone run left, and that alone
  fake_reset
  {
    echo "$MS_GONE_RUN|container|c-gone|"
    echo "$MS_RUN|container|c-live|"
    echo "$MS_OTHER_NS|container|c-ns|"
    echo "$MS_OTHER_BOOT|container|c-boot|"
    echo "|container|c-none|"
  } >"$FAKE/ps_ids"
  {
    echo "$MS_GONE_RUN|network|n-gone|"
    echo "$MS_GONE_RUN|network|n-proj|lem-rt-abc-1"
    echo "$MS_GONE_RUN|network|n-else|someone-elses"
    echo "$MS_RUN|network|n-live|lem-rt-live-1"
    echo "$MS_OTHER_NS|network|n-ns|lem-rt-ns-1"
  } >"$FAKE/networks"
  (
    LEM_MACHINE_DIR="$MD/dir"
    . "$1"
    LEM_RUN="$MS_RUN"
    lem_teardown_project() { echo "REMOVAL: project $1" >>"$FAKE/calls"; }
    lem_sweep
  ) 2>"$MD/err"
  [ "$(sed -n 's/^REMOVAL: //p' "$FAKE/calls" | sort | paste -sd';')" = "network rm n-gone;project lem-rt-abc-1;rm -f c-gone" ]
}
check "sweep: what a gone run left up goes; a live run's, another namespace's or boot's, and what is not Lem's stay" ms_sweeps scripts/lib/build.sh
check "sweep: ... saying so, once" test "$(grep -c "removing what a run that is gone left up (process $MS_GONE)" "$MD/err")" = 1
ms_sweep_plant() { # NAME SED
  sed "$2" scripts/lib/build.sh >"$MS/build.sh"
  if cmp -s scripts/lib/build.sh "$MS/build.sh"; then bad "sweep guard: $1 (the plant changed nothing)"; return; fi
  check "sweep guard: $1 fails" not ms_sweeps "$MS/build.sh"
}
ms_sweep_plant "a run of another namespace or boot taken for gone" 's/^  \[ "\$at" = "\${LEM_RUN%\/\*\/\*}" \] && lem_proc_start 1 || return 1$//'
ms_sweep_plant "a live run taken for gone" 's/^  ! lem_proc_start "\$pid" || .*/  true/'
ms_sweep_plant "a project not Lem's torn down" 's/^        "network lem-"\*)/        "network "*)/'
check "sweep: every harness that builds sweeps first" bash -c 'sed -n "/^lem_builder() {/,/^}/p" scripts/lib/build.sh | sed -n 2,4p | grep -qx "  lem_sweep"'
ms_no_sweep_on_ci() { fake_reset; (GITHUB_ACTIONS=true LEM_MACHINE_DIR="$MD/dir"; lem_sweep); [ ! -s "$FAKE/calls" ]; }
check "sweep: on a CI runner nothing is looked for" ms_no_sweep_on_ci

# No core dumps. The harnesses' containers come of docker(), which sets the
# limit, or of a compose file, where each service has it.
fake_reset
(docker run --rm img true; docker create img; docker network create n) >/dev/null
check "core dumps: a harness's docker run and create set the limit, and name the run" \
  test "$(grep -cE "^(run|create) --ulimit core=0 --label org\.lem\.run=$LEM_RUN " "$FAKE/calls")" = 2
check "core dumps: a network names its run too" grep -qx "network create --label org.lem.run=$LEM_RUN n" "$FAKE/calls"
# A docker run that is not the function's and does not set the limit itself:
# another program's child, or a script without the library.
ms_bypass() { # DIR: the scripts that would
  local f
  for f in $(find "$1" -name '*.sh' -not -path '*/test/*' -not -path '*/hooks/*' -not -name build.sh); do
    ! grep -E '(exec|command|env|nohup|setsid|xargs|timeout)( +[^ |;&]+)* +docker +(run|create|network create)' "$f" | grep -qv -- '--ulimit core=0' || echo "$f"
  done
  for f in $(grep -lE '(^|[^a-z`-])docker +(run|create) +(-|")' $(find "$1" -name '*.sh' -not -path '*/test/*' -not -path '*/hooks/*')); do
    [ "${f##*/}" = build.sh ] || grep -q '^ *\. .*lib/build\.sh"$' "$f" || echo "$f"
  done
}
check "core dumps: no script's docker run goes round it [$(ms_bypass scripts | paste -sd' ')]" test -z "$(ms_bypass scripts)"
mkdir -p "$MS/by"
printf 'timeout 5 docker run --rm x\n' >"$MS/by/a.sh"; printf 'docker run --rm x\n' >"$MS/by/b.sh"
printf '. "$R/scripts/lib/build.sh"\ndocker run --rm x\n' >"$MS/by/c.sh"
check "core dumps guard: a run that goes round it is found" test "$(ms_bypass "$MS/by" | sed 's#.*/##' | sort -u | paste -sd' ')" = "a.sh b.sh"
# Each service sets it, or merges an anchor that does.
ms_compose() { # FILE: services without it
  awk '
    /^x-[a-z-]+: &/ {top = $2; sub(/^&/, "", top); svc = ""; next}
    /^services:/ {on = 1; top = ""; next}
    /^[a-z]/ {top = ""; on = 0; next}
    on && /^  [a-z-]+:$/ {svc = $1; sub(/:$/, "", svc); all[svc] = 1; next}
    /^ +<<: \*/ {a = $2; sub(/^\*/, "", a); if (top != "") up[top] = a; else if (svc != "" && $0 ~ /^    <</) up["s:" svc] = a}
    /^ +ulimits: \{ core: 0 \}$/ {if (top != "") has[top] = 1; else if (svc != "") has["s:" svc] = 1}
    END {n = 0; for (s in all) {n++; k = "s:" s; while (k != "" && !(k in has)) k = up[k]; if (k == "") print s}; if (n < 5) print "too few services read: " n}' "$1" || echo "unread"
}
for f in /work/carriers/web/tests-runtime/compose.yaml /work/carriers/e2e/compose.yaml; do
  check "core dumps: every service of $f has the limit [$(ms_compose "$f" | paste -sd' ')]" test -z "$(ms_compose "$f")"
  sed '0,/^    ulimits: { core: 0 }$/{/^    ulimits: { core: 0 }$/d}' "$f" >"$MS/c.yaml"
  check "core dumps guard: a service of $f without it is found" test "$(ms_compose "$MS/c.yaml")" = certs
done
check "core dumps: both suites check it on the containers Docker made" \
  test "$(grep -cF '[ "$limits" = "core=0," ]' scripts/runtime-e2e.sh scripts/e2e.sh | paste -sd' ')" = "scripts/runtime-e2e.sh:1 scripts/e2e.sh:1"
ms_reset
fake_reset
