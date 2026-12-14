#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 29: suite verdicts.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 29. each suite workflow ends in one verdict job under a stable name
# Its shards can then be renamed without touching what the hosts read.
# Each verdict needs every other job of its workflow, always runs, holds
# no permission, and runs the same step, run here as written: green only
# when every job passed, or when reuse.yml proved the suite on main's
# first attempt and every job was skipped for it.
SV_FILES="go.yml e2e.yml runtime-e2e.yml bundle.yml installer.yml macos-installer.yml"
SV_STEP='      - name: Every job passed, or all were skipped for a proven reuse'
sv_jobs() { sed -n '/^jobs:$/,$p' "$1" | sed -nE 's/^  ([A-Za-z0-9_-]+):$/\1/p'; }
sv_block() { sed -n '/^jobs:$/,$p' "$1" | sed -n '/^  verdict:$/,/^  [A-Za-z0-9_-]*:$/p' | sed '1!{/^  [A-Za-z0-9_-]*:$/d}'; }
sv_script() { # the verdict step's run script, unindented
  sv_block "$1" | awk -v s="$SV_STEP" '$0 == s {p = 1; next} p && /^        run: \|$/ {r = 1; next}
    r && /^          / {sub(/^          /, ""); print; next} r {exit}'
}
verdicts_ok() { # the workflows directory
  local d="$1" f y b others needs script first=""
  for f in $SV_FILES; do
    y="$d/$f"
    [ -f "$y" ] || return 1
    [ "$(sv_jobs "$y" | grep -cx verdict)" = 1 ] || { echo "$f: not one verdict job" >&2; return 1; }
    [ "$(grep -c '^    name: .*verdict' "$y")" = 1 ] || { echo "$f: another job named a verdict" >&2; return 1; }
    b="$(sv_block "$y")"
    [ "$(sed -n 2,3p <<<"$b")" = "$(printf '    name: %s verdict\n    if: always()' "${f%.yml}")" ] ||
      { echo "$f: the verdict is not \`${f%.yml} verdict\` on always()" >&2; return 1; }
    [ "$(grep -c '^    if:' <<<"$b")" = 1 ] && grep -qx '    permissions: {}' <<<"$b" || { echo "$f: the verdict's condition or permissions" >&2; return 1; }
    others="$(sv_jobs "$y" | grep -vx verdict | sort)"
    needs="$(sed -nE 's/^    needs: \[(.*)\]$/\1/p' <<<"$b" | tr -d ' ' | tr ',' '\n' | sort)"
    [ -n "$others" ] && [ "$others" = "$needs" ] || { echo "$f: the verdict does not need every other job" >&2; return 1; }
    # The liveness check, then the verdict's step, and nothing more.
    [ "$(sed -n '/^    steps:$/,$p' <<<"$b" | sed -n "2,$(($(wc -l <<<"$QUEUE_LIVE") + 1))p")" = "$QUEUE_LIVE" ] || return 1
    [ "$(grep -c '^      - ' <<<"$b")" = 2 ] && grep -qxF "$SV_STEP" <<<"$b" || { echo "$f: not the verdict's step" >&2; return 1; }
    script="$(sed -n "/^$SV_STEP\$/,\$p" <<<"$b")"
    [ -n "$first" ] || first="$script"
    [ "$script" = "$first" ] || { echo "$f: its verdict step differs from ${SV_FILES%% *}'s" >&2; return 1; }
  done
  # macos.yml needs none: one job besides reuse, no matrix, its name already stable.
  [ "$(sv_jobs "$d/macos.yml" | tr '\n' ' ')" = "reuse darwin " ] && ! grep -q '^    strategy:' "$d/macos.yml" ||
    { echo "macos.yml: more than its one job: give it a verdict" >&2; return 1; }
}
check "suite verdicts: one per suite workflow, always(), no permissions, needing every other job" verdicts_ok .github/workflows
SVD=/tmp/sv
svplant() { # file, sed script
  rm -rf "$SVD" && cp -r .github/workflows "$SVD" && sed -i "$2" "$SVD/$1"
  ! cmp -s ".github/workflows/$1" "$SVD/$1" && ! verdicts_ok "$SVD" 2>/dev/null
}
check "suite verdicts guard: a job missing from go.yml's verdict's needs fails" svplant go.yml 's/^    needs: \[reuse, go, go-tmux, go-tmux-32a\]$/    needs: [reuse, go, go-tmux]/'
check "suite verdicts guard: a new job in bundle.yml its verdict does not need fails" svplant bundle.yml '/^  verdict:$/i\  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: true\n'
check "suite verdicts guard: a new job with a capital in its id that bundle.yml's verdict does not need fails" svplant bundle.yml '/^  verdict:$/i\  Extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: true\n'
check "suite verdicts guard: the verdict on !cancelled() fails" svplant installer.yml 's/^    if: always()$/    if: ${{ !cancelled() }}/'
check "suite verdicts guard: the verdict renamed fails" svplant runtime-e2e.yml 's/^    name: runtime-e2e verdict$/    name: runtime verdict/'
check "suite verdicts guard: the verdict with permissions fails" svplant e2e.yml 's/^    permissions: {}$/    permissions: write-all/'
check "suite verdicts guard: one workflow's verdict step changed fails" svplant macos-installer.yml 's/^            success:skipped) .*/            success:skipped) exit 0 ;;/'
check "suite verdicts guard: the verdict job dropped fails" svplant bundle.yml '/^  verdict:$/,$d'
check "suite verdicts guard: a second job in macos.yml fails" svplant macos.yml '$a\  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: true'

# The step's logic, on needs as GitHub gives them (toJSON(needs)).
SVS=/tmp/sv-step.sh
sv_needs() { # REUSE (none: no reuse job) PROVEN (-: empty) RESULT...: the needs of reuse and of one job per RESULT
  local reuse="$1" proven="${2#-}" i=0 o r
  shift 2
  o='{}'
  [ "$reuse" = none ] || o="$(jq -c --arg r "$reuse" --arg p "$proven" '.reuse = {result: $r, outputs: {proven: $p}}' <<<"$o")"
  for r in "$@"; do i=$((i + 1)); o="$(jq -c --arg r "$r" --arg j "job$i" '.[$j] = {result: $r, outputs: {}}' <<<"$o")"; done
  printf '%s' "$o"
}
sv_run() { NEEDS="$(sv_needs "$2" "$3" "${@:5}")" ATTEMPT="$4" PATH=/usr/bin:/bin bash -eo pipefail "$1" >/dev/null 2>&1; }
sv_logic_ok() { # the step's script
  # Green: everything ran and passed (main, the queue, a pull request, a
  # schedule), and a suite main skipped for a proven reuse on attempt 1.
  sv_run "$1" success false 1 success success || return 1
  sv_run "$1" skipped - 1 success success success || return 1
  sv_run "$1" success true 1 success || return 1
  sv_run "$1" none - 1 success || return 1
  sv_run "$1" success true 1 skipped skipped skipped || return 1
  # Red: anything else.
  local c
  for c in "success false 1 success failure" "success false 1 cancelled success" "skipped - 1 success skipped" \
    "skipped - 1 skipped skipped" "success false 1 skipped skipped" "success true 2 skipped skipped" \
    "success true 1 success skipped" "failure - 1 success success" "cancelled - 1 success" "success true 1" \
    "none - 1 skipped" "none - 1 cancelled" "none - 1 failure success" "none - 1"; do
    # shellcheck disable=SC2086
    ! sv_run "$1" $c || { echo "verdict green on: $c" >&2; return 1; }
  done
}
sv_script .github/workflows/go.yml >"$SVS"
check "suite verdicts: the step is read from go.yml" grep -q 'success:skipped)' "$SVS"
check "suite verdicts: green when all passed or a proven reuse skipped all; red on a failed, cancelled or unproven skip" sv_logic_ok "$SVS"
svmut() { sed "$1" "$SVS" >/tmp/sv-mut.sh && ! cmp -s "$SVS" /tmp/sv-mut.sh && ! sv_logic_ok /tmp/sv-mut.sh 2>/dev/null; }
check "suite verdicts: a step that ignores the attempt fails" svmut 's/ || \[ "\$ATTEMPT" != 1 \]//'
check "suite verdicts: a step that ignores the proof fails" svmut 's/\[ "\$proven" != true \] || //'
check "suite verdicts: a step that takes a skip for a pass fails" svmut 's/ | skipped:success)/ | skipped:success | skipped:skipped)/'
check "suite verdicts: a step that takes a cancelled reuse for a pass fails" svmut 's/ | skipped:success)/ | skipped:success | cancelled:success)/'
check "suite verdicts: a step that passes on any skip fails" svmut 's/^  success:skipped) .*/  *:skipped) exit 0 ;;/'
check "suite verdicts: a step that passes on any result mix holding success fails" svmut 's/^  none:success | /  *success* | none:success | /'

# The hosts (lem-green), release-check (ci-full-green.sh) and the reuse
# proof (ci-reuse.sh) read each suite by its verdict, never by its shards,
# so a shard count can change without stalling a host that judges the new
# commit with its own older table. ci-reuse.sh keeps gate.yml's own
# `runtime (chromium n/4)` beside runtime's verdict: in the queue they run
# the Chromium specs, outside every verdict.
SV_CALLERS="runtime:runtime-full:runtime-e2e go:go-full:go bundle:bundle:bundle installer:installer:installer macos_installer:macos-installer:macos-installer"
sv_reuse_jobs() { # ci-reuse.sh, suite: its jobs_of
  bash -c '. <(sed -n "/^jobs_of() {\$/,/^}\$/p" "$1") && jobs_of "$2"' _ "$1" "$2"
}
sv_tables_ok() { # lem-green, ci-full-green.sh, ci-reuse.sh
  local f row e suite caller wf got want
  for f in $SV_FILES; do
    row="$(bash "$1" want | awk -F'|' -v w="$f" '$1 == w {print $3}')"
    [ "$row" = "${f%.yml} verdict" ] || { echo "$1: $f reads \"$row\", not its verdict alone" >&2; return 1; }
    row="$(bash "$2" --want | awk -F'|' -v w="$f" '$1 == w {print $3}')"
    [ "$row" = "${f%.yml} verdict" ] || { echo "$2: $f reads \"$row\", not its verdict alone" >&2; return 1; }
  done
  for e in $SV_CALLERS; do
    IFS=: read -r suite caller wf <<<"$e"
    got="$(sv_reuse_jobs "$3" "$suite")"
    want="$caller / $wf verdict"
    [ "$suite" != runtime ] || want="$(printf 'runtime (chromium %s/4)\n' 1 2 3 4)"$'\n'"$want"
    [ "$got" = "$want" ] || { echo "$3: $suite reads \"$got\", not its verdict" >&2; return 1; }
  done
}
check "suite verdicts: lem-green, ci-full-green.sh and ci-reuse.sh read each suite by its verdict" \
  sv_tables_ok deploy/bin/lem-green scripts/ci-full-green.sh scripts/ci-reuse.sh
SVT=/tmp/sv-tables
svtplant() { # which (1 lem-green, 2 ci-full-green.sh, 3 ci-reuse.sh), sed script: the table check fails on the planted copy
  local f=(deploy/bin/lem-green scripts/ci-full-green.sh scripts/ci-reuse.sh) i="$(($1 - 1))"
  rm -rf "$SVT" && mkdir -p "$SVT" && sed "$2" "${f[$i]}" >"$SVT/x" && ! cmp -s "${f[$i]}" "$SVT/x" || return 1
  f[i]="$SVT/x"
  ! sv_tables_ok "${f[@]}" 2>/dev/null
}
check "suite verdicts guard: lem-green reading go.yml's shards fails" \
  svtplant 1 's/^go\.yml|go|go verdict$/go.yml|go|go;go (tmux 3.8);go (tmux 3.2a)/'
check "suite verdicts guard: ci-full-green.sh reading a shard beside bundle.yml's verdict fails" \
  svtplant 2 's/^bundle\.yml|bundle|bundle verdict$/bundle.yml|bundle|bundle verdict;bundle (part 1)/'
check "suite verdicts guard: ci-reuse.sh reading an installer shard for its verdict fails" \
  svtplant 3 "s|'installer / installer verdict'|'installer / installer (debian12)'|"
