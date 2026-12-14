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

# The checkers name no shard, so the jobs each suite runs are pinned here:
# a job, lane or shard added or dropped fails until this list changes with
# it. Each `k/N` set in the names is whole, 1 to N.
SV_PINNED='go.yml|go;go (tmux 3.2a);go (tmux 3.8);go verdict;reuse
e2e.yml|e2e (chromium:1/4);e2e (chromium:2/4);e2e (chromium:3/4);e2e (chromium:4/4);e2e (cut);e2e (firefox:1/3 webkit:1/3);e2e (firefox:2/3 webkit:2/3);e2e (firefox:3/3 webkit:3/3);e2e (probe:1/4);e2e (probe:2/4);e2e (probe:3/4 probe:4/4);e2e (samesite:1/3);e2e (samesite:2/3 allowance);e2e (samesite:3/3);e2e verdict
runtime-e2e.yml|reuse;runtime-e2e (chromium 1/2);runtime-e2e (chromium 2/2);runtime-e2e (firefox 1/2);runtime-e2e (firefox 2/2);runtime-e2e verdict;runtime-e2e (webkit 1/2);runtime-e2e (webkit 2/2)
bundle.yml|bundle (part 1);bundle (part 2);bundle verdict;reuse
installer.yml|installer (alma9);installer (debian12);installer (ubuntu2204);installer verdict;release pipeline;reuse
macos.yml|darwin unit tests (macos-15 arm64);reuse
macos-installer.yml|curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify'"'"'s steps);install, both LaunchAgents, uninstall (macos-15 arm64);macos-installer verdict;reuse;test releases with the darwin tarball (ubuntu)'
sv_expand() { # workflow file: every job's name as main's push run expands it, one a line, sorted; UNREADABLE for a matrix this cannot read
  awk '
    function flush(   i, k, n, m, cur, nxt, v, nv, j) {
      if (id == "") return
      if (nm == "") nm = id
      n = 1; cur[1] = nm
      for (k = 1; k <= nk; k++) {
        m = 0; nv = split(vals[k], v, "\034")
        if (nv == 0) {print "UNREADABLE"; return}
        for (i = 1; i <= n; i++) for (j = 1; j <= nv; j++) {s = cur[i]; gsub("\\$\\{\\{ matrix\\." keys[k] " \\}\\}", v[j], s); nxt[++m] = s}
        n = m; for (i = 1; i <= n; i++) cur[i] = nxt[i]
      }
      for (i = 1; i <= n; i++) print (index(cur[i], "${{") ? "UNREADABLE" : cur[i])
    }
    /^jobs:$/ {j = 1; next}
    !j {next}
    /^[^ #]/ {flush(); id = ""; j = 0; next}
    /^  [A-Za-z0-9_-]+:$/ {flush(); id = substr($0, 3, length($0) - 3); nm = ""; nk = 0; mx = 0; next}
    /^    name: / {nm = substr($0, 11); next}
    /^      matrix:$/ {mx = 1; next}
    mx && /^ *#/ {next}
    mx && /^        [a-z_]+: \[.*\]$/ {
      k = $0; sub(/^ +/, "", k); sub(/:.*/, "", k); v = $0; sub(/^[^[]*\[/, "", v); sub(/\]$/, "", v); gsub(/, */, "\034", v)
      keys[++nk] = k; vals[nk] = v; next}
    mx && /^        exclude: \$\{\{ .* \}\}$/ {next}
    mx && /^        (include|exclude):/ {print "UNREADABLE"; next}
    mx && /^        [a-z_]+:$/ {k = $0; sub(/^ +/, "", k); sub(/:$/, "", k); keys[++nk] = k; vals[nk] = ""; next}
    mx && /^          - / {v = substr($0, 13); gsub(/^"|"$/, "", v); vals[nk] = (vals[nk] == "" ? v : vals[nk] "\034" v); next}
    mx && /^        / {print "UNREADABLE"; next}
    mx && !/^        / {mx = 0}
    END {flush()}' "$1" | sort
}
# Each matrix exclude expression, as written (sv_expand reads main's push
# run as excluding nothing).
SV_EXCLUDES="$(cat <<'EXCLUDES'
e2e.yml|exclude: ${{ fromJSON(inputs.tier == 'fast' && '[{"lanes":"probe:1/4"},{"lanes":"probe:2/4"},{"lanes":"probe:3/4 probe:4/4"},{"lanes":"samesite:1/3"},{"lanes":"samesite:2/3 allowance"},{"lanes":"samesite:3/3"},{"lanes":"cut"},{"lanes":"firefox:1/3 webkit:1/3"},{"lanes":"firefox:2/3 webkit:2/3"},{"lanes":"firefox:3/3 webkit:3/3"}]' || (github.event_name == 'pull_request' || github.event_name == 'merge_group') && !inputs.all_engines && '[{"lanes":"firefox:1/3 webkit:1/3"},{"lanes":"firefox:2/3 webkit:2/3"},{"lanes":"firefox:3/3 webkit:3/3"}]' || '[]') }}
runtime-e2e.yml|exclude: ${{ fromJSON((github.event_name == 'pull_request' || github.event_name == 'merge_group') && '[{"engine":"chromium"}]' || '[]') }}
EXCLUDES
)"
sv_pinned_ok() { # the workflows directory
  local wf want got
  while IFS='|' read -r wf want; do
    got="$(sv_expand "$1/$wf")"
    [ "$got" = "$(tr ';' '\n' <<<"$want" | sort)" ] || { echo "$wf: its jobs are not the pinned list" >&2; return 1; }
    # Every k/N set whole: for each prefix and N, k runs 1 to N.
    { grep -oE '[a-z]+[: ][0-9]+/[0-9]+' <<<"$got" || true; } | sed -E 's/[: ]/ /; s#/# #' | sort -u |
      awk '{n[$1 " " $3]++; if ($2 < 1 || $2 > $3) bad = 1} END {for (k in n) {split(k, a, " "); if (n[k] != a[2]) bad = 1}; exit bad}' ||
      { echo "$wf: a shard set is not whole" >&2; return 1; }
  done <<<"$SV_PINNED"
  [ "$(cut -d'|' -f1 <<<"$SV_PINNED" | sort | tr '\n' ' ')" = "$(tr ' ' '\n' <<<"$SV_FILES macos.yml" | sort | tr '\n' ' ')" ] || return 1
  while IFS='|' read -r wf want; do
    [ "$(grep -E '^ *exclude:' "$1/$wf" | sed 's/^ *//')" = "$(awk -v w="$wf" 'index($0, w "|") == 1 {print substr($0, length(w) + 2)}' <<<"$SV_EXCLUDES")" ] ||
      { echo "$wf: its matrix exclude is not the pinned one" >&2; return 1; }
  done <<<"$SV_PINNED"
}
check "suite verdicts: each suite workflow's jobs are the pinned list, every shard set whole" sv_pinned_ok .github/workflows
svpplant() { # file, sed script
  rm -rf "$SVD" && cp -r .github/workflows "$SVD" && sed -i "$2" "$SVD/$1"
  ! cmp -s ".github/workflows/$1" "$SVD/$1" && ! sv_pinned_ok "$SVD" 2>/dev/null
}
check "suite verdicts guard: a runtime-e2e shard dropped fails" svpplant runtime-e2e.yml 's/^        shard: \[1, 2\]$/        shard: [1]/'
check "suite verdicts guard: an e2e lane dropped fails" svpplant e2e.yml '/^          - "cut"$/d'
check "suite verdicts guard: go (tmux 3.2a) removed from go.yml fails" \
  svpplant go.yml '/^  go-tmux-32a:$/,/^  verdict:$/{/^  verdict:$/!d}; s/^    needs: \[reuse, go, go-tmux, go-tmux-32a\]$/    needs: [reuse, go, go-tmux]/'
check "suite verdicts guard: an installer distro added fails" svpplant installer.yml 's/^        distro: \[debian12, ubuntu2204, alma9\]$/        distro: [debian12, ubuntu2204, alma9, debian13]/'
check "suite verdicts guard: runtime-e2e.yml's exclude rewritten to drop a shard on main fails" \
  svpplant runtime-e2e.yml "s/ || '\[\]') }}\$/ || '[{\"shard\":2}]') }}/"
check "suite verdicts guard: an exclude expression in bundle.yml, pinned nowhere, fails" \
  svpplant bundle.yml "s/^        part: \[1, 2\]\$/        part: [1, 2]\n        exclude: \${{ fromJSON('[]') }}/"
