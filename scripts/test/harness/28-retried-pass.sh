#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The reporter's own behaviour under the switch is tested where Playwright
# is (web/tests-runtime/tests/meta/run.sh); here: who may turn the switch on.
declare -F not >/dev/null || not() { ! "$@"; }

# scripts/retried-pass.sh, for every event: `report` only in the queue (as
# the gate says), on a push to main and on main's schedule.
rp() { # script, EVENT, REF, then GIVEN if given: the value it prints
  if [ "$#" -gt 3 ]; then
    EVENT="$2" REF="$3" GIVEN="$4" bash "$1" 2>/dev/null
  else
    env -u GIVEN EVENT="$2" REF="$3" bash "$1" 2>/dev/null
  fi
}
rule_ok() { # script
  local s="$1" e r g want got
  while IFS='|' read -r e r g want; do
    if [ "$g" = '-' ]; then got="$(rp "$s" "$e" "$r")"; else got="$(rp "$s" "$e" "$r" "$g")"; fi
    [ "$got" = "retried_pass=$want" ] || { echo "retried-pass.sh: $e $r ${g/#-/(no GIVEN)}: '$got', not $want" >&2; return 1; }
  done <<'EOF'
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc|-|report
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc|report|report
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc|strict|strict
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc||strict
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc|Report|strict
push|refs/heads/main|-|report
push|refs/heads/main||report
push|refs/heads/main|strict|report
pull_request|refs/pull/1/merge|-|strict
pull_request|refs/pull/1/merge|report|strict
pull_request|refs/heads/main|report|strict
pull_request_target|refs/heads/main|-|strict
schedule|refs/heads/main|-|report
schedule|refs/heads/main||report
schedule|refs/heads/main|strict|report
schedule|refs/heads/feature|-|strict
schedule|refs/heads/main-x|-|strict
schedule|refs/tags/main|-|strict
schedule||-|strict
workflow_dispatch|refs/heads/main|-|strict
workflow_dispatch|refs/heads/main|report|strict
workflow_dispatch|refs/heads/feature|-|strict
workflow_call|refs/heads/main|report|strict
push|refs/heads/feature|-|strict
push|refs/heads/main-x|-|strict
push|refs/heads/release/main|-|strict
push|refs/tags/main|-|strict
push|refs/tags/v1.2.3|-|strict
push||-|strict
|refs/heads/main|-|strict
||-|strict
EOF
}
check "retried-pass.sh: report only in the queue, on a push to main and on main's schedule, strict for every other event" rule_ok scripts/retried-pass.sh
RQ=/tmp/rq
mkdir -p "$RQ"
rplant() { sed "$2" scripts/retried-pass.sh >"$RQ/$1.sh"; cmp -s scripts/retried-pass.sh "$RQ/$1.sh" && return 1; ! rule_ok "$RQ/$1.sh" 2>/dev/null; }
check "retried-pass.sh guard: on for pull_request fails" rplant pr 's/^  push:refs\/heads\/main) v=report ;;$/&\n  pull_request:*) v=report ;;/'
check "retried-pass.sh guard: off for main's schedule fails" rplant schedule_off '/^  schedule:refs\/heads\/main) v=report ;;$/d'
check "retried-pass.sh guard: on for a schedule on any ref fails" rplant schedule_ref 's/^  schedule:refs\/heads\/main) /  schedule:*) /'
check "retried-pass.sh guard: on for workflow_dispatch fails" rplant dispatch 's/^  push:refs\/heads\/main) v=report ;;$/&\n  workflow_dispatch:*) v=report ;;/'
check "retried-pass.sh guard: on for a push to any branch fails" rplant branch 's/^  push:refs\/heads\/main) /  push:refs\/heads\/*) /'
check "retried-pass.sh guard: on for a push of a tag fails" rplant tag 's/^  push:refs\/heads\/main) /  push:refs\/heads\/main | push:refs\/tags\/*) /'
check "retried-pass.sh guard: on for every push fails" rplant push 's/^  push:refs\/heads\/main) /  push:*) /'
check "retried-pass.sh guard: on unconditionally fails" rplant always 's/^v=strict$/v=report/'
check "retried-pass.sh guard: the gate's word ignored in the queue fails" rplant given 's/if \[ -z "${GIVEN+set}" \] || \[ "$GIVEN" = report \]; then v=report; fi/v=report/'
check "retried-pass.sh guard: an empty word from the gate read as a yes fails" rplant empty 's/\[ -z "${GIVEN+set}" \]/[ -z "${GIVEN:-}" ]/'

# The workflows: the switch is the step's word, from the script, in the gate
# and the suites it calls that retry; nothing else sets it, nor the inputs that
# carry it.
RP_SUITES="e2e runtime-e2e go bundle installer"
wiring_ok() { # the workflows directory
  local d="$1" f n k
  for f in "$d"/*.yml; do
    case "$(basename "$f")" in gate.yml | e2e.yml | runtime-e2e.yml | go.yml | bundle.yml | installer.yml) ;;
      # The nightly watch lists a pass on retry in its report job, red on any.
      flake-watch.yml)
        [ "$(grep -E 'LEM_RETRIED_PASS|retried_pass|scripts/retried-pass\.sh' "$f" | grep -v '^ *#')" = '          LEM_RETRIED_PASS: report' ] &&
          [ "$(sed -n '/^  run:$/,/^  [a-z]/p' "$f" | grep -cxF '          LEM_RETRIED_PASS: report')" = 1 ] || { echo "$f: the switch other than report in its run job" >&2; return 1; } ;;
      *) ! grep -qE 'LEM_RETRIED_PASS|retried_pass|run: (\./)?scripts/retried-pass\.sh' "$f" || { echo "$f: names the switch" >&2; return 1; } ;;
    esac
  done
  for f in gate $RP_SUITES; do
    f="$d/$f.yml"
    # One step a job that runs a suite decides, from the event and the ref,
    # with the script.
    case "${f##*/}" in installer.yml) k=2 ;; go.yml) k=5 ;; *) k=1 ;; esac
    [ "$(grep -c 'run: scripts/retried-pass\.sh' "$f")" = "$k" ] && [ "$(grep -cx '        id: retried' "$f")" = "$k" ] || { echo "$f: not $k steps running retried-pass.sh" >&2; return 1; }
    for ((n = 1; n <= k; n++)); do
      awk -v k="$n" '/^        id: retried$/ {i++; p = (i == k)} p {print} p && /^        run: / {exit}' "$f" >"$RQ/step"
      grep -qxF '          EVENT: ${{ github.event_name }}' "$RQ/step" && grep -qxF '          REF: ${{ github.ref }}' "$RQ/step" &&
        grep -qxF '        run: scripts/retried-pass.sh | tee -a "$GITHUB_OUTPUT"' "$RQ/step" || { echo "$f: the step does not run the script on the event and ref" >&2; return 1; }
      [ "$(grep -cE '^          [A-Z_]+: ' "$RQ/step")" = "$([ "${f##*/}" = gate.yml ] && echo 2 || echo 3)" ] || { echo "$f: the step has other variables" >&2; return 1; }
    done
    # Every value of the switch is the step's output.
    if [ "${f##*/}" = gate.yml ]; then
      # Its one job that tests anything decides for itself.
      [ "$(grep 'LEM_RETRIED_PASS: ' "$f")" = '          LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}' ] || { echo "$f: the switch set other than once, from its step" >&2; return 1; }
      [ "$(grep -cE '^ +retried_pass: ' "$f")" = 6 ] &&
        grep -qxF '      retried_pass: ${{ steps.retried.outputs.retried_pass }}' "$f" &&
        [ "$(grep -cxF '      retried_pass: ${{ needs.static.outputs.retried_pass }}' "$f")" = 5 ] || { echo "$f: retried_pass not the plan's, or not passed to each suite that retries" >&2; return 1; }
      ! grep -q '^          GIVEN:' "$RQ/step" || { echo "$f: the plan takes a word from elsewhere" >&2; return 1; }
    else
      n="$(grep -c 'LEM_RETRIED_PASS: ' "$f")"
      [ "$n" -gt 0 ] || { echo "$f: the switch never reaches a suite" >&2; return 1; }
      [ "$(grep -cxF '          LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}' "$f")" = "$n" ] || { echo "$f: the switch set from elsewhere than its step" >&2; return 1; }
      grep -qxF '          GIVEN: ${{ inputs.retried_pass }}' "$RQ/step" || { echo "$f: the step does not take the gate's word" >&2; return 1; }
      # The input: under workflow_call alone, strict unless given.
      [ "$(grep -cE '^ +retried_pass:' "$f")" = 1 ] &&
        sed -n '/^  workflow_call:$/,/^[a-z]/p' "$f" | grep -A3 -E '^      retried_pass:$' | grep -xF '        default: strict' >/dev/null || { echo "$f: the input is not workflow_call's with default strict" >&2; return 1; }
    fi
    # Only the decided value counts as on: the steps' tests are exact.
    ! grep -E "retried_pass (==|!=) " "$f" | grep -vE "retried_pass == 'report'" >/dev/null || { echo "$f: a test of the switch other than == 'report'" >&2; return 1; }
  done
}
check "workflows: the switch decided by retried-pass.sh alone, in gate.yml and the suites that retry, passed down with a strict default" wiring_ok .github/workflows
WQ=/tmp/wq
wplant() { # name, file, sed
  rm -rf "$WQ" && cp -r .github/workflows "$WQ"
  sed "$3" ".github/workflows/$2" >"$WQ/$2"
  cmp -s ".github/workflows/$2" "$WQ/$2" && return 1
  ! wiring_ok "$WQ" 2>/dev/null
}
check "wiring guard: the gate's plan on for every event fails" wplant gate_always gate.yml "s/^          EVENT: \${{ github.event_name }}\$/          EVENT: merge_group/"
check "wiring guard: the gate's plan on for pull_request fails" wplant gate_pr gate.yml "s/^          EVENT: \${{ github.event_name }}\$/          EVENT: \${{ github.event_name == 'pull_request' \&\& 'merge_group' || github.event_name }}/"
check "wiring guard: the gate's plan on for a push fails" wplant gate_push gate.yml "s/^          REF: \${{ github.ref }}\$/          REF: refs\/heads\/main/"
check "wiring guard: a gate job's switch set to report fails" wplant gate_job gate.yml "s/^          NEEDS: .*/&\n          LEM_RETRIED_PASS: report/"
check "wiring guard: report passed to a suite by the gate fails" wplant gate_with gate.yml "0,/^      retried_pass: \${{ needs.static.outputs.retried_pass }}\$/s//      retried_pass: report/"
check "wiring guard: the plan's output not the step's fails" wplant gate_out gate.yml "s/^      retried_pass: \${{ steps.retried.outputs.retried_pass }}\$/      retried_pass: report/"
check "wiring guard: a suite's input defaulting to report fails" wplant default e2e.yml '/^      retried_pass:$/,/default:/s/default: strict/default: report/'
check "wiring guard: a suite's step ignoring the gate's word fails" wplant given runtime-e2e.yml '/^          GIVEN: /d'
check "wiring guard: a suite's switch set unconditionally fails" wplant suite_job runtime-e2e.yml "0,/^          LEM_RETRIED_PASS: .*/s//          LEM_RETRIED_PASS: report/"
check "wiring guard: a suite's step on for a push to any branch fails" wplant suite_ref e2e.yml "s/^          REF: \${{ github.ref }}\$/          REF: refs\/heads\/main/"
check "wiring guard: a second step running retried-pass.sh in e2e.yml fails" wplant second e2e.yml "/^  verdict:\$/,/^    steps:\$/s/^    steps:\$/&\n      - id: retried\n        run: scripts\/retried-pass.sh | tee -a \"\$GITHUB_OUTPUT\"/"
check "wiring guard: the switch on in the burn-in fails" wplant burn burn-in.yml 's/^          ENGINE: \(.*\)$/          ENGINE: \1\n          LEM_RETRIED_PASS: report/'
check "wiring guard: flake-watch's runs strict again (a retried pass a red run, not a listed one) fails" wplant watch flake-watch.yml '/^          LEM_RETRIED_PASS: report$/d'
check "wiring guard: flake-watch's switch set twice fails" wplant watch2 flake-watch.yml 's/^          RT_ALL_ENGINES: "1"$/&\n          LEM_RETRIED_PASS: report/'
check "wiring guard: a Go job's switch set to report fails" wplant go_job go.yml "0,/^          LEM_RETRIED_PASS: .*/s//          LEM_RETRIED_PASS: report/"
check "wiring guard: a Go job that ignores the event fails" wplant go_event go.yml "0,/^          EVENT: .*/s//          EVENT: merge_group/"
check "wiring guard: the installer not told by the gate fails" wplant installer_with gate.yml '/^    uses: .*installer.yml$/{n;N;d}'
check "wiring guard: a dispatch input that carries the word fails" wplant dispatch runtime-e2e.yml 's/^  workflow_dispatch:$/&\n    inputs:\n      retried_pass:\n        type: string/'
check "wiring guard: a job reporting on a word other than exactly report fails" wplant ne e2e.yml "s/always() \&\& steps.retried.outputs.retried_pass == 'report'/always() \&\& steps.retried.outputs.retried_pass != 'strict'/"

# The reporter: both copies the same file, reading the switch exactly.
CA=/work/carriers
RR="$CA/web/tests-runtime/tests/lib/retry-reporter.ts" RE="$CA/e2e/tests/lib/retry-reporter.ts"
check "retry-reporter.ts: the two copies are identical" cmp -s "$RR" "$RE"
printf '// a drift\n' | cat "$RE" - >"$RQ/e2e-drift.ts"
check "retry-reporter.ts guard: a drifted copy fails the comparison" not cmp -s "$RR" "$RQ/e2e-drift.ts"
reporter_switch() { # the reporter
  [ "$(grep -c 'LEM_RETRIED_PASS' "$1")" -ge 1 ] &&
    [ "$(grep -c 'process\.env\.LEM_RETRIED_PASS' "$1")" = 1 ] &&
    grep -qxF "const REPORT_ONLY = process.env.LEM_RETRIED_PASS === 'report';" "$1" &&
    grep -qxF "    return REPORT_ONLY ? undefined : { status: 'failed' };" "$1"
}
check "retry-reporter.ts: on only for exactly report, read in one place" reporter_switch "$RR"
sed "s/process.env.LEM_RETRIED_PASS === 'report'/!!process.env.LEM_RETRIED_PASS/" "$RR" >"$RQ/loose.ts"
check "retry-reporter.ts guard: any non-empty value read as on fails" not reporter_switch "$RQ/loose.ts"

# scripts/check-retried-pass.sh: between the step that decides and the
# reporter, everything only passes the switch through. The real carriers
# (compose files, Playwright configs, reporters), workflows and scripts.
CT=/tmp/ct
carrier_tree() {
  rm -rf "$CT" && mkdir -p "$CT/.github" && cp -r "$CA/." "$CT/" && cp -r .github/workflows "$CT/.github/" && cp -r scripts "$CT/"
}
carrier_tree
check "check-retried-pass: the compose files, Playwright configs, reporters, workflows and scripts as they are pass" bash scripts/check-retried-pass.sh "$CT"
check "check-retried-pass: both compose files pass it through, nothing else" \
  bash -c '[ "$(grep -h LEM_RETRIED_PASS "$1/web/tests-runtime/compose.yaml" "$1/e2e/compose.yaml" | grep -v "^ *#" | sort -u)" = "      LEM_RETRIED_PASS: \${LEM_RETRIED_PASS:-}" ]' _ "$CA"
check "check-retried-pass: no Playwright config names it" bash -c '! grep -q LEM_RETRIED_PASS "$1/web/tests-runtime/tests/playwright.config.ts" "$1/e2e/tests/playwright.config.ts"' _ "$CA"
crp_plant() { # file in the tree, sed (or, with a third argument, a line appended)
  carrier_tree
  if [ "$#" -gt 2 ]; then mkdir -p "$(dirname "$CT/$1")" && printf '%s\n' "$3" >>"$CT/$1"; else sed -i "$2" "$CT/$1"; fi
  ! bash scripts/check-retried-pass.sh "$CT" >/dev/null 2>&1
}
check "check-retried-pass guard: a literal report in the runtime compose file fails" crp_plant web/tests-runtime/compose.yaml 's/LEM_RETRIED_PASS: ${LEM_RETRIED_PASS:-}/LEM_RETRIED_PASS: report/'
check "check-retried-pass guard: a literal report in the e2e compose file fails" crp_plant e2e/compose.yaml 's/LEM_RETRIED_PASS: ${LEM_RETRIED_PASS:-}/LEM_RETRIED_PASS: report/'
check "check-retried-pass guard: a default of report in a compose file fails" crp_plant e2e/compose.yaml 's/LEM_RETRIED_PASS: ${LEM_RETRIED_PASS:-}/LEM_RETRIED_PASS: ${LEM_RETRIED_PASS:-report}/'
check "check-retried-pass guard: the list form in a compose file fails" crp_plant web/tests-runtime/compose.yaml 's/^      LEM_RETRIED_PASS: .*/      - LEM_RETRIED_PASS=report/'
check "check-retried-pass guard: a Playwright config setting it fails" crp_plant web/tests-runtime/tests/playwright.config.ts x "process.env.LEM_RETRIED_PASS = 'report';"
check "check-retried-pass guard: a Playwright config reading it fails" crp_plant e2e/tests/playwright.config.ts x "const r = process.env.LEM_RETRIED_PASS;"
check "check-retried-pass guard: a Dockerfile setting it fails" crp_plant web/tests-runtime/images/Dockerfile x "ENV LEM_RETRIED_PASS=report"
check "check-retried-pass guard: a lane script setting it fails" crp_plant scripts/e2e.sh x "export LEM_RETRIED_PASS=report"
check "check-retried-pass guard: a lane script reading it with a default of report fails" crp_plant scripts/runtime-e2e.sh x '[ "${LEM_RETRIED_PASS:-report}" = report ]'
check "check-retried-pass guard: a workflow setting report fails" crp_plant .github/workflows/runtime-e2e.yml 's/LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}/LEM_RETRIED_PASS: report/'
check "check-retried-pass guard: a workflow that names no step of its own fails" crp_plant .github/workflows/burn-in.yml x "          LEM_RETRIED_PASS: \${{ steps.retried.outputs.retried_pass }}"
PWC=e2e/tests/playwright.config.ts
check "check-retried-pass guard: two retries in a Playwright config fail" crp_plant "$PWC" 's/CI ? 1 : 0/CI ? 2 : 0/'
check "check-retried-pass guard: a spec with retries of its own fails" crp_plant e2e/tests/specs/x.spec.ts x "test.describe.configure({ retries: 2 });"
check "check-retried-pass guard: ... with no space either" crp_plant e2e/tests/specs/x.spec.ts x "test.describe.configure({ retries:2 });"
check "check-retried-pass guard: ... nor quoted" crp_plant e2e/tests/specs/x.spec.ts x "test.describe.configure({ 'retries': 2 });"
check "check-retried-pass guard: ... nor in a helper" crp_plant e2e/tests/lib/x.ts x "test.describe.configure({ retries: 2 });"
check "check-retried-pass guard: a suite started again when it fails is refused" crp_plant .github/workflows/go.yml 's#^        run: LEM_GO_TEST_RACE=0 ./scripts/go-test.sh$#& || ./scripts/go-test.sh#'
check "check-retried-pass guard: ... in a loop" crp_plant .github/workflows/go.yml 's#^        run: LEM_GO_TEST_RACE=0 ./scripts/go-test.sh$#        run: until ./scripts/go-test.sh; do sleep 1; done#'
check "check-retried-pass guard: ... in a script" crp_plant scripts/gate.sh x 'scripts/go-test.sh || scripts/go-test.sh'
check "check-retried-pass guard: ... by a second step of its job" crp_plant .github/workflows/go.yml '0,/^        run: LEM_GO_TEST_RACE=0 .*/s//&\n      - if: failure()\n        run: .\/scripts\/go-test.sh/'
check "check-retried-pass guard: ... by an action" crp_plant .github/workflows/go.yml 's#uses: actions/checkout@.*#uses: someone/retry@v3#'
check "check-retried-pass guard: a suite in a run: block is refused" crp_plant .github/workflows/go.yml 's#^        run: LEM_GO_TEST_RACE=0 ./scripts/go-test.sh$#        run: |\n          ./scripts/go-test.sh#'
check "check-retried-pass guard: a job that goes on after a failure is refused" crp_plant .github/workflows/go.yml '0,/^    timeout-minutes: .*/s//&\n    continue-on-error: true/'
rp_job() { # a job's one step, given the switch and no upload: its run
  rm -rf "$CT" && mkdir -p "$CT/.github/workflows"
  printf '%b\n' "jobs:\n  go:\n    steps:\n      - name: x\n        env:\n          LEM_RETRIED_PASS: \${{ steps.retried.outputs.retried_pass }}\n          LEM_RETRIED_OUT: \${{ runner.temp }}/retried\n        run: $1" >"$CT/.github/workflows/go.yml"
  ! bash scripts/check-retried-pass.sh "$CT" >/tmp/rp-job 2>&1 && grep "uploads no record of it" /tmp/rp-job >/dev/null
}
check "check-retried-pass guard: a step with the switch and no upload is refused" rp_job ./scripts/go-test.sh
check "check-retried-pass guard: ... in a run: block too" rp_job '|\n          ./scripts/go-test.sh'
check "check-retried-pass guard: ... round another script too" rp_job '|\n          ./scripts/of-ours.sh'
check "check-retried-pass guard: --retries in a script fails" crp_plant scripts/e2e.sh x 'pnpm exec playwright test --retries=3'
crp_script() { # what it is, the file, its text: a tree of that one file is refused
  rm -rf "$CT" && mkdir -p "$CT/$(dirname "$2")" && printf '%b\n' "$3" >"$CT/$2"
  ! bash scripts/check-retried-pass.sh "$CT" >/dev/null 2>/tmp/crp && grep -qF "scripts/check-retried-pass.sh" /tmp/crp
}
while IFS='|' read -r what file text; do
  check "check-retried-pass guard: $what fails" crp_script "$what" "$file" "$(sed 's/ OR / || /g' <<<"$text")"
done <<'EOF'
until|scripts/x.sh|until ./scripts/go-test.sh; do sleep 5; done
while, its body on lines of its own|scripts/x.sh|while :; do\n  if ./scripts/go-test.sh; then break; fi\ndone
for|scripts/x.sh|for i in 1 2 3; do ./scripts/go-test.sh && break; done
a loop inside a list|scripts/x.sh|true && for i in 1 2; do\n  scripts/e2e.sh\ndone
a loop after another|scripts/x.sh|for i in 1; do :; done; for i in 1 2; do\n  scripts/e2e.sh\ndone
twice on one line|scripts/x.sh|./scripts/go-test.sh OR ./scripts/go-test.sh
twice on two lines|scripts/x.sh|if ! ./scripts/go-test.sh; then\n  ./scripts/go-test.sh\nfi
twice in a library|scripts/lib/x.sh|scripts/bundle-test.sh\nbash scripts/bundle-test.sh
a Makefile|Makefile|e2e:\n\t./scripts/e2e.sh OR ./scripts/e2e.sh
package.json|package.json|{"scripts": {"t": "scripts/e2e.sh OR scripts/e2e.sh"}}
an action.yaml of ours|.github/actions/a/action.yaml|runs:\n  using: composite\n  steps:\n    - run: ./scripts/go-test.sh OR ./scripts/go-test.sh
a workflow named .yaml|.github/workflows/go.yaml|jobs:\n  go:\n    steps:\n      - run: ./scripts/go-test.sh OR ./scripts/go-test.sh
an action not named, by its name|.github/workflows/go.yml|jobs:\n  go:\n    steps:\n      - uses: some/again@3d3c42e5aac5ba805825da76410c181273ba90b1
... in a workflow named .yaml|.github/workflows/go.yaml|jobs:\n  go:\n    steps:\n      - { uses: some/again@3d3c42e5aac5ba805825da76410c181273ba90b1 }
a config in .mjs|e2e/tests/playwright.config.mjs|export default { retries: 3 }
a retry of the quarantined tests' run|web/tests-runtime/tests/lib/deal.mjs|  playwright(['--test-list', file, '--retries=1']);
one more beside its none|web/tests-runtime/tests/lib/deal.mjs|  playwright(['--test-list', file, '--retries=0', '--retries=1']);
a config in .js|web/tests-runtime/tests/playwright.config.js|module.exports = { retries: 1 }
EOF
for w in go bundle installer gate e2e runtime-e2e flake-watch; do
  check "check-retried-pass guard: $w.yml: a record with nowhere to go fails" crp_plant ".github/workflows/$w.yml" '0,/^          LEM_RETRIED_OUT: /{/^          LEM_RETRIED_OUT: /d}'
  check "check-retried-pass guard: $w.yml: a record not uploaded fails" crp_plant ".github/workflows/$w.yml" '0,/^ .*runner.temp }}\/retried$/!{0,/^ .*runner.temp }}\/retried$/{/^ .*runner.temp }}\/retried$/d}}'
done
carrier_tree
printf '%s\n' "Set LEM_RETRIED_PASS=report in the queue." >"$CT/docs.md"
printf '%s\n' '# LEM_RETRIED_PASS=report: a comment' 'echo "$LEM_RETRIED_PASS ${LEM_RETRIED_PASS:-}"' >"$CT/scripts/reads.sh"
check "check-retried-pass: prose, comments and a shell's plain reads pass" bash scripts/check-retried-pass.sh "$CT"
rm -rf "$CT"

# scripts/ci-table.txt: a change to what carries the switch runs the browser
# suite it carries it to, and the harness tests.
sw_runs() { # suite, path
  local p
  echo "$2" >"$RQ/files"
  p=" $(bash scripts/ci-paths.sh --files "$RQ/files" | sed -n 's/^suites=//p') "
  [[ "$p" == *" $1 "* && "$p" == *" harness "* ]]
}
for f in compose.yaml tests/lib/retry-reporter.ts tests/playwright.config.ts; do
  check "ci-table: web/tests-runtime/$f runs its browser suite and the harness tests" sw_runs page "web/tests-runtime/$f"
  check "ci-table: e2e/$f runs its browser suite and the harness tests" sw_runs e2e "e2e/$f"
done

# lem_retried_record_ok (scripts/lib/build.sh): with the switch on, a lane
# whose record is lost fails; strict, nothing changes.
RL=/tmp/rl
rm -rf "$RL" && mkdir -p "$RL/ok" "$RL/none" "$RL/cut" "$RL/short"
printf '%s\n' 'Running 3 tests' 'PASSED ONLY ON RETRY: [webkit] › a.spec.ts › a (attempt 1: x)' 'PASSED ONLY ON RETRY: [webkit] › b.spec.ts › b (attempt 1: y)' >"$RL/flaky.log"
printf '%s\n' 'Running 3 tests' '  3 passed' >"$RL/clean.log"
printf '[\n {"test":"a.spec.ts › a","engine":"webkit","runs":1,"passed_on_retry":1,"failed":0,"failures":1},\n {"test":"b.spec.ts › b","engine":"webkit","runs":1,"passed_on_retry":1,"failed":0,"failures":1}\n]\n' >"$RL/ok/retried.json"
head -c 60 "$RL/ok/retried.json" >"$RL/cut/retried.json"
printf '[{"test":"a.spec.ts › a","engine":"webkit","runs":1,"passed_on_retry":1,"failed":0,"failures":1}]\n' >"$RL/short/retried.json"
rec() { # switch, copied, dir, log
  LEM_RETRIED_PASS="$1" bash -c '. scripts/lib/build.sh; lem_retried_record_ok "$@" 2>/dev/null' _ "$2" "$RL/$3" "$RL/$4"
}
check "record: on, copied, every retried test recorded: ok" rec report 0 ok flaky.log
check "record: on, no retry and no record: ok" rec report 0 none clean.log
check "record: on, the results not copied out: fails" not rec report 1 ok flaky.log
check "record: on, no record where the output names retried tests: fails" not rec report 0 none flaky.log
check "record: on, a record cut short: fails" not rec report 0 cut flaky.log
check "record: on, a record missing a test: fails" not rec report 0 short flaky.log
# A navigation asked for again is one line and one row too.
AGAIN='NAVIGATION ASKED AGAIN: [webkit] › c.spec.ts › c (answered, never committed)'
AGAIN_ROW='{"test":"c.spec.ts › c","engine":"webkit","runs":1,"passed_on_retry":0,"failed":0,"failures":0}'
mkdir -p "$RL/again" "$RL/both"
printf '%s\n' 'Running 3 tests' "$AGAIN" >"$RL/again.log"
{ cat "$RL/flaky.log"; echo "$AGAIN"; } >"$RL/both.log"
echo "[$AGAIN_ROW]" >"$RL/again/retried.json"
jq --argjson r "$AGAIN_ROW" '. + [$r]' "$RL/ok/retried.json" >"$RL/both/retried.json"
check "record: on, a navigation asked for again, recorded: ok" rec report 0 again again.log
check "record: on, retried tests and a navigation asked for again, all recorded: ok" rec report 0 both both.log
check "record: on, a navigation asked for again and no record: fails" not rec report 0 none again.log
check "record: on, ... nor one beside the retried tests that are: fails" not rec report 0 ok both.log
check "record: on, ... nor the retried tests beside it: fails" not rec report 0 again both.log
check "record: strict, the results not copied out: unchanged (the run already fails for a retry)" rec '' 1 none flaky.log
check "record: any other value, no record: unchanged" rec Report 0 none flaky.log
# The lanes call it on their copies.
lanes_wired() {
  grep -qF 'docker cp "$RUNNER:/e2e/tests/results" "$OUT/playwright-$name" >/dev/null 2>&1 || copied=$?' scripts/e2e.sh &&
    grep -qF 'if [ "$1" = playwright ] && ! lem_retried_record_ok "$copied" "$OUT/playwright-$name" "$OUT/$name.log"; then rc=1; fi' scripts/e2e.sh &&
    ! grep -qE 'docker cp "\$RUNNER:/e2e/tests/results".*\|\| true' scripts/e2e.sh &&
    # Every topology's runner, as it is collected: one that ended in its own
    # process, the rest in the teardown.
    sed -n '/^collect() {/,/^}$/p' scripts/runtime-e2e.sh >"$RQ/collect" &&
    grep -qF 'lem_ended 120 cp "$(runner_of "$i"):/rt/tests/results" "$(results_of "$i")" >/dev/null 2>&1 || copied=$?' "$RQ/collect" &&
    grep -qF 'if [ "$2" = 0 ]; then lem_retried_record_ok "$copied" "$(results_of "$i")" "$STATE/$i.log" || : >"$STATE/failed"; fi' "$RQ/collect" &&
    sed -n '/^topology() {/,/^}$/p' scripts/runtime-e2e.sh | tail -n 2 | grep -xF '  collect "$i" "$(cat "$STATE/$i.code")"' >/dev/null &&
    grep -qxF '  [ "$rc" != 0 ] || [ ! -e "$STATE/failed" ] || rc=1' scripts/runtime-e2e.sh &&
    [ "$(grep -c '/rt/tests/results' scripts/runtime-e2e.sh)" = 1 ]
}
check "lanes: e2e.sh and runtime-e2e.sh fail a lane whose record is lost, with the switch on" lanes_wired
rm -rf "$RL"

# scripts/retried-collect.sh, against a fake gh answering from fixtures.
GF=/tmp/gf GB=/tmp/gb
rm -rf "$GF" "$GB" && mkdir -p "$GF" "$GB"
cat >"$GB/gh" <<'EOF'
#!/usr/bin/env bash
F=/tmp/gf
echo "$*" >>"$F/calls"
if [ "$1" = api ]; then
  url="$3" jqx="$5"
  case "$url" in
    */workflows/*/runs\?*) k="runs-$(sed -E 's#.*/workflows/([a-z0-9-]+)\.yml/runs\?event=([a-z_]+).*#\1-\2#' <<<"$url")" ;;
    */runs/*/artifacts\?*) k="artifacts-$(sed -E 's#.*/runs/([0-9]+)/artifacts.*#\1#' <<<"$url")" ;;
    *) exit 3 ;;
  esac
  for x in ${GH_FAIL:-}; do [ "$x" = "$k" ] && { echo "fake gh: $k fails" >&2; exit 1; }; done
  [ -f "$F/$k.json" ] || { echo '{"workflow_runs":[],"artifacts":[]}' | jq -r "$jqx"; exit 0; }
  exec jq -r "$jqx" "$F/$k.json"
fi
if [ "$1" = run ] && [ "$2" = download ]; then
  id="$3" name="$7" dir="$9"
  for x in ${GH_FAIL:-}; do [ "$x" = "download-$name" ] && exit 1; done
  [ -f "$F/rec-$id-$name.json" ] || exit 1
  mkdir -p "$dir/playwright" && cp "$F/rec-$id-$name.json" "$dir/playwright/retried.json"
  exit 0
fi
exit 3
EOF
chmod +x "$GB/gh"
run_json() { # event, then "id attempt status" triples
  local e="$1" first=1
  shift
  printf '{"workflow_runs":['
  while [ "$#" -gt 0 ]; do
    [ "$first" = 1 ] || printf ','
    first=0
    printf '{"id":%s,"run_attempt":%s,"status":"%s","event":"%s","head_branch":"%s"}' "$1" "$2" "$3" "$e" "$([ "$e" = push ] && echo main || echo gh-readonly-queue/main/pr-1)"
    shift 3
  done
  printf ']}\n'
}
# The queue: run 11 completed (attempt 2: a re-run), 12 still going; main:
# full run 21 completed, and run 11 again in another listing.
run_json merge_group 11 2 completed 12 1 in_progress >"$GF/runs-gate-merge_group.json"
run_json push 21 1 completed 11 1 completed >"$GF/runs-full-push.json"
printf '{"artifacts":[{"name":"retried-tests-runtime-webkit-1-1","expired":false},{"name":"retried-tests-runtime-webkit-1-2","expired":false},{"name":"gate-tested-tree-x","expired":false},{"name":"retried-tests-old-1","expired":true}]}\n' >"$GF/artifacts-11.json"
printf '{"artifacts":[{"name":"retried-tests-runtime-chromium-1-1","expired":false}]}\n' >"$GF/artifacts-21.json"
printf '{"artifacts":[{"name":"retried-tests-e2e-smoke-1","expired":false}]}\n' >"$GF/artifacts-12.json"
r1='{"test":"a.spec.ts › a","engine":"webkit","runs":1,"passed_on_retry":1,"failed":0,"failures":1}'
for n in retried-tests-runtime-webkit-1-1 retried-tests-runtime-webkit-1-2; do echo "[$r1]" >"$GF/rec-11-$n.json"; done
echo '[{"test":"b.spec.ts › b","engine":"chromium","runs":1,"passed_on_retry":1,"failed":0,"failures":1}]' >"$GF/rec-21-retried-tests-runtime-chromium-1-1.json"
echo "[$r1]" >"$GF/rec-12-retried-tests-e2e-smoke-1.json"
collect() { # GH_FAIL keys: the collector's status
  rm -rf "$GB/out" "$GF/calls"
  PATH="$GB:$PATH" REPO=lem-app/lem NOW='2026-12-13T04:07:00Z' GH_FAIL="$1" bash scripts/retried-collect.sh "$GB/out" >/dev/null 2>&1
}
check "retried-collect: the fixtures collect" collect ''
check "retried-collect: completed runs only, each once by id, its newest attempt" test "$(paste -sd, "$GB/out/runs.txt")" = "11 2,21 1"
check "retried-collect: the window is the last 48 hours, completed runs, from the queue and main's pushes" \
  bash -c 'grep -qF "repos/lem-app/lem/actions/workflows/gate.yml/runs?event=merge_group&status=completed&created=%3E%3D2026-12-11T04:07:00Z&per_page=100" "$1" &&
    grep -qF "workflows/full.yml/runs?event=push&status=completed&created=%3E%3D2026-12-11T04:07:00Z&per_page=100&branch=main" "$1" &&
 "$GF/calls"
    grep -qF "workflows/full.yml/runs?event=schedule&status=completed&created=%3E%3D2026-12-11T04:07:00Z&per_page=100&branch=main" "$1"' _ "$GF/calls"
check "retried-collect: every attempt's record of a run, nothing expired or of another kind" \
  test "$(cd "$GB/out/runs" && find . -name retried.json | sort | paste -sd' ')" = "./11/retried-tests-runtime-webkit-1-1/playwright/retried.json ./11/retried-tests-runtime-webkit-1-2/playwright/retried.json ./21/retried-tests-runtime-chromium-1-1/playwright/retried.json"
check "retried-collect: a run still going is left for the next night's overlapping window" not grep -q 'runs/12/artifacts' "$GF/calls"
check "retried-collect: ... and the list from what was collected names the tests" \
  bash -c 'bash scripts/retried-report.sh "$1/out/runs" | grep -qxF "| a.spec.ts › a | webkit | 2 | 11 |"' _ "$GB"
check "retried-collect: ... of the queue and of main's full run, which hold every suite that retries" \
  bash -c 'for w in gate full; do grep -qF "workflows/$w.yml/runs?event=" "$1" || exit 1; done' _ "$GF/calls"
check "retried-collect: a failed run listing fails it (fail closed)" not collect runs-full-push
check "retried-collect: a failed queue listing fails it" not collect runs-gate-merge_group
check "retried-collect: a failed artifact listing fails it, not skips the run" not collect artifacts-21
check "retried-collect: a failed download fails it" not collect download-retried-tests-runtime-webkit-1-2
printf '{"workflow_runs":[{"id":"1; rm -rf /","run_attempt":1,"status":"completed","event":"merge_group"}]}\n' >"$GF/runs-gate-merge_group.json"
check "retried-collect: a listing that is not ids fails it" not collect ''
rm -rf "$GF" "$GB"

# scripts/retried-report.sh: the queue's and main's records, one list.
RD=/tmp/rd
rm -rf "$RD" && mkdir -p "$RD/runs/101/retried-tests-runtime-webkit-1-1/playwright" "$RD/runs/101/retried-tests-e2e-3-1/chromium_1/playwright-browsers" "$RD/runs/202/retried-tests-e2e-smoke-1" "$RD/empty"
row() { printf '{"test":"%s","engine":"%s","runs":1,"passed_on_retry":1,"failed":0,"failures":1}' "$1" "$2"; }
echo "[$(row 'specs/a.spec.ts › a' webkit),$(row 'specs/b.spec.ts › g › b | c' webkit)]" >"$RD/runs/101/retried-tests-runtime-webkit-1-1/playwright/retried.json"
echo "[$(row 'specs/x.spec.ts › x' chromium)]" >"$RD/runs/101/retried-tests-e2e-3-1/chromium_1/playwright-browsers/retried.json"
echo "[$(row 'specs/a.spec.ts › a' webkit)]" >"$RD/runs/202/retried-tests-e2e-smoke-1/retried.json"
bash scripts/retried-report.sh --title T --json "$RD/rows.json" "$RD/runs" >"$RD/md"
check "retried-report: a retried test listed exits 1" test "$?" = 1
check "retried-report: the rows, summed by test and engine, with their runs" \
  test "$(jq -c '.' "$RD/rows.json")" = '[{"test":"specs/a.spec.ts › a","engine":"webkit","runs":2,"passed_on_retry":2,"failed":0,"failures":2,"run_ids":["101","202"],"records":["101/retried-tests-runtime-webkit-1-1","202/retried-tests-e2e-smoke-1"],"first":[]},{"test":"specs/x.spec.ts › x","engine":"chromium","runs":1,"passed_on_retry":1,"failed":0,"failures":1,"run_ids":["101"],"records":["101/retried-tests-e2e-3-1"],"first":[]},{"test":"specs/b.spec.ts › g › b | c","engine":"webkit","runs":1,"passed_on_retry":1,"failed":0,"failures":1,"run_ids":["101"],"records":["101/retried-tests-runtime-webkit-1-1"],"first":[]}]'
check "retried-report: the table names each, with its runs" \
  bash -c 'grep -qxF "| specs/a.spec.ts › a | webkit | 2 | 101 202 |" "$1" && grep -qxF "| specs/b.spec.ts › g › b \\| c | webkit | 1 | 101 |" "$1"' _ "$RD/md"
check "retried-report: no record exits 0" bash scripts/retried-report.sh "$RD/empty"
check "retried-report: no directory named exits 2" bash -c 'bash scripts/retried-report.sh 2>/dev/null; [ $? = 2 ]'
mkdir -p "$RD/bad/303/x" && echo '{"not":"a record"}' >"$RD/bad/303/x/retried.json"
check "retried-report: a record that is not one exits 2, not an empty list" bash -c 'bash scripts/retried-report.sh "$1" >/dev/null 2>&1; [ $? = 2 ]' _ "$RD/bad"

# flake-watch.yml reads them with actions: read, nothing more, and lists
# the Gate's queue runs and main's full runs, by push and by schedule.
FW=.github/workflows/flake-watch.yml
watch_perms() {
  [ "$(sed -n '/^  report:$/,/^    steps:$/p' "$1" | sed -n '/^    permissions:$/,/^    [a-z]/p' | grep -E '^      [a-z-]+: ' | sed 's/^ *//' | sort | paste -sd' ')" = "actions: read contents: read" ] &&
    [ "$(grep -cE '^ +actions: ' "$1")" = 1 ]
}
check "flake-watch.yml: the report job alone has actions: read, and nothing more" watch_perms "$FW"
check "flake-watch.yml: the collector's failure fails the run, and nothing in the step hides a status" \
  bash -c 'st="$(sed -n "/^      - name: Retried in the queue and on main/,/^      - name: /p" "$1")" && grep -qxF "          if ! bash scripts/retried-collect.sh \"\$DEST\"; then" <<<"$st" && grep -qF "scripts/retried-report.sh" <<<"$st" && ! grep -qE "mapfile|< <\\(|\\|\\| true" <<<"$st"' _ "$FW"
sed 's/^      actions: read$/      actions: write/' "$FW" >"$RQ/fw.yml"
check "flake-watch.yml guard: actions: write fails" not watch_perms "$RQ/fw.yml"
rm -rf "$RQ" "$WQ" "$RD"
