#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# full.yml tests all of main and is where a security test that did not run
# would go unseen, so: main's push starts it, one run waits and none is
# cancelled, no job of it can be skipped, and what it runs at once is about half
# of the account's 60 runners. Each planted otherwise.
FY=/tmp/full-yml
rm -rf "$FY" && mkdir -p "$FY"
FY_CALLS="ci dashboard lock-net go runtime-e2e e2e bundle installer macos macos-installer"
fy_at_once() { # workflows directory: the Linux runners it takes at once, its suites' own verdicts not run
  for c in $FY_CALLS; do cat "$1/$c.yml"; done |
    awk '/^    runs-on: ubuntu/ {n++} /^      max-parallel: / {n += $2 - 1} /^    if: .*inputs\.called/ {n--} END {print n}'
}
fy_ok() { # workflows directory
  local f="$1/full.yml" c n uses
  [ "$(sed -n '/^on:$/,/^concurrency:$/p' "$f")" = 'on:
  push:
    branches: [main]
  schedule:
    - cron: "47 10 * * *"
  workflow_dispatch:

concurrency:' ] || { echo "full.yml: not main'"'"'s every push, a night'"'"'s and by hand" >&2; return 1; }
  grep -qxF '  group: full-${{ github.ref }}' "$f" && grep -qxF '  cancel-in-progress: false' "$f" || { echo "full.yml: not one run at a time, each to its end" >&2; return 1; }
  uses="$(sed -n 's#^    uses: ./.github/workflows/\(.*\)\.yml$#\1#p' "$f" | sort | paste -sd' ')"
  [ "$uses" = "$(tr ' ' '\n' <<<"$FY_CALLS" | sort | paste -sd' ')" ] || { echo "full.yml: calls $uses" >&2; return 1; }
  [ "$(grep -cE '^    (if|with|strategy|needs|continue-on-error):' "$f")" = 2 ] &&
    grep -qxF '    if: ${{ !cancelled() }}' "$f" &&
    grep -qxF "    needs: [$(sed -n '/^jobs:$/,$p' "$f" | sed -n 's/^  \([a-z0-9-]*\):$/\1/p' | grep -vx verdict | paste -sd, | sed 's/,/, /g')]" "$f" ||
    { echo "full.yml: a call that asks for less, or that the verdict does not wait for" >&2; return 1; }
  grep -qxF '        run: scripts/ci-full-green.sh --run "$RUN"' "$f" || { echo "full.yml: its verdict does not count the jobs" >&2; return 1; }
  for c in $FY_CALLS; do
    n="$(grep -E '^    if:|^ *continue-on-error:' "$1/$c.yml" |
      grep -vxF '    if: ${{ !cancelled() && !inputs.called }}' |
      grep -cvE "^    if: \\\$\{\{ !inputs\.only \|\| contains\(fromJSON\(inputs\.only\), '[^']+'\) \}\}\$")" || true
    [ "$n" = 0 ] || { echo "$c.yml: a job that can be skipped, or whose failure is let by" >&2; return 1; }
  done
  # Each job of go.yml asks for itself by its own name.
  [ "$(sed -n "s/^    if: .*(inputs\.only), '\(.*\)') }}\$/\1/p" "$1/go.yml")" = "$(sed -n 's/^    name: //p' "$1/go.yml" | grep -v ' verdict$')" ] || { echo "go.yml: a job that asks for another's name" >&2; return 1; }
  n="$(fy_at_once "$1")"
  [ "$n" -ge 20 ] && [ "$n" -le 34 ] || { echo "full.yml: $n Linux runners at once" >&2; return 1; }
}
check "full.yml: every suite on main's pushes, one run at a time, nothing to skip, about 30 runners" fy_ok .github/workflows
fy_plant() { # NAME FILE SED
  rm -rf "$FY/w" && cp -r .github/workflows "$FY/w" && sed -i "$3" "$FY/w/$2"
  check "full.yml plant: $1 fails" eval '! cmp -s ".github/workflows/'"$2"'" "$FY/w/'"$2"'" && ! fy_ok "$FY/w" 2>/dev/null'
}
fy_plant "main's push taken off" full.yml '/^  push:$/,+1d'
fy_plant "a push that leaves out paths" full.yml 's/^    branches: \[main\]$/&\n    paths-ignore: ["docs\/**"]/'
fy_plant "a run cancelled by the next" full.yml 's/cancel-in-progress: false/cancel-in-progress: true/'
fy_plant "a group for each commit, so many runs at once," full.yml 's/full-\${{ github.ref }}/full-${{ github.sha }}/'
fy_plant "a suite taken out" full.yml '/^  e2e:$/,+2d; s/ e2e,//'
fy_plant "a suite the verdict does not wait for" full.yml 's/ macos, macos-installer\]/ macos-installer]/'
fy_plant "a suite asked for some of its lanes" full.yml 's/^    uses: .*\/e2e.yml$/&\n    with: { lanes: "[]" }/'
fy_plant "a suite under a condition" full.yml 's/^    uses: .*\/e2e.yml$/&\n    if: false/'
fy_plant "the verdict without its count of the jobs" full.yml '/ci-full-green.sh --run/d'
fy_plant "a job of a suite under a condition" installer.yml '0,/^    runs-on:/s//    if: false\n&/'
fy_plant "a job of go.yml that asks for another's name" go.yml "0,/fromJSON(inputs.only), 'go')/s//fromJSON(inputs.only), 'go (harness tests)')/"
fy_plant "a failure let by" e2e.yml '0,/^    timeout-minutes:/s//    continue-on-error: true\n&/'
fy_plant "no limit on the e2e lanes at once" e2e.yml 's/max-parallel: 10/max-parallel: 20/'
rm -rf "$FY"

# scripts/main-open.sh: whether main takes another change. In a repository of
# its own: G, green; then a merge a minute old, or older than three hours.
MOP=/tmp/main-open
rm -rf "$MOP" && mkdir -p "$MOP/bin"
cat >"$MOP/bin/gh" <<'EOF2'
#!/usr/bin/env bash
set -o pipefail
[ "$1" = api ] || exit 1
[ "$2" != --paginate ] || shift
case "$2" in
  repos/o/r/actions/workflows/full.yml/runs\?branch=main\&*) # as GitHub does, only the ended ones where it is asked for those
    if [[ "$2" == *"&status=completed&"* ]]; then jq '.workflow_runs |= map(select(.status == "completed"))' "$MOP/runs"; else cat "$MOP/runs"; fi | jq -r "$4" ;;
  repos/o/r/actions/runs/*/attempts/*/jobs\?filter=latest\&*) r="${2#*/runs/}" r="${r%%/jobs*}" && jq -r "$4" "$MOP/jobs.${r/\/attempts\//.}" ;;
  repos/o/r/issues/9/labels) jq -r "$4" "$MOP/labels" ;;
  *) exit 1 ;;
esac
EOF2
chmod +x "$MOP/bin/gh"
export MOP
mop_git() { GIT_COMMITTER_DATE="@${AT:-1800000000} +0000" /usr/bin/git -C "$MOP/w" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@"; }
/usr/bin/git init -q --bare "$MOP/origin" && /usr/bin/git init -q -b main "$MOP/w"
mkdir -p "$MOP/w/scripts/lib" && cp scripts/main-open.sh "$MOP/w/scripts/"
sed 's/sleep \$((i \* 5))/:/' scripts/lib/gh-retry.sh >"$MOP/w/scripts/lib/gh-retry.sh"
mop_git add -A && mop_git commit -qm first && mop_git remote add origin "$MOP/origin"
MOP_G="$(mop_git rev-parse HEAD)"
AT=1800000060 mop_git commit -q --allow-empty -m "Merge pull request #8 from o/x" && mop_git push -q origin main
MOP_H="$(mop_git rev-parse HEAD)"
AT=1800000070 mop_git commit -q --allow-empty -m "Merge pull request #9 from o/y"
mop_runs() { # "id conclusion sha [a jq edit]" ...
  local r id c s e out=()
  for r in "$@"; do
    read -r id c s e <<<"$r"
    out+=("$(jq -nc --argjson id "$id" --arg c "$c" --arg s "$s" '{id: $id, status: "completed", conclusion: $c, head_sha: $s, run_attempt: 1, event: "push", head_branch: "main",
      head_repository: {full_name: "o/r"}, html_url: "https://x/\($id)"}'" | ${e:-.}")")
  done
  printf '%s\n' "${out[@]}" | jq -s '{workflow_runs: .}' >"$MOP/runs"
  echo "${LABELS:-[]}" >"$MOP/labels"
}
mop() { (cd "$MOP/w" && PATH="$MOP/bin:/usr/bin:$PATH" REPO=o/r GITHUB_ACTIONS= MAIN_OPEN_NOW="${NOW:-1800000120}" bash "${MOP_SH:-scripts/main-open.sh}" "$@") >"$MOP/out" 2>&1; }
mop_shut() { local rc=0; mop 9 || rc=$?; [ "$rc" = 1 ] && grep -qF -- "main is shut: $1" "$MOP/out" && grep -q "gh pr revert .*fixes-main" "$MOP/out"; }
mop_without() { # a sed that takes the rule out: then it is open
  sed "$1" scripts/main-open.sh >"$MOP/w/scripts/mutant.sh" && ! cmp -s scripts/main-open.sh "$MOP/w/scripts/mutant.sh" && MOP_SH=scripts/mutant.sh mop 9
}
# What GitHub answered for the jobs of run 52912167751, which a newer one replaced
# while it waited, and of 52961152795, one job of which hit its time limit (cut to
# what is read).
MOP_REPLACED='{"total_count":0,"jobs":[]}'
MOP_CUT='{"total_count":3,"jobs":[
  {"id":163974043380,"name":"e2e / e2e (firefox:1/3 webkit:1/3)","conclusion":"cancelled","steps":[{"name":"Checkout","conclusion":"success"},{"name":"Run the end-to-end harness (scripts/e2e.sh, these lanes)","conclusion":"cancelled"}]},
  {"id":164015987516,"name":"e2e / e2e verdict","conclusion":"skipped","steps":[]},
  {"id":164022274430,"name":"full verdict","conclusion":"failure","steps":[{"name":"Every suite passed","conclusion":"failure"}]}]}'
mop_jobs() { # RUN/ATTEMPT, then "conclusion name" ...: its jobs that ran, a green one and full.yml's verdict among them
  local c n f="$MOP/jobs.${1/\//.}"
  { printf 'success\tstatic / license-headers\nfailure\tfull verdict\n'; for c in "${@:2}"; do printf '%s\t%s\n' "${c%% *}" "${c#* }"; done; } |
    jq -Rnc '{jobs: [inputs | split("\t") | {name: .[1], conclusion: .[0], steps: [{}]}]}' >"$f"
}
MOP_A="e2e / e2e (cut)" MOP_B="go / go"
mop_runs "7 success $MOP_G"
check "main open: its newest full run green, the merge after it a minute old" mop 9
check "main open: the queue's own entry, told by its commit" mop
check "main open: a commit that is no entry is a usage error" eval 'mop_git switch -q --detach "$MOP_G"; mop; rc=$?; mop_git switch -q main; [ "$rc" = 2 ]'

# Red once, it stays open; a job red on the second try shuts it.
for c in failure timed_out; do
  mop_runs "8 $c $MOP_H" "7 success $MOP_G"; mop_jobs 8/1 "$c $MOP_A"
  check "main open: a first red ($c): its jobs are to run again" eval 'mop 9 && grep -qF "red once, and not yet again: $MOP_A" "$MOP/out"'
done
mop_runs "8 failure $MOP_H .run_attempt=2|.status=\"in_progress\"|.conclusion=null" "7 success $MOP_G"
check "main open: ... while they do" mop 9
mop_runs "8 success $MOP_H .run_attempt=2" "7 success $MOP_G"
check "main open: ... and green the second time" mop 9
mop_runs "8 failure $MOP_H .run_attempt=2" "7 success $MOP_G"; mop_jobs 8/2 "failure $MOP_A"
check "main shut: the same job red on the second try" mop_shut "red twice in a row: $MOP_A"
check "main shut plant: ... and open without the rule" mop_without '/^    \[ -z "\$twice" \]/d'
mop_runs "8 failure $MOP_H .run_attempt=3|.status=\"queued\"|.conclusion=null" "7 success $MOP_G"
check "main shut: ... a third one going changes nothing" mop_shut "red twice in a row: $MOP_A"
mop_runs "8 success $MOP_H .run_attempt=3"
check "main shut: green only on a third attempt" mop_shut "its newest green full run is green only on attempt 3"
check "main shut plant: ... and open without the rule" mop_without '/^\[ "\$attempts" -le 2 \]/d'
# The second try may be the next merge's run.
mop_runs "9 failure $MOP_H" "8 failure $MOP_G" "7 success $MOP_G"; mop_jobs 9/1 "failure $MOP_A" "timed_out $MOP_B"
check "main shut: the same job red in the run after it, among others" mop_shut "red twice in a row: $MOP_A"
mop_runs "9 failure $MOP_H" "8 cancelled $MOP_G .run_attempt=2" "7 success $MOP_G"; echo "$MOP_REPLACED" >"$MOP/jobs.8.2"
check "main shut: ... whose own second attempt a newer run replaced" mop_shut "red twice in a row: $MOP_A"
mop_jobs 9/1 "failure $MOP_B"; mop_runs "9 failure $MOP_H" "8 failure $MOP_G" "7 success $MOP_G"
check "main open: another job red in the run after it: each is a first red" mop 9
mop_jobs 9/1 "failure $MOP_A"; mop_runs "9 failure $MOP_H" "8 success $MOP_G"
check "main open: a green run between two reds of one job" mop 9
mop_runs "9 failure $MOP_H .status=\"in_progress\"|.conclusion=null" "8 failure $MOP_H" "7 success $MOP_G"; mop_jobs 8/1 "failure $MOP_A"
check "main open: a first attempt still running says nothing yet" mop 9
mop_runs "8 startup_failure $MOP_H" "7 success $MOP_G"; echo "$MOP_REPLACED" >"$MOP/jobs.8.1"
check "main shut: a run that never started has no job to try again" mop_shut "its full run ended startup_failure"
mop_runs "8 failure $MOP_H" "7 success $MOP_G"; mop_jobs 8/1
check "main shut: ... nor has one that names none" mop_shut "its full run ended failure"
rm "$MOP/jobs.8.1"
check "main shut: a red run's jobs cannot be read" mop_shut "the jobs of its full run 8 could not be read"

mop_runs "9 cancelled $MOP_H" "8 cancelled $MOP_H" "7 success $MOP_G"
echo "$MOP_REPLACED" | tee "$MOP/jobs.8.1" >"$MOP/jobs.9.1"
check "main open: runs that a newer one replaced say nothing" mop 9
echo "$MOP_CUT" | tee "$MOP/jobs.8.1" >"$MOP/jobs.9.1"
check "main shut: a job that hit its time limit in both" mop_shut "red twice in a row: e2e / e2e (firefox:1/3 webkit:1/3)"
check "... with the way on" grep -qF "what fails twice is no flake" "$MOP/out"
echo "$MOP_REPLACED" >"$MOP/jobs.9.1"; mop_runs "9 cancelled $MOP_H" "8 cancelled $MOP_H" "7 success $MOP_G"
check "main open: ... in one, under a replaced one" eval 'mop 9 && grep -q "red once" "$MOP/out"'

mop_runs "7 success $MOP_G"
check "main shut: a merge over three hours old, no green full run at or after it" eval 'NOW=1800010861 mop_shut "${MOP_H:0:7}"'
NOW=1800010861 check "main shut plant: ... and open without the rule" mop_without '/^  \[ "\$age" -le "\$MAX_AGE" \]/d'
check "main open: ... at three hours it is still" eval 'NOW=1800010860 mop 9'
mop_runs "8 failure $MOP_H" "7 success $MOP_G"; mop_jobs 8/1 "failure $MOP_A"
check "main shut: ... red once in between too: a first red does not stop that clock" eval 'NOW=1800010861 mop_shut "${MOP_H:0:7}" && NOW=1800010860 mop 9'
mop_runs "8 success $MOP_H"
check "main open: however old, once a green run covers it" eval 'NOW=1900000000 mop 9'
mop_runs "8 failure $MOP_H"
check "main shut: no green run to be seen" mop_shut "no full run of it has ended green"
for e in '.event="pull_request"' '.head_branch="x"' '.head_repository.full_name="x/r"'; do
  mop_runs "8 success $MOP_H $e"
  check "main shut: a green run that is not main's own ($e)" mop_shut "no full run of it has ended green"
done
mop_runs "8 success $(printf 'e%.0s' {1..40})"
check "main shut: a green run of a commit not on it" mop_shut "its newest green full run was of"
mop_runs "8 success $MOP_H"; rm "$MOP/runs"
check "main shut: its runs cannot be read" mop_shut "the runs of full.yml could not be read"
MOP_RED=("8 failure $MOP_H .run_attempt=2" "7 success $MOP_G"); mop_jobs 8/2 "failure $MOP_A"
LABELS='[{"name": "docs"}]' mop_runs "${MOP_RED[@]}"
check "main shut: ... to a pull request with another label too" mop_shut "red twice in a row"
LABELS='[{"name": "fixes-main"}]' mop_runs "${MOP_RED[@]}"
check "main shut: the pull request labelled fixes-main goes on, and it says so" eval 'mop 9 && grep -q "Pull request 9 is labelled fixes-main" "$MOP/out"'
mop_runs "${MOP_RED[@]}"; rm "$MOP/labels"
check "main shut: labels that cannot be read let nothing by" mop_shut "red twice in a row"
# The queue asks for each entry, so nothing lands past a red main that
# scripts/queue.sh did not queue.
mop_asked() { sed -n '/^  static:$/,/^  build:$/p' "$1" | grep -B6 -E '^        run: .*scripts/main-open\.sh$' | grep -xF "        if: github.event_name == 'merge_group'" >/dev/null; }
check "main shut: the queue's own run asks main-open.sh" mop_asked .github/workflows/gate.yml
sed '/scripts\/main-open\.sh$/d' .github/workflows/gate.yml >"$MOP/gate.yml"
check "main shut plant: ... a gate.yml that does not is caught" not mop_asked "$MOP/gate.yml"
rm -rf "$MOP"
