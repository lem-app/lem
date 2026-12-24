#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# check-quarantine.sh and quarantine.sh on a real git with a made-up GitHub:
# each rule refuses its plant, says what to do, and without the rule the plant
# goes through.
Q=/tmp/quarantine
QT="a reload loads them a few at a time"
QID="runtime › chromium › pane-pacing.spec.ts › $QT"
QRUNS=https://github.com/lem-app/lem/actions/runs
qg() { /usr/bin/git -C "$Q/work" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null 2>&1; }
qe() { # ID [SINCE UNTIL ISSUE CAUSE EVIDENCE...]
  jq -nc --arg id "$1" --arg since "${2:-2026-12-23}" --arg until "${3:-2027-01-06}" --argjson issue "${4:-900}" --arg cause "${5:-unknown}" \
    '{$id, $since, $until, $issue, $cause, evidence: $ARGS.positional}' --args "${@:6}" "${EV[@]}"
}
EV=("$QRUNS/11/attempts/1")
qlist() { printf '%s\n' "$@" | jq -s . >"$Q/work/quarantine.json"; }
qgh() { # PATH JSON
  mkdir -p "$Q/gh/$(dirname "$1")" && printf '%s\n' "$2" >"$Q/gh/$1.json"
}
qrun() { # ID ATTEMPT PATH EVENT BRANCH SHA LOG...: one attempt and what its Chromium job wrote
  local r
  r="$(jq -nc --argjson id "$1" --argjson n "$2" --arg p ".github/workflows/$3" --arg e "$4" --arg b "$5" --arg s "$6" --arg at "${Q_AT:-2026-12-23T10:00:00Z}" \
    '{$id, run_attempt: $n, path: $p, event: $e, head_branch: $b, head_sha: $s, status: "completed", created_at: $at, head_repository: {full_name: "lem-app/lem"}}')"
  qgh "actions/runs/$1/attempts/$2" "$r"
  qgh "actions/runs/$1/attempts/$2/jobs" "$(jq -nc --argjson id "$1$2" '{jobs: [{$id, name: "runtime (chromium 2/8)", conclusion: "failure"}, {id: 1, name: "burn-in (chromium 1/2)", conclusion: "failure"}]}')"
  mkdir -p "$Q/gh/actions/jobs/$1$2"
  printf '2026-12-23T10:00:00.1234567Z %s\n' "${@:7}" >"$Q/gh/actions/jobs/$1$2/logs.json"
  printf '%s\n' "$r" >>"$Q/gh/runs-$6"
}
Q_RETRIED="PASSED ONLY ON RETRY: chromium › pane-pacing.spec.ts › $QT (attempt 1: Error: no)"
Q_FAILED="  ✘   7 [chromium] › specs/pane-pacing.spec.ts:3:1 › $QT (1.3s)"
Q_PASSED="  ✓   7 [chromium] › specs/pane-pacing.spec.ts:3:1 › $QT (912ms)"
SHA_A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
q_merged() { qrun 11 "$1" gate.yml merge_group gh-readonly-queue/main/pr-1-x "$SHA_M" "${@:2}"; } # ATTEMPT LOG...: a queue run that merged

qworld() {
  rm -rf "$Q" && mkdir -p "$Q/bin" "$Q/gh"
  /usr/bin/git init -q --bare -b main "$Q/origin.git"
  /usr/bin/git init -q -b main "$Q/work"
  mkdir -p "$Q/work/web/tests-runtime/tests/specs"
  cp -r scripts "$Q/work/scripts"
  echo '[]' >"$Q/work/quarantine.json"
  printf '%s\n' pane-pacing.spec.ts '  › a share is gone' '  › the cover › takes the pointer' 19-rt-box >"$Q/work/scripts/quarantine-may.txt"
  cat >"$Q/work/web/tests-runtime/tests/specs/pane-pacing.spec.ts" <<TS
import { test } from '../lib/fixtures.ts';

test('$QT', async ({ page }) => {
  await page.goto('/');
});

test('a share is gone', { tag: '@security' }, async ({ page }) => {
  await page.goto('https://evil.test/');
});

test.describe('the cover', { tag: '@security' }, () => {
  test('takes the pointer', async () => {});
});

for (const n of [1, 2]) {
  test(\`built \${n}\`, async () => {});
}
TS
  echo "test('$QT', async () => {});" >"$Q/work/web/tests-runtime/tests/specs/own-tab-shell-lock.spec.ts"
  mkdir "$Q/work/web/tests-runtime/tests/lib"
  echo "export { test } from '@playwright/test';" >"$Q/work/web/tests-runtime/tests/lib/fixtures.ts"
  qg remote add origin "$Q/origin.git"
  qg add -A && qg commit -qm base && qg push -q origin main && qg switch -qc change
  SHA_M="$(/usr/bin/git -C "$Q/work" rev-parse main)"
  ln -s /usr/bin/git "$Q/bin/git"
  printf '#!/bin/sh\n' >"$Q/bin/sleep"
  echo 2026-12-23 >"$Q/today"
  : >"$Q/calls"
  cat >"$Q/bin/date" <<'SH'
#!/bin/sh
[ "$*" != "-u +%F" ] || exec cat /tmp/quarantine/today
exec /usr/bin/date "$@"
SH
  cat >"$Q/bin/gh" <<'SH'
#!/usr/bin/env bash
Q=/tmp/quarantine
echo "$*" >>"$Q/calls"
[ ! -e "$Q/down" ] || { echo "gh: no answer" >&2; exit 1; }
case "$1 $2" in
  "issue create") echo https://github.com/lem-app/lem/issues/901; exit ;;
  "pr create") echo https://github.com/lem-app/lem/pull/902; exit ;;
  "run download") while [ $# -gt 0 ]; do [ "$1" != --dir ] || to="$2"; shift; done; mkdir -p "$to" && cp "$Q/gh/watch.json" "$to/report.json"; exit ;;
esac
shift
jq=. path=""
while [ $# -gt 0 ]; do case "$1" in --jq) jq="$2"; shift 2 ;; --paginate) shift ;; *) path="${1#repos/lem-app/lem/}"; shift ;; esac; done
case "$path" in
  *"/logs") cat "$Q/gh/$path.json" ;;
  actions/runs\?head_sha=*) sha="${path#*=}"; jq -s '{workflow_runs: (group_by(.id) | map(max_by(.run_attempt)))}' "$Q/gh/runs-${sha%%&*}" | jq -r "$jq" ;;
  *) jq -r "$jq" "$Q/gh/${path%%\?*}.json" ;;
esac
SH
  chmod +x "$Q/bin/sleep" "$Q/bin/date" "$Q/bin/gh"
  qgh issues/900 '{"state": "open"}'
  qgh issues/901 '{"state": "open"}'
  qgh issues/899 '{"state": "closed"}'
  qgh issues/850 '{"state": "open", "pull_request": {"merged_at": null}}'
  qgh issues/851 '{"state": "closed", "pull_request": {"merged_at": null}}'
  q_merged 1 "$Q_FAILED" "$Q_RETRIED"
}
qc() { (cd "$Q/work" && PATH="$Q/bin:/usr/bin:/bin" GITHUB_ACTIONS='' GITHUB_REPOSITORY='' bash "scripts/${Q_SCRIPT:-check-quarantine.sh}" "${@:-main}") >"$Q/out" 2>&1; }
q_ok() { check "quarantine: $1" qc; [ -s "$Q/out" ] && ! grep '^quarantine: ' "$Q/out" >&2; }
q_no() { # NAME WORDS SED: refused with those words, and let through once SED has the rule out
  Q_WORDS="$2"
  check "quarantine refuses: $1" eval '! qc && grep -qF -- "$Q_WORDS" "$Q/out"'
  sed "$3" "$Q/work/scripts/check-quarantine.sh" >"$Q/work/scripts/mutant.sh"
  check "quarantine guard: $1, let through without the rule" eval '! cmp -s "$Q/work/scripts/check-quarantine.sh" "$Q/work/scripts/mutant.sh" && Q_SCRIPT=mutant.sh qc'
  rm -f "$Q/work/scripts/mutant.sh"
}

qworld
q_ok "an empty list passes"
qlist "$(qe "$QID")"
q_ok "a test that passed only on retry in a queue run that merged goes in"

# Security.
qlist "$(qe "runtime › chromium › own-tab-shell-lock.spec.ts › $QT")"
q_merged 1 "${Q_RETRIED/pane-pacing/own-tab-shell-lock}"
q_no "a test of a file that is not on the may list" "own-tab-shell-lock.spec.ts is not on scripts/quarantine-may.txt: security tests keep blocking" 's/^\(may\|may_on_main\)() .*/\1() { :; }/'
qworld
q_merged 1 "${Q_RETRIED/$QT/a share is gone}"
qlist "$(qe "runtime › chromium › pane-pacing.spec.ts › a share is gone")"
q_no "a test tagged @security in a file on the may list" "it is tagged @security: security tests keep blocking" "s/^    1) no .*@security.*/    1) ;;/"
q_merged 1 "${Q_RETRIED/$QT/the cover › takes the pointer}"
qlist "$(qe "runtime › chromium › pane-pacing.spec.ts › the cover › takes the pointer")"
q_no "a test in a describe tagged @security" "it is tagged @security: security tests keep blocking" "s/^    1) no .*@security.*/    1) ;;/"
qlist
Q_SPEC="$Q/work/web/tests-runtime/tests/specs/pane-pacing.spec.ts" Q_MAY="$Q/work/scripts/quarantine-may.txt"
Q_HOST='s/^ *no "$m:$n: it names a hostile host.*/        :/' Q_LIB="$Q/work/web/tests-runtime/tests/lib"
echo "test('a link to evil.test', async () => {});" >>"$Q_SPEC"
q_no "a test on the may list with evil.test in its title and no tag" "it names a hostile host (evil.test, evil.example) outside any test" "$Q_HOST"
q_body() { # LINE: the untagged test's one line, on line 4 of its file
  qg checkout -- web && Q_LINE="$1" perl -pi -e '$_ = "$ENV{Q_LINE}\n" if $. == 4' "$Q_SPEC"
}
while IFS= read -r l; do
  q_body "$l"
  q_no "no tag, and in its body: $l" "pane-pacing.spec.ts:4: it names a hostile host" "$Q_HOST"
done <<'LINES'
  await page.goto('https://evil.test/');
  await page.goto('https://evil.example/');
  /* first */ await page.goto('https://evil.test/');
  await page.route('**/*.evil.test/*/x', go);
  await page.goto( 'a // evil.test');
    * f('evil.test');
LINES
q_body "  await visitHostile(page);"
printf '%s\n' "/* A page that" " * goes there. */" "export const EVIL = 'https://evil.example/';" >"$Q_LIB/hostile.ts"
for l in "import { visitHostile } from '../lib/hostile.ts';" "import { EVIL } from \"../lib/hostile.ts\";" "const { EVIL } = await import('../lib/hostile.ts');"; do
  q_body "  await page.goto(EVIL);" && sed -i "1i $l" "$Q_SPEC"
  q_no "a file on the may list with: $l" "pane-pacing.spec.ts: it imports ../lib/hostile.ts, which names a hostile host" 's/^ *no "$m: it imports $lib, which names.*/        :/'
done
printf '%s\n' "// Not evil.test." "/* evil.example" " * evil.test" " */" "export const EVIL = '/';" >"$Q_LIB/hostile.ts"
q_ok "a helper that names such a host in a comment alone"
rm "$Q_LIB/hostile.ts"
check "quarantine refuses: a helper that is not there to be read" eval '! qc && grep -qF "it imports ../lib/hostile.ts, which is not there" "$Q/out"'
qg checkout -- web
sed -i "1i // The page is not hostile here, nor evil.test, and no '@security' is read in a comment." "$Q_SPEC"
sed -i "s/goto('\/');/goto('\/'); \/\/ hostile/; 5i \  \/* evil.test *\/\n  \/** evil.test\n   * evil.test\n   *\/" "$Q_SPEC"
q_ok "no word in a comment stops a change"
qg checkout -- web
sed -i "s/, { tag: '@security' }, async/, { tag: ['@security'] }, async/; s/evil/good/" "$Q_SPEC"
sed -i '/a share is gone/d' "$Q_MAY"
q_no "the tag written so that it is not read" "@security counts only as" '/@security counts only as/d'
qg checkout -- web scripts

# One change that takes the guard away and uses it.
q_merged 1 "${Q_RETRIED/$QT/a share is gone}"
sed -i "/a share is gone/s/{ tag: '@security' }, //; s/evil/good/" "$Q_SPEC"
q_no "a tag taken away and nothing said" "To take a tag away that waits for the maintainer's yes" 's/^ *no "$m › $t: it guards security.*/        :/'
sed -i '/a share is gone/d' "$Q_MAY"
qlist "$(qe "runtime › chromium › pane-pacing.spec.ts › a share is gone")"
q_no "a test whose tag goes in the same change" "main has it tagged @security: security tests keep blocking" 's/^    1) no "$id: main has it tagged.*/    1) ;;/'
qg checkout -- web scripts && qlist
sed -i "s/a share is gone/a share was taken/" "$Q_SPEC"
check "quarantine refuses: a tagged test renamed and nothing said" eval '! qc && grep -qF "› a share is gone: it guards security" "$Q/out" && grep -qF "Add the line \"  › a share was taken\" under pane-pacing.spec.ts" "$Q/out"'
qg checkout -- web
echo own-tab-shell-lock.spec.ts >>"$Q_MAY"
q_merged 1 "${Q_RETRIED/pane-pacing/own-tab-shell-lock}"
qlist "$(qe "runtime › chromium › own-tab-shell-lock.spec.ts › $QT")"
q_no "a file put on the may list in the same change" "main's scripts/quarantine-may.txt does not name own-tab-shell-lock.spec.ts" 's/^may_on_main() .*/may_on_main() { :; }/'
qg checkout -- scripts
qlist "$(qe "harness › 17-gate-yml › gate.yml guard: x")"
check "quarantine refuses: a harness section of the gate's own guards" eval '! qc && grep -qF "17-gate-yml is not on" "$Q/out"'
qlist "$(qe "harness › 19-rt-box › rt-box guard: x")"
check "quarantine refuses: a planted attack in a section on the may list" eval '! qc && grep -qF "a planted attack on a guard keeps blocking" "$Q/out"'
qlist "$(qe "harness › 19-rt-box › rt-box: x")"
check "quarantine refuses: a harness check, which would block all the same" eval '! qc && grep -qF "the harness cannot set a check aside yet" "$Q/out"'
for id in "go › internal/cp › TestRevoke" "e2e › chromium › revoke.spec.ts › x" "runtime › chrome › pane-pacing.spec.ts › $QT" "$QT"; do
  qlist "$(qe "$id")"
  check "quarantine refuses: $id is of no kind the list takes" eval '! qc && grep -qF "every other kind keeps blocking" "$Q/out"'
done
qlist "$(qe "runtime › chromium › pane-pacing.spec.ts")"
check "quarantine refuses: a whole file" eval '! qc && grep -qF "it names no test" "$Q/out"'

# A test that comes from a file nobody may take a test out of, its title kept.
qworld
cat >>"$Q/work/web/tests-runtime/tests/specs/own-tab-shell-lock.spec.ts" <<'TS'
test('a locked tab keeps its shell', async () => {});
TS
echo "test('of its own', async () => {});" >>"$Q_SPEC"
qg commit -qam lock && qg branch -f main
echo "test('a new one', async () => {});" >>"$Q_SPEC"
q_ok "a new test in a file on the may list"
printf "test.describe('moved', () => {\n  test('a locked tab keeps its shell', async () => {});\n});\n" >>"$Q_SPEC"
q_no "a test moved untagged from a file off the may list" "a locked tab keeps its shell: main has a test of that title in own-tab-shell-lock.spec.ts" 's/^ *no "$m › $t: main has a test of that title.*/        :/'
echo own-tab-shell-lock.spec.ts >>"$Q_MAY"
check "quarantine refuses: the same, its old file put on the may list with it" eval '! qc && grep -qF "main has a test of that title in own-tab-shell-lock.spec.ts" "$Q/out"'
qg checkout -- scripts
sed -i "s/test('a locked tab keeps its shell', async/test('a locked tab keeps its shell', { tag: '@security' }, async/" "$Q_SPEC"
sed -i '/^pane-pacing/a\  › moved › a locked tab keeps its shell' "$Q_MAY"
q_ok "the same, tagged and on the list of its guards"

# An owner, a date, a cause, a proof.
qworld
for f in id since until issue cause evidence; do
  qlist "$(qe "$QID" | jq -c "del(.$f)")"
  check "quarantine refuses: an entry without its $f" eval '! qc && grep -qF "no $f" "$Q/out"'
done
while IFS='|' read -r c Q_WORDS; do
  qlist "$(qe "$QID" | jq -c "$c")"
  check "quarantine refuses: an entry with $c" eval '! qc && grep -qF -- "$Q_WORDS" "$Q/out"'
done <<'CASES'
.issue = "someone"|no issue: the number of the open issue
.evidence = []|no evidence: a list of the runs
.evidence = ["https://example.org/actions/runs/11/attempts/1"]|no evidence: a list of the runs
.cause = "flaky"|no cause: test, product or unknown
.owner = "someone"|a field no entry has: owner
.since = "2026-02-31"|not two dates
CASES
qlist "$(qe "$QID")" "$(qe "$QID")"
check "quarantine refuses: the same test twice" eval '! qc && grep -qF "more than once" "$Q/out"'
qlist "$(qe "$QID" 2026-12-23 2027-01-06 899)"
q_no "a closed issue" "#899 is not an open issue" 's/^  \[ "$out" = "open false" \] || .*/  :/'
qlist "$(qe "$QID" 2026-12-23 2027-01-06 850)"
check "quarantine refuses: a pull request as the owner" eval '! qc && grep -qF "#850 is not an open issue" "$Q/out"'
qlist "$(qe "$QID" 2026-12-23 2027-03-01)"
check "quarantine refuses: an end more than 14 days off" eval '! qc && grep -qF "There is no extension" "$Q/out"'
qlist "$(qe "$QID" 2026-12-30 2027-01-13)"
q_no "a first day that is still to come" "is still to come" '/is still to come/d'

qlist "$(qe "$QID" 2026-12-23 2027-01-06 900 test)"
q_no "the cause test with no pull request to show it" "no pull request shows it" '/^elif .cause == "test"/d; s/^\( *\)\[ "$(field "$e" cause)" != test \] ||.*/\1:/'
qlist "$(qe "$QID" 2026-12-23 2027-01-06 900 test | jq -c '.fix = "https://github.com/lem-app/lem/pull/851"')"
q_no "the cause test on a pull request closed unmerged" "#851 is no open or merged pull request" 's/"open false" | "closed true") ;;/*) ;;/'
qlist "$(qe "$QID" 2026-12-23 2027-01-06 900 test | jq -c '.fix = "https://github.com/lem-app/lem/pull/850"')"
q_ok "the cause test with the pull request that mends the test"

qlist "$(qe "$QID")"
touch "$Q/down"
check "quarantine refuses: GitHub does not answer" eval '! qc && grep -qF "could not be read from GitHub" "$Q/out"'
rm "$Q/down"
qrun 11 1 gate.yml pull_request some-branch "$SHA_M" "$Q_RETRIED"
q_no "a run of one pull request" "is one pull request's own" 's/ and .event == "merge_group" and .*) then "main"/ then "main"/'
qrun 12 1 gate.yml pull_request another-branch "$SHA_M" "$Q_RETRIED"
EV+=("$QRUNS/12/attempts/1") && qlist "$(qe "$QID")"
check "quarantine refuses: two of them, each named" eval '! qc && grep -qF "run 11 is one pull request'"'"'s own" "$Q/out" && grep -qF "run 12 is one pull request'"'"'s own" "$Q/out"'
qrun 12 1 runtime-e2e.yml push main "$SHA_M" "$Q_RETRIED"
q_ok "a run that counts, named after one that does not"
qlist "$(qe "$QID" | jq -c '.evidence |= reverse')"
q_ok "a run that counts, named before one that does not"
rm "$Q/gh/runs-$SHA_M"
EV=("$QRUNS/11/attempts/1") && qlist "$(qe "$QID")"
qg commit -qam "the change that broke it"
SHA_OWN="$(/usr/bin/git -C "$Q/work" rev-parse HEAD)"
for sha in "$SHA_OWN" "$SHA_A"; do
  qrun 11 1 gate.yml merge_group gh-readonly-queue/main/pr-1-x "$sha" "$Q_RETRIED"
  q_no "a queue run on $([ "$sha" = "$SHA_A" ] && echo "what never merged" || echo "this change's own commit")" "ran on ${sha:0:12}, which main does not have" 's/^  git merge-base --is-ancestor "$sha".*/  true ||/'
done
for e in push schedule workflow_dispatch; do
  qrun 11 1 runtime-e2e.yml "$e" main "$SHA_M" "$Q_RETRIED"
  q_ok "one run of runtime-e2e.yml on main ($e) is proof"
done
Q_AT=2026-12-08T23:59:59Z q_merged 1 "$Q_RETRIED"
q_no "a run more than 14 days old" "run 11 is from 2026-12-08, and a proof is at most 14 days old. If it is still flaky, show it on main: gh workflow run runtime-e2e.yml --ref main" 's/^  \[\[ ! "${at%T\*}" < .*/  :/'
Q_AT=2026-12-09T00:00:00Z q_merged 1 "$Q_RETRIED"
q_ok "a run of 14 days ago"
rm "$Q/gh/runs-$SHA_M"; q_merged 1 "$Q_FAILED" "${Q_FAILED/ (1.3s)/ (retry #1) (1.3s)}"
q_no "a test that failed every time" "broken, not flaky" '/it failed every time on/d; s/ PROOF=""$/ PROOF=flaky/'
q_merged 2 "$Q_PASSED"
q_ok "a test that failed both tries, and passed in the next attempt on the same commit, goes in"
q_merged 2 "${Q_PASSED/chromium/firefox}" "${Q_PASSED/$QT/$QT and more}"
check "quarantine: another engine's pass, or a longer title's, is no pass of it" eval '! qc && grep -qF "broken, not flaky" "$Q/out"'
q_merged 1 "$Q_PASSED"
check "quarantine refuses: a run where it did not fail" eval '! qc && grep -qF "it did not fail in run 11" "$Q/out"'
EV=("$QRUNS/13/attempts/1") && qlist "$(qe "$QID")"
qrun 13 1 flake-watch.yml schedule main "$SHA_M" x
q_watch() { qgh watch "$(jq -nc --arg t "pane-pacing.spec.ts › $QT" --argjson f "$1" '[{test: $t, engine: "chromium", runs: 5, failures: $f, failed: $f}]')"; }
q_watch 2
q_ok "a night of the flake watch with failures and passes is proof"
qrun 13 1 flake-watch.yml schedule main "$SHA_A" x
check "quarantine refuses: a night of the flake watch on what main does not have" eval '! qc && grep -qF "ran on ${SHA_A:0:12}, which main does not have" "$Q/out"'
qrun 13 1 flake-watch.yml schedule main "$SHA_M" x
q_watch 5
check "quarantine refuses: five failures of five in the flake watch" eval '! qc && grep -qF "broken, not flaky" "$Q/out"'

# Renamed, new, back again, changed.
EV=("$QRUNS/11/attempts/1")
qworld
Q_SPEC="$Q/work/web/tests-runtime/tests/specs/pane-pacing.spec.ts"
sed -i "s/$QT/another title/" "$Q_SPEC"
qlist "$(qe "$QID")"
check "quarantine refuses: a test renamed, its entry not" eval '! qc && grep -qF "An entry does not follow a renamed test" "$Q/out"'
q_merged 1 "${Q_RETRIED/$QT/another title}"
qlist "$(qe "${QID/$QT/another title}")"
q_no "a test main does not have" "main has no such test" 's/^    \*) no "$id: main has no such test.*/    *) ;;/'
qworld
sed "3s/.*/test('second', async () => {/" "$Q_SPEC" | sed -n 3,5p >>"$Q_SPEC"
qlist "$(qe "$QID")" && qg commit -qam in && qg branch -f main && echo 2026-12-28 >"$Q/today"
sed -i "s/$QT/another title/" "$Q_SPEC"
qlist "$(qe "${QID/$QT/another title}")"
check "quarantine refuses: a quarantined test renamed, its entry with it" eval '! qc && grep -qF "a quarantined one keeps its title until it is out" "$Q/out"'
qg checkout -- web
qlist "$(qe "runtime › chromium › pane-pacing.spec.ts › the cover › takes the pointer")"
check "quarantine refuses: an entry turned to a test tagged @security" eval '! qc && grep -qF "it is tagged @security" "$Q/out"'
qlist "$(qe "${QID/$QT/second}")"
q_no "an entry turned to another test of the file, with the first one's proof" "it did not fail in run 11, attempt 1" 's/^  proven "$e"$/  :/'
qlist "$(qe "$QID" 2026-12-28 2027-01-11)"
q_no "an entry on the list given more days" "There is no extension: fix the test" 's/^  \[ "$(jq -Sc .del(.cause, .fix).* <<<"$e")" = .*/  true ||/'
qlist "$(qe "$QID" 2026-12-23 2027-01-06 900 product)"
q_ok "an entry's cause turned from unknown to product"
qlist "$(qe "$QID" 2026-12-23 2027-01-06 900 test)"
check "quarantine refuses: its cause turned to test with no pull request" eval '! qc && grep -qF "no pull request shows it" "$Q/out"'
qlist && GIT_COMMITTER_DATE=2026-12-27T00:00:00Z qg commit -qam out && qg branch -f main
qlist "$(qe "$QID" 2026-12-28 2027-01-04)"
q_no "the run it went in by the last time" "run 11 is from before it last left the list, and says nothing of the test since. If it is still flaky, show it on main: gh workflow run runtime-e2e.yml --ref main" 's/^  \[ -z "$left" \] || .*/  :/'
Q_AT=2026-12-27T00:00:01Z q_merged 1 "$Q_RETRIED"
qlist "$(qe "$QID" 2026-12-28 2027-01-11)"
q_no "14 days for a test that was on the list in the last 30" "until is 2027-01-04, 7 days after since" 's/if lately "$id"; then/if false; then/'
qlist "$(qe "$QID" 2026-12-28 2027-01-04)"
q_ok "7 days for it"

# Past its date, and the cap.
qworld
sed "3s/.*/test('second', async () => {/" "$Q_SPEC" | sed -n 3,5p >>"$Q_SPEC"
qlist "$(qe "$QID")" && qg commit -qam in && qg branch -f main
Q_AT=2027-01-05T10:00:00Z q_merged 1 "${Q_RETRIED/$QT/second}"
echo 2027-01-07 >"$Q/today"
q_ok "an entry past its date stops no other change"
qlist "$(qe "$QID")" "$(qe "${QID/$QT/second}" 2027-01-07 2027-01-21)"
q_no "another test while one is past its date" "is past its date, so no other test goes in" 's/select(.until < $today)/select(false)/'
echo 2027-01-06 >"$Q/today"
qlist "$(qe "$QID")" "$(qe "${QID/$QT/second}" 2027-01-06 2027-01-20)"
q_ok "on its last day it is not past it"
qworld
qids=()
for i in 1 2 3 4 5 6 7 8 9 10; do
  echo "test('t$i', async () => {});" >>"$Q_SPEC"
  qids+=("$(qe "${QID/$QT/t$i}" "2026-12-$((i + 12))" "$(/usr/bin/date -u -d "2026-12-$((i + 12)) + 14 days" +%F)")")
done
qlist "${qids[@]:0:9}" && qg commit -qam nine && qg branch -f main
q_merged 1 "${Q_RETRIED/$QT/t10}" "$Q_RETRIED"
qlist "${qids[@]}"
q_ok "a tenth test goes in"
qg commit -qam ten && qg branch -f main
qlist "${qids[@]}" "$(qe "$QID")"
q_no "an eleventh test" "at most 10 tests at a time. Fix or delete one first, the oldest: ${QID/$QT/t1}" 's/^CAP=10/CAP=11/'

# The command.
qadd() { qg push -qf origin main; (cd "$Q/work" && PATH="$Q/bin:/usr/bin:/bin" GITHUB_REPOSITORY='' GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid bash scripts/quarantine.sh "$@") >"$Q/said" 2>"$Q/out"; }
q_added() { /usr/bin/git -C "$Q/origin.git" for-each-ref --format='%(refname:short)' refs/heads/quarantine | while read -r b; do /usr/bin/git -C "$Q/origin.git" show "$b:quarantine.json"; done; }
qworld
check "quarantine.sh add: prints the pull request's number, and no more" eval 'qadd add --run 11/1 "$QID" && [ "$(cat "$Q/said")" = 902 ]'
check "quarantine.sh add: the entry is the check's, its cause unknown, its owner the issue opened" \
  eval '[ "$(q_added | jq -Sc .)" = "$(qe "$QID" 2026-12-23 2027-01-06 901 | jq -Sc "[.]")" ]'
check "quarantine.sh add: leaves no worktree behind" eval '[ "$(/usr/bin/git -C "$Q/work" worktree list | wc -l)" = 1 ]'
qworld
check "quarantine.sh add: the cause and the owner it is given" eval 'qadd add --run 11/1 --cause test --fix 850 --issue 900 "$QID" && q_added | jq -e ".[0] | .cause == \"test\" and .issue == 900 and (.fix | endswith(\"/pull/850\"))" >/dev/null && ! grep -q "^issue create" "$Q/calls"'
qworld
check "quarantine.sh add: the cause test without a fix is refused, and says what it is until then" eval '! qadd add --run 11/1 --cause test "$QID" && grep -qF "the cause is unknown" "$Q/out"'
check "quarantine.sh add: no run, no entry" eval '! qadd add "$QID" && grep -qF "nothing shows that it is flaky" "$Q/out"'
check "quarantine.sh add: what the check refuses opens no issue and no pull request" \
  eval '! qadd add --run 11/1 "runtime › chromium › own-tab-shell-lock.spec.ts › $QT" && grep -qF "is not on scripts/quarantine-may.txt" "$Q/out" && ! grep -qE "^(issue|pr) create" "$Q/calls" && [ -z "$(q_added)" ]'

# What is in the tree: the list goes past no file it should not, and the gate runs the check.
check "quarantine-may.txt: Lock, own tabs, guests, shares and the gate's own sections are not on it" \
  eval '[ -s scripts/quarantine-may.txt ] && ! grep -v "^  › " scripts/quarantine-may.txt | grep -E "^(own-tab|two-tabs|early-ready|keyboard-tab|agent-(guest|ask|decide|copy|attach)|workspace-tiling|status-panes|restart|connection|find|signout|screens-(sharing|open-ask|file-viewer)|1[0-8]-|2[0-689]-|[3-9][0-9]-|[^#]*lock)" >&2'
q_wired() { # gate.yml: the check on every event, with what it reads GitHub by and no more
  local job
  job="$(sed -n '/^  license-headers:$/,/^  [a-z]/p' "$1")"
  [ "$(sed -n '/^    permissions:$/,/^    [a-z]*:$/p' <<<"$job" | grep '^      ' | tr -d ' ' | paste -sd' ')" = "contents:read actions:read issues:read" ] &&
    [ "$(grep -A3 '(scripts/check-quarantine.sh)$' <<<"$job" | tail -n 3)" = "$(printf '        env:\n          GH_TOKEN: ${{ github.token }}\n        run: ./scripts/check-quarantine.sh')" ]
}
check "gate.yml: license-headers runs check-quarantine.sh, reading runs and issues" q_wired .github/workflows/gate.yml
sed 's#run: ./scripts/check-quarantine.sh#& --no-issue#' .github/workflows/gate.yml >"$Q/gate.yml"
check "gate.yml guard: the check without the issue is caught" not q_wired "$Q/gate.yml"
sed 's/^      issues: read/      issues: write/' .github/workflows/gate.yml >"$Q/gate.yml"
check "gate.yml guard: a token that can write is caught" not q_wired "$Q/gate.yml"
check "gate.sh: runs it on every change" grep -qE '^  scripts/check-quarantine\.sh >>' scripts/gate.sh
q_reviewed() { echo "$1" >"$Q/files"; bash "${2:-scripts/gate.sh}" --dry-run --files "$Q/files" | grep -xF "==> an independent review reads this change before it merges: $1" >/dev/null; }
sed "s/^\\(REVIEW_TOO='[^|]*|[^|]*\\)|.*/\\1'/" scripts/gate.sh >scripts/gate-mutant.sh
for f in quarantine.json web/tests-runtime/tests/lib/deal.mjs web/tests-runtime/tests/meta/held.test.mjs web/tests-runtime/tests/meta/held.config.ts; do
  check "gate.sh --dry-run: an independent review reads $f first" q_reviewed "$f"
  check "gate.sh --dry-run guard: $f, unread without the rule" eval 'q_reviewed web/dashboard/src/api/wire.ts scripts/gate-mutant.sh && ! q_reviewed "$f" scripts/gate-mutant.sh'
done
rm scripts/gate-mutant.sh
check "gate.sh --dry-run: an independent review reads the may list and its tagged tests first" q_reviewed scripts/quarantine-may.txt
echo quarantine.json >"$Q/files"
for t in fast queue; do
  check "ci-paths: the list alone waits for no suite ($t)" eval "[ \"\$(CI_TIER=$t bash scripts/ci-paths.sh --files '$Q/files' | grep '=true\$')\" = plan_ok=true ]"
done
check "ci-paths: the list is a change to tests" eval '[ "$(bash scripts/ci-paths.sh --classify "$Q/files")" = "tests quarantine.json" ]'
echo web/quarantine.json >"$Q/files"
check "ci-paths: another file of its name is not the list" eval 'bash scripts/ci-paths.sh --files "$Q/files" | grep -x full=true >/dev/null'
