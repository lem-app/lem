#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A part's container is held to what the part is charged (scripts/lib/cores.sh).
CC="$(mktemp -d)"
mkdir -p "$CC/bin" && mkdir -m 700 "$CC/dir"
cat >"$CC/bin/docker" <<'EOS'
#!/bin/bash
[ "$1" != info ] || { echo "$CC_QUOTA"; exit; }
echo "$*" >>"$CC_LOG"
EOS
printf '#!/bin/sh\n' >"$CC/bin/ip"
chmod +x "$CC/bin/docker" "$CC/bin/ip"
CC_ENV=(env -u GITHUB_ACTIONS CC_LOG="$CC/log" LEM_MACHINE_DIR="$CC/dir" PATH="$CC/bin:$PATH")
cc_run() { # COMMANDS, on a machine of 128 cores
  : >"$CC/log"
  "${CC_ENV[@]}" CC_QUOTA="${CC_QUOTA:-true}" bash -c '
    . scripts/lib/build.sh && . scripts/lib/cores.sh || exit 1
    LEM_CORES=128 LEM_CORES_ALL=160 LEM_CORES_KEPT=0
    eval "$1"' _ "$1" >"$CC/said" 2>&1
}
cc_cap() { cc_run "$1; "'echo "$LEM_CORES_GOT $LEM_CORES_CAP $(printenv LEM_CORES_CAP)"' && [ "$(tail -1 "$CC/said")" = "$2" ]; }
check "cores cap: a part is held to its charge" cc_cap "lem_cores_take box" "2 2 2"
check "cores cap: ... a Go run to what it got" cc_cap "LEM_CORES_ALL=22; lem_cores_take topology 16 16; lem_cores_take go-test" "6 6 6"
check "cores cap: ... and one that goes on uncounted, to its least" cc_cap "flock() { return 1; }; lem_cores_take go-test" "4 4 4"
check "cores cap: none on a CI runner, which has no other suite" cc_cap "GITHUB_ACTIONS=true; lem_cores_take box" "2 0 "
CC_QUOTA=false
check "cores cap: none where the daemon cannot limit CPU time" cc_cap "lem_cores_take box" "2 0 0"
unset CC_QUOTA
check "cores cap: the dashboard's check is held to it" \
  eval 'cc_run "lem_dashboard_run img" && grep -q "^run .*--cpus 16 .*VITEST_MAX_WORKERS=15 img$" "$CC/log"'
cc_wired() { # ROOT CARRIERS: every other container a part starts
  local f
  for f in rt-box preview harness-test; do
    sed -e ':a' -e '/\\$/{N;s/\\\n//;ba' -e '}' "$1/scripts/$f.sh" | grep -E '^ *docker run .*\$(b|CONTAINER|1)"' | grep -F -- '--cpus "$LEM_CORES_CAP"' >/dev/null || return 1
  done
  awk '/^  [a-z]/ {on = /^  playwright:/} on && /^    cpus: \$\{RT_CPUS:-\$\{LEM_CORES_CAP:-0\}\}$/ {n++} END {exit n != 1}' "$2/web/tests-runtime/compose.yaml" &&
    awk '/^  [a-z]/ {on = /^  playwright:/} on && /^    cpus: \$\{LEM_CORES_CAP:-0\}$/ {n++} END {exit n != 1}' "$2/e2e/compose.yaml"
}
check "cores cap: boxes, previews, harness parts and both suites' browsers are started with it" cc_wired . /work/carriers
for f in rt-box preview harness-test; do
  rm -rf "${CC:?}/tree" && mkdir -p "$CC/tree/scripts" && cp scripts/*.sh "$CC/tree/scripts/"
  sed -i 's/ --cpus "\$LEM_CORES_CAP"//' "$CC/tree/scripts/$f.sh"
  check "cores cap guard: $f.sh without it fails" not cc_wired "$CC/tree" /work/carriers
done

# WebKit's software GL starts a thread a core.
for f in web/tests-runtime/images/Dockerfile e2e/images/Dockerfile; do
  check "cores cap: the browsers' image of $f draws with two threads" \
    eval 'sed -n "/^FROM playwright-deps AS playwright\$/,/^FROM /p" "/work/deps/$f" | grep -qx "ENV LP_NUM_THREADS=2"'
done

# Every spec on every engine is CI's to run.
cc_all() { : >"$CC/log"; "${CC_ENV[@]}" CC_QUOTA=true RT_ALL_ENGINES=1 "$@" >"$CC/said" 2>&1; }
cc_refused() { ! cc_all "$@" && [ ! -s "$CC/log" ] && grep -q "every spec on every engine .* full-ci .*RT_ALL_HERE=1" "$CC/said"; }
check "all engines: runtime-e2e.sh refuses every spec here, saying where instead" cc_refused bash scripts/runtime-e2e.sh
check "all engines: ... of one engine too" cc_refused env RT_PROJECT=webkit bash scripts/runtime-e2e.sh --project webkit --repeat-each 3
check "all engines: ... and so does rt-box.sh" cc_refused bash scripts/rt-box.sh --project webkit
cc_ok() { cc_run "RT_ALL_ENGINES=1; $1 lem_all_engines_ok x $2"; }
check "all engines: named specs are let through (burn-in.sh names some)" eval 'cc_ok "" "--project=webkit specs/a.spec.ts" && cc_ok "" keybar && cc_ok "" "-g flick"'
check "all engines: ... and RT_ALL_HERE=1, and a CI runner" eval 'cc_ok "RT_ALL_HERE=1;" "" && cc_ok "GITHUB_ACTIONS=true;" ""'
check "all engines: ... and without it, not" not cc_ok "" ""
rm -rf "${CC:?}"
