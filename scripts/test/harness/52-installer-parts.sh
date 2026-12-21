#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The installer's cases run in several containers (installer-test.sh's PARTS):
# every section cases.sh knows, but the downloaded release's, is run by
# exactly one of them, and CI runs the whole script on every distribution.
IP_CASES=/work/e2e-src/installer/cases.sh
ip_known() { sed -n '/^for s in "\${sections\[@\]}"; do$/,$p' "$1" | sed -nE 's/^    ([a-z]+)\) .*/\1/p' | grep -vx shipped | sort; }
ip_run() { # installer-test.sh: the sections its containers run: PARTS', and --bootstrap-only's
  { sed -n '/^declare -A PARTS=($/,/^)$/p' "$1" | sed -nE 's/^  \[[a-z]+\]="([a-z ]+)"$/\1/p' | tr ' ' '\n'
    ! grep -q 'lem-installer-test-entry --bootstrap-only || rc' "$1" || echo bootstrap; } | sort
}
ip_ok() { # installer-test.sh, cases.sh
  local parts
  [ "$(ip_known "$2" | wc -l)" -ge 5 ] && [ "$(ip_run "$1")" = "$(ip_known "$2")" ] || return 1
  # Every part is started, and none is that has no cases.
  parts="$(sed -n '/^declare -A PARTS=($/,/^)$/p' "$1" | sed -nE 's/^  \[([a-z]+)\]=.*/\1/p' | sort | paste -sd' ')"
  [ "$(sed -nE 's/^  \[ "\$phase" != lifecycle \] \|\| parts=\(([a-z ]+)\)$/\1/p' "$1" | tr ' ' '\n' | sort | paste -sd' ')" = "$parts" ] &&
    grep -qx "phases=(bootstrap lifecycle)" "$1"
}
check "installer parts: every section of cases.sh runs in exactly one container" ip_ok scripts/installer-test.sh "$IP_CASES"
ip_plant() { # NAME SED FILE-OF(test|cases)
  local t=scripts/installer-test.sh c="$IP_CASES"
  ip_ok "$t" "$c" || { bad "installer parts plant $1: the files as they are must pass first"; return; }
  sed "$2" "$([ "$3" = test ] && echo "$t" || echo "$c")" >/tmp/ip.sh
  cmp -s /tmp/ip.sh "$([ "$3" = test ] && echo "$t" || echo "$c")" && { bad "installer parts plant $1: nothing changed"; return; }
  if [ "$3" = test ]; then t=/tmp/ip.sh; else c=/tmp/ip.sh; fi
  check "installer parts guard: $1 fails" eval '! ip_ok "$t" "$c"'
}
ip_plant "a section dropped" 's/"legacy tmuxera rc prod"/"legacy tmuxera rc"/' test
ip_plant "a section run twice" 's/"legacy tmuxera rc prod"/"legacy tmuxera rc prod lifecycle"/' test
ip_plant "a part never started" 's/parts=(lifecycle upgrades)$/parts=(lifecycle)/' test
ip_plant "the bootstrap phase gone from the whole run" 's/^phases=(bootstrap lifecycle)$/phases=(lifecycle)/' test
ip_plant "a new section no container runs" 's/^    legacy) .*/&\n    fresh) case_fresh ;;/' cases
ip_ci() { [ "$(grep -E 'installer-test\.sh' "$1" | grep -E '^ +run: ')" = '        run: ./scripts/installer-test.sh ${{ matrix.distro }}' ]; }
check "installer parts: installer.yml runs the whole script, once a distribution" ip_ci .github/workflows/installer.yml
sed 's/installer-test.sh \${{ matrix.distro }}/installer-test.sh --bootstrap-only ${{ matrix.distro }}/' .github/workflows/installer.yml >/tmp/ip.yml
check "installer parts guard: installer.yml running the bootstrap alone fails" eval '! ip_ci /tmp/ip.yml'
echo e2e/installer/cases.sh >/tmp/ip.files
check "installer parts: a change to cases.sh alone runs these tests on its pull request" \
  grep -qx "harness=true" <(CI_TIER=fast bash scripts/ci-paths.sh --files /tmp/ip.files)
# The wait loop, run as it is on a planted part: only a log that ends with
# checks passed and none failed is a pass, whatever the container's exit.
ip_loop() { # EXIT LOG-TEXT [SCRIPT]
  local OUT=/tmp/ip.out rc=0 pids=() runs=("alma9 upgrades")
  mkdir -p "$OUT"
  printf '%s\n' "$2" >"$OUT/alma9-upgrades.log"
  (exit "$1") &
  pids=("$!")
  eval "$(sed -n '/^ran_all() {/p; /^  for i in "\${!runs\[@\]}"; do$/,/^  done$/p' "${3:-scripts/installer-test.sh}")" >/dev/null 2>&1
  [ "$rc" = 0 ]
}
check "installer parts: a part that passed its checks passes" ip_loop 0 "installer-test: 80 passed, 0 failed"
for l in "" "installer-test: 0 passed, 0 failed" "installer-test: 79 passed, 1 failed"; do
  check "installer parts: exit 0 with the log saying [$l] fails" not ip_loop 0 "$l"
done
check "installer parts: a part that exits 1 fails, whatever its log" not ip_loop 1 "installer-test: 80 passed, 0 failed"
sed 's/ && ran_all "[^"]*"; then/; then/' scripts/installer-test.sh >/tmp/ip.sh
check "installer parts guard: without the log read, an empty log passes" ip_loop 0 "" /tmp/ip.sh
