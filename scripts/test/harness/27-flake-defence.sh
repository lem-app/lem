#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A planted tree: two specs, one of them big, and a lib.
FS=web/tests-runtime/tests/specs FL=web/tests-runtime/tests/lib
mkdir -p "$FS" "$FL"
printf "test('a', () => {});\ntest('b', () => {});\n" >"$FS/small.spec.ts"
for i in $(seq 1 60); do printf "  test('t%s', () => {});\n" "$i"; done >"$FS/big.spec.ts"
printf "export const x = 1;\n" >"$FL/rt.ts"
BF=/tmp/bf
mkdir -p "$BF"
bplan() { # tier (fast, queue, full), then paths: the true keys
  printf '%s\n' "${@:2}" >"$BF/files"
  case "$1" in
    full) CI_FULL=1 bash scripts/ci-paths.sh --files "$BF/files" ;;
    *) CI_TIER="$1" bash scripts/ci-paths.sh --files "$BF/files" ;;
  esac | sed -n 's/=true$//p' | sort | tr '\n' ' '
}
bhas() { [[ " $(bplan "$@") " == *" burn_in "* ]]; }
check "ci-paths fast: a changed spec asks for its burn-in" bhas fast "$FS/small.spec.ts"
check "ci-paths fast: a changed spec beside a dashboard page still does" bhas fast "$FS/small.spec.ts" web/dashboard/src/components/MachineView.tsx
check "ci-paths fast: a changed spec beside CI's own paths: everything, and its burn-in" \
  bash -c '[[ " $1 " == *" full "* && " $1 " == *" burn_in "* ]]' _ "$(bplan fast "$FS/small.spec.ts" .github/workflows/gate.yml)"
check "ci-paths full (the full-ci label, with its paths): the burn-in too" bhas full "$FS/small.spec.ts"
check "ci-paths fast: a deleted spec asks for no burn-in" not bhas fast "$FS/gone.spec.ts"
check "ci-paths fast: a lib alone asks for no burn-in" not bhas fast "$FL/rt.ts"
check "ci-paths fast: the fakes ask for no burn-in" not bhas fast web/tests-runtime/fakecp/server.mjs
check "ci-paths queue: no burn-in in the queue" not bhas queue "$FS/small.spec.ts"
check "ci-paths: CI_FULL with no paths (a push, the schedule): no burn-in" \
  bash -c '! CI_FULL=1 bash scripts/ci-paths.sh | grep -qx burn_in=true'
check "ci-paths: every plan prints burn_in" bash -c 'printf "docs/x.md\n" >"$1/files"; for t in fast queue; do CI_TIER=$t bash scripts/ci-paths.sh --files "$1/files" | grep -qx burn_in=false || exit 1; done' _ "$BF"

# scripts/burn-in.sh --plan: the specs and the size.
bip() { printf '%s\n' "$@" >"$BF/files"; bash scripts/burn-in.sh --plan --files "$BF/files"; }
mx() { # engines, jobs an engine: the matrix line
  local e i m=""
  for e in $1; do for ((i = 1; i <= $2; i++)); do m+="${m:+,}{\"engine\":\"$e\",\"shard\":$i}"; done; done
  echo "matrix={\"include\":[$m]}"
}
check "burn-in --plan: a small spec, ten repeats, three jobs (one an engine)" \
  test "$(bip "$FS/small.spec.ts" docs/x.md | paste -sd' ')" = "specs=specs/small.spec.ts repeat=10 jobs=1 $(mx "chromium webkit firefox" 1)"
for i in $(seq 1 20); do printf "  test('t%s', () => {});\n" "$i"; done >"$FS/large.spec.ts"
# 20 tests: 1600 s of ten repeats, five machines of 360 s an engine.
check "burn-in --plan: a large spec, more machines an engine" \
  test "$(bip "$FS/large.spec.ts" | paste -sd' ')" = "specs=specs/large.spec.ts repeat=10 jobs=5 $(mx "chromium webkit firefox" 5)"
# 60 tests: 480 s a repeat, four repeats fill six machines of 360 s.
check "burn-in --plan: a bigger spec, fewer repeats on six machines" \
  test "$(bip "$FS/big.spec.ts" | paste -sd' ')" = "specs=specs/big.spec.ts repeat=4 jobs=6 $(mx "chromium webkit firefox" 6)"
for i in $(seq 1 12); do cp "$FS/big.spec.ts" "$FS/big$i.spec.ts"; done
check "burn-in --plan: many specs, never fewer than three repeats nor more than six machines" \
  bash -c 'o="$(printf "%s\n" "$1"/big*.spec.ts >"$2/files"; bash scripts/burn-in.sh --plan --files "$2/files")" && grep -qx repeat=3 <<<"$o" && grep -qx jobs=6 <<<"$o"' _ "$FS" "$BF"
rm -f "$FS"/big[0-9]*.spec.ts "$FS/large.spec.ts"

# A sweep: the plan against a base, in a real repository of its own.
BG=/tmp/bg
bg() { /usr/bin/git -C "$BG" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
bgplan() { (cd "$BG" && PATH="/usr/bin:/bin" bash scripts/burn-in.sh --plan HEAD^1 HEAD 2>/dev/null); }
mkdir -p "$BG/scripts" "$BG/$FS"
cp scripts/burn-in.sh "$BG/scripts/"
/usr/bin/git -C "$BG" init -q
for i in $(seq 1 16); do printf "// spec %s\ntest('a', () => {\n  f(1);\n});\n" "$i" >"$BG/$FS/s$i.spec.ts"; done
bg add -A && bg commit -qm base
for i in $(seq 1 16); do sed -i "s|^// spec $i\$|/* spec $i, reworded */\n|" "$BG/$FS/s$i.spec.ts"; done
bg commit -qam comments
check "burn-in --plan: a sweep of comment edits over 16 specs: nothing to repeat, no job" \
  test "$(bgplan | paste -sd' ')" = 'specs= repeat=10 jobs=0 matrix={"include":[]}'
sed -i 's/f(1)/f(2)/' "$BG/$FS/s7.spec.ts"
for i in $(seq 1 16); do printf '// once more\n' >>"$BG/$FS/s$i.spec.ts"; done
bg commit -qam code
check "burn-in --plan: a sweep with one code change: that spec alone" \
  test "$(bgplan | sed -n 's/^specs=//p')" = specs/s7.spec.ts
bg reset -q --hard HEAD~2
for i in $(seq 1 15); do sed -i "s|^// spec $i\$|// spec $i, reworded|" "$BG/$FS/s$i.spec.ts"; done
bg commit -qam few
check "burn-in --plan: comment edits to 15 specs, no sweep: every one repeated" \
  test "$(bgplan | sed -n 's/^specs=//p' | wc -w)" = 15

# A spec whose name git would put in quotes, or that is not UTF-8.
bgnamed() { # name, how: committed, changed, or not yet added
  local o
  bg reset -q --hard HEAD && bg clean -qfd && bg update-ref refs/remotes/origin/main HEAD
  printf "test('a', () => {});\n" >"$BG/$FS/$1.spec.ts"
  case "$2" in
    committed) bg add -A && bg commit -qm named && o="$(cd "$BG" && PATH=/usr/bin:/bin LC_ALL=C.UTF-8 bash scripts/burn-in.sh --plan HEAD^1 HEAD)"; bg reset -q --hard HEAD^ ;;
    changed) bg add -A && o="$(cd "$BG" && PATH=/usr/bin:/bin LC_ALL=C.UTF-8 bash scripts/burn-in.sh --plan)" ;;
    new) o="$(cd "$BG" && PATH=/usr/bin:/bin LC_ALL=C.UTF-8 bash scripts/burn-in.sh --plan)" ;;
  esac
  [ "$(sed -n 's/^specs=//p' <<<"$o")" = "specs/$1.spec.ts" ]
}
for how in committed changed new; do
  check "burn-in --plan: a spec git names in quotes, $how" bgnamed $'\303\251' "$how"
done
check "burn-in --plan: a spec whose name is not UTF-8" bgnamed $'\377' committed

# --code-changed: the stripper keeps strings, templates and regexes whole.
cc() { # old, new (printf formats): 0 when the code differs
  printf "$1" >"$BF/old.ts"; printf "$2" >"$BF/new.ts"
  bash scripts/burn-in.sh --code-changed "$BF/old.ts" "$BF/new.ts"
}
check "code-changed: a comment and a blank line: no" not cc 'f(1); // a\n' '/* b */\n\nf(1); // c\n'
check "code-changed: a call: yes" cc 'f(1);\n' 'f(2);\n'
check "code-changed: // inside a string, the code after it changed: yes" cc 'g("http://a"); f(1);\n' 'g("http://a"); f(2);\n'
check "code-changed: // inside a regex: yes" cc 'const r = /[//]/; f(1);\n' 'const r = /[//]/; f(2);\n'
check "code-changed: /* inside a regex, */ in a later comment: yes" cc 'const r = /[/*]+/g;\nf(1);\n// */\n' 'const r = /[/*]+/g;\nf(2);\n// */\n'
check "code-changed: /* inside a template literal: yes" cc 'const t = `/* ${f(1)} */`;\n' 'const t = `/* ${f(2)} */`;\n'
check "code-changed: // in a template's text: yes" cc 'const t = `a // b`;\n' 'const t = `a // c`;\n'
check "code-changed: a template's nested braces, then a comment: no" \
  not cc 'const t = `${ {a: `${x}`}.a }`; // a\n' 'const t = `${ {a: `${x}`}.a }`; // b\n'
check "code-changed: a blank line inside a template literal: yes" cc 'const t = `a\nb`;\n' 'const t = `a\n\nb`;\n'
check "code-changed: a division, then a comment: no" not cc 'const a = b / c / d; // x / y\n' 'const a = b / c / d; // z\n'
check "code-changed: a regex after return: yes" cc 'function f() { return /a\\/\\/b/; } g(1);\n' 'function f() { return /a\\/\\/b/; } g(2);\n'
check "code-changed: an unterminated comment counts as changed" cc 'f(1);\n' 'f(1); /* open\n'
check "burn-in --plan: no spec in the tree: exit 3" bash -c 'printf "%s\n" "$1/gone.spec.ts" >"$2/files"; bash scripts/burn-in.sh --plan --files "$2/files" >/dev/null 2>&1; [ $? = 3 ]' _ "$FS" "$BF"
check "burn-in: a spec not in the tree is refused" bash -c 'bash scripts/burn-in.sh specs/gone.spec.ts 2>/dev/null; [ $? = 2 ]'
check "burn-in: a path outside the specs is refused" bash -c 'bash scripts/burn-in.sh ../../../etc/passwd 2>/dev/null; [ $? = 2 ]'
check "burn-in: an unknown engine is refused" bash -c 'bash scripts/burn-in.sh --project edge specs/small.spec.ts 2>/dev/null; [ $? = 2 ]'
check "burn-in: no spec named is refused" bash -c 'bash scripts/burn-in.sh 2>/dev/null; [ $? = 2 ]'

# scripts/gate.sh: the burn-in in its plan, with the specs.
printf '%s\n' "$FS/small.spec.ts" >"$BF/gate-files"
check "gate --dry-run: a changed spec: the burn-in, named" \
  bash -c 'o="$(bash scripts/gate.sh --dry-run --files "$1")" && grep -q "^==> gate (fast tier): .*burn_in" <<<"$o" && grep -qx "==> burn-in: specs/small.spec.ts, each test x10 on chromium, webkit and firefox, no retry" <<<"$o"' _ "$BF/gate-files"
printf 'docs/x.md\n' >"$BF/gate-docs"
check "gate --dry-run: no spec changed: no burn-in" bash -c '! bash scripts/gate.sh --dry-run --files "$1" | grep -q burn' _ "$BF/gate-docs"

# A job the verdict does not name could fail and leave the gate green; one
# missing from its needs would not even be waited for.
verdict_whole() { # gate.yml
  local y="$1" jobs needs loop outs j k
  jobs="$(sed -n '/^jobs:$/,$p' "$y" | sed -nE 's/^  ([a-z0-9-]+):$/\1/p' | grep -vxE 'plan|gate|license-headers' | sort)"
  needs="$(sed -n '/^  gate:$/,$p' "$y" | sed -nE 's/^    needs: \[(.*)\]$/\1/p' | tr -d ' ' | tr ',' '\n' | grep -vxE 'plan|license-headers' | sort)"
  loop="$(sed -n '/^  gate:$/,$p' "$y" | sed -n '/for p in/,/; do$/p' | tr -d ';' | tr -s ' \\\n' '\n' | grep ':' | sort)"
  outs="$(sed -n '/^  plan:$/,/^    steps:$/p' "$y" | sed -nE 's/^      ([a-z0-9_]+): .*/\1/p')"
  [ -n "$jobs" ] && [ "$jobs" = "$needs" ] || { echo "gate.yml: jobs and the verdict's needs differ" >&2; return 1; }
  [ "$jobs" = "$(cut -d: -f1 <<<"$loop" | sort)" ] || { echo "gate.yml: jobs and the verdict's loop differ" >&2; return 1; }
  while IFS=: read -r j k; do
    grep -qx "$k" <<<"$outs" || { echo "gate.yml: the plan has no output $k" >&2; return 1; }
    sed -n "/^  $j:\$/,/^  [a-z]/p" "$y" | grep -xF "    if: needs.plan.outputs.$k == 'true'" >/dev/null || { echo "gate.yml: $j does not run on $k" >&2; return 1; }
  done <<<"$loop"
}
check "gate.yml: every job is in the verdict's needs and loop, on its own plan key" verdict_whole .github/workflows/gate.yml
GV=/tmp/gv
mkdir -p "$GV"
vplant() { sed "$2" .github/workflows/gate.yml >"$GV/$1.yml"; cmp -s .github/workflows/gate.yml "$GV/$1.yml" && return 1; ! verdict_whole "$GV/$1.yml" 2>/dev/null; }
check "gate.yml guard: burn-in out of the verdict's loop fails" vplant loop 's/ burn-in:burn_in; do$/; do/'
check "gate.yml guard: burn-in out of the verdict's needs fails" vplant needs 's/, burn-in\]$/]/'
check "gate.yml guard: burn-in on another key fails" vplant key "s/^    if: needs.plan.outputs.burn_in == 'true'/    if: needs.plan.outputs.runtime == 'true'/"
check "gate.yml guard: the plan's burn_in output dropped fails" vplant out '/^      burn_in: /d'

FW=.github/workflows/flake-watch.yml BW=.github/workflows/burn-in.yml
pinned() { ! grep -E '^\s*(- )?uses: ' "$1" | grep -vE 'uses: (\./\.github/workflows/[a-z-]+\.yml|[a-z-]+/[a-z-]+@[0-9a-f]{40} # v[0-9.]+)$' | grep . >/dev/null; }
for f in "$FW" "$BW"; do
  check "$f: every action pinned by its full sha" pinned "$f"
  check "$f: contents: read, and no other permission" \
    bash -c '[ "$(sed -n "/^permissions:\$/,/^[a-z]/p" "$1" | grep -c "^  ")" = 1 ] && grep -qx "  contents: read" "$1" && ! grep -qE "^ +(issues|pull-requests|actions|checks|statuses|id-token): write|write-all" "$1"' _ "$f"
  check "$f: no continue-on-error" not grep -q continue-on-error "$f"
done
check "flake-watch.yml: the schedule and a manual run, nothing else" \
  bash -c '[ "$(sed -n "/^on:\$/,/^[a-z]/p" "$1" | grep -E "^  [a-z_]+:" | tr -d " " | paste -sd" ")" = "schedule: workflow_dispatch:" ]' _ "$FW"
fw_counts() { # workflow file
  local job engines rounds shards split of want
  job="$(sed -n '/^  run:$/,/^  go:$/p' "$1")"
  fw_n() { sed -n "s/^        $1: \[\(.*\)\]\$/\1/p" <<<"$job" | tr , '\n' | wc -l; }
  engines="$(fw_n engine)" rounds="$(fw_n round)" shards="$(fw_n shard)"
  split="$(sed -n 's/^ *RT_SPLIT: "\([0-9]*\)"$/\1/p' <<<"$job")"
  of="$(sed -n 's#.*matrix\.shard }}/\([0-9]*\).*#\1#p' <<<"$job" | sort -u)"
  want="$(sed -n 's/^ *want=\([0-9]*\)$/\1/p' "$1")"
  [ "$of" = "$shards" ] && [ "$want" = "$((engines * rounds * shards * split))" ]
}
check "flake-watch.yml: each run takes its shard of all of them, and the report waits for a report from every runner" fw_counts "$FW"
sed 's/shard: \[1, 2, 3\]/shard: [1, 2]/' "$FW" >/work/fw-shards.yml
check "flake-watch.yml guard: a shard in no run is caught" not fw_counts /work/fw-shards.yml
sed 's/want=90/want=60/' "$FW" >/work/fw-want.yml
check "flake-watch.yml guard: a count of reports that is not the matrix's is caught" not fw_counts /work/fw-want.yml
check "burn-in.yml: called by the gate, nothing else" \
  bash -c '[ "$(sed -n "/^on:\$/,/^[a-z]/p" "$1" | grep -E "^  [a-z_]+:" | tr -d " ")" = "workflow_call:" ]' _ "$BW"
check "burn-in.yml: the matrix is the plan's, and nothing to repeat runs no job" \
  bash -c 'b="$(sed -n "/^  burn-in:\$/,\$p" "$1")" && grep -qxF "      matrix: \${{ fromJSON(needs.plan.outputs.matrix) }}" <<<"$b" && grep -qxF "    if: needs.plan.outputs.specs != '"''"'" <<<"$b"' _ "$BW"
check "flake-watch.yml: in no full-green or deploy table, and gate.yml calls it nowhere" \
  bash -c '! grep -q flake-watch scripts/ci-full-green.sh deploy/bin/lem-green .github/workflows/gate.yml .github/workflows/release-check.yml'

# Two runs of one spec on WebKit and one on Chromium, with a describe: a
# flake, a steady failure, a skipped test, a clean one.
fr_run() { # engine, then the statuses of tests a, b, c, d
  cat <<EOF
{"suites":[{"title":"x.spec.ts","specs":[
  {"title":"a","tests":[{"projectName":"$1","status":"$2"}]},
  {"title":"b","tests":[{"projectName":"$1","status":"$3"}]}],
  "suites":[{"title":"group","specs":[
    {"title":"c","tests":[{"projectName":"$1","status":"$4"}]},
    {"title":"d | e","tests":[{"projectName":"$1","status":"$5"}]}]}]}]}
EOF
}
fr_run webkit flaky expected skipped unexpected >"$BF/r1.json"
fr_run webkit expected expected skipped unexpected >"$BF/r2.json"
fr_run chromium expected expected expected expected >"$BF/r3.json"
bash scripts/flake-report.sh --title T --json "$BF/rows.json" "$BF/r1.json" "$BF/r2.json" "$BF/r3.json" >"$BF/md"
check "flake-report: a flake or a failure exits 1" test "$?" = 1
check "flake-report: the rows, by failures: the steady failure, then the flake" \
  test "$(jq -c '.' "$BF/rows.json")" = '[{"test":"x.spec.ts › group › d | e","engine":"webkit","runs":2,"passed_on_retry":0,"failed":2,"failures":2},{"test":"x.spec.ts › a","engine":"webkit","runs":2,"passed_on_retry":1,"failed":0,"failures":1}]'
check "flake-report: the table names each, failures out of runs" \
  bash -c 'grep -qxF "| x.spec.ts › a | webkit | 1 / 2 | 1 | 0 |" "$1" && grep -qxF "| x.spec.ts › group › d \\| e | webkit | 2 / 2 | 0 | 2 |" "$1"' _ "$BF/md"
check "flake-report: the runs counted, skips left out" grep -q '^8 tests and engines, 10 runs in 3 report(s)\.$' "$BF/md"
check "flake-report: clean runs exit 0" bash scripts/flake-report.sh "$BF/r3.json"
check "flake-report: no report named exits 2" bash -c 'bash scripts/flake-report.sh 2>/dev/null; [ $? = 2 ]'
echo '{"not":"a report"}' >"$BF/bad.json"
check "flake-report: a file that is not a report exits 2, not a clean list" bash -c 'bash scripts/flake-report.sh "$1" "$2" >/dev/null 2>&1; [ $? = 2 ]' _ "$BF/r3.json" "$BF/bad.json"
rm -rf web/tests-runtime
