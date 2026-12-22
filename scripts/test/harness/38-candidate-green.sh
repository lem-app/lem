#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 16-
# Sourced by scripts/test/harness-test.sh; not run alone.

# A release candidate's release check passes on the merge queue's run of the
# tagged commit, before main's runs finish (scripts/ci-full-green.sh with a
# tag, the real scripts/ci-reuse.sh --candidate behind it). Each false
# evidence is planted and refused, then the control that refuses it is taken
# out and the same scenario passes: each test fails without its control.
#
# The base: the queue pushed S (tree T) to main from B; gate.yml run 201 is
# the queue's, on S, every suite green, T recorded; main contains S; each of
# main's workflows has a push run on S, still going.
declare -F not >/dev/null || not() { ! "$@"; }
CG=/tmp/cg
CGF="$CG/fix"
mkdir -p "$CG/bin"
cat >"$CG/bin/gh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = api ] || exit 1
f="$CGF/$(printf '%s' "${!#}" | tr '/?&=' '____')"
[ -f "$f" ] && exec cat "$f"
echo "gh: Not Found (HTTP 404): ${!#}" >&2
exit 1
EOF
chmod +x "$CG/bin/gh"
export CGF
CG_R=lem-app/lem
CG_S=a111111111111111111111111111111111111111
CG_T=a222222222222222222222222222222222222222
CG_B=a333333333333333333333333333333333333333
CG_O=a444444444444444444444444444444444444444
CG_BR="gh-readonly-queue/main/pr-9-$CG_B"
CG_TAG=v0.2.0-rc.3
cgp() { printf '%s' "$1" | tr '/?&=' '____'; }
cgx() { printf '%s\n' "$2" >"$CGF/$(cgp "$1")"; }
cgdrop() { rm -f -- "$CGF/$(cgp "$1")"; }
CG_ACT="repos/$CG_R/activity?ref=refs/heads/main&activity_type=merge_queue_merge&per_page=100"
CG_GATE_RUNS="repos/$CG_R/actions/workflows/gate.yml/runs?head_sha=$CG_S&per_page=100"
CG_JOBS="repos/$CG_R/actions/runs/201/jobs?filter=latest&per_page=100"
CG_MAIN_RUNS="repos/$CG_R/actions/runs?head_sha=$CG_S&per_page=100"
cg_push() { # [type] [after]
  cgx "$CG_ACT" "[{\"before\":\"$CG_B\",\"after\":\"${2:-$CG_S}\",\"ref\":\"refs/heads/main\",\"activity_type\":\"${1:-merge_queue_merge}\"}]"
}
cg_run() { # [event] [head repo] [status] [path] [head branch]
  cgx "$CG_GATE_RUNS" "{\"workflow_runs\":[{\"id\":201,\"path\":\"${4:-.github/workflows/gate.yml}\",\"event\":\"${1:-merge_group}\",\"head_sha\":\"$CG_S\",\"head_branch\":\"${5:-$CG_BR}\",\"head_repository\":{\"full_name\":\"${2:-$CG_R}\"},\"status\":\"${3:-completed}\",\"created_at\":\"2026-12-16T00:00:00Z\"}]}"
}
cg_concl() { # the queue run's conclusion
  cgx "repos/$CG_R/actions/runs/201" "{\"id\":201,\"conclusion\":\"$1\",\"referenced_workflows\":[{\"path\":\"$CG_R/.github/workflows/go.yml@$CG_S\",\"ref\":\"refs/heads/$CG_BR\",\"sha\":\"$CG_S\"}]}"
}
# The job names of a real queue run that ran every suite; the called
# workflows' reuse jobs skipped, as they are in the queue.
CG_JOBLIST='plan;license-headers;dashboard;gate;runtime (chromium 1/8);runtime (chromium 2/8);runtime (chromium 3/8);runtime (chromium 4/8);runtime (chromium 5/8);runtime (chromium 6/8);runtime (chromium 7/8);runtime (chromium 8/8);runtime-full / runtime-e2e (webkit 1/6);runtime-full / runtime-e2e verdict;e2e / e2e (chromium:1/6);e2e / e2e (cut);e2e / e2e verdict;go-full / go;go-full / go -race (engine, installer);go-full / go verdict;bundle / bundle (part 1);bundle / bundle verdict;installer / installer (debian12);installer / installer verdict;macos / darwin unit tests (macos-15 arm64);macos-installer / macos-installer verdict;e2e (smoke);go (gate);harness tests'
CG_SKIPPED=';e2e (smoke);go (gate);harness tests;'
cg_jobs() {
  local j c
  {
    IFS=';' read -ra all <<<"$CG_JOBLIST"
    for j in "${all[@]}"; do
      c=success
      [[ "$CG_SKIPPED" != *";$j;"* ]] || c=skipped
      jq -n --arg n "$j" --arg c "$c" '{name: $n, conclusion: $c}'
    done
    for j in go-full bundle installer macos macos-installer runtime-full; do jq -n --arg n "$j / reuse" '{name: $n, conclusion: "skipped"}'; done
  } | jq -s '{jobs: .}' >"$CGF/$(cgp "$CG_JOBS")"
}
cg_set() { # job, conclusion: in the queue run
  local f="$CGF/$(cgp "$CG_JOBS")"
  jq -c --arg n "$1" --arg c "$2" '.jobs |= (if any(.name == $n) then map(if .name == $n then .conclusion = $c else . end) else . + [{name: $n, conclusion: $c}] end)' "$f" >"$f.x" && mv "$f.x" "$f"
}
CG_WFS="runtime-e2e.yml e2e.yml go.yml bundle.yml installer.yml macos.yml macos-installer.yml dashboard.yml ci.yml"
cg_main() { # [status] [conclusion] [workflow it applies to, else all]: main's push runs on S
  local i=0 wf rows=() st cc
  for wf in $CG_WFS; do
    i=$((i + 1))
    st=in_progress cc=null
    if [ -z "${3:-}" ] || [ "$3" = "$wf" ]; then st="${1:-in_progress}" cc="${2:-null}"; fi
    [ "$cc" = null ] || cc="\"$cc\""
    rows+=("{\"path\":\".github/workflows/$wf\",\"id\":$((600 + i)),\"event\":\"push\",\"status\":\"$st\",\"conclusion\":$cc,\"created_at\":\"2026-12-16T00:10:00Z\"}")
  done
  cgx "$CG_MAIN_RUNS" "{\"workflow_runs\":[$(IFS=,; echo "${rows[*]}")]}"
  # Each run's jobs: one still going.
  for i in $(seq 601 $((600 + i))); do cgx "repos/$CG_R/actions/runs/$i/jobs?filter=latest&per_page=100" '{"jobs":[{"name":"a job","conclusion":null}]}'; done
}
cg_base() {
  rm -rf "$CGF" && mkdir -p "$CGF"
  cgx "repos/$CG_R/git/commits/$CG_S" "{\"sha\":\"$CG_S\",\"tree\":{\"sha\":\"$CG_T\"}}"
  cg_push
  cgx "repos/$CG_R/compare/$CG_B...$CG_S" '{"status":"ahead","files":[{"filename":"internal/engine/x.go"}]}'
  cg_run
  cg_concl success
  cg_jobs
  cgx "repos/$CG_R/actions/runs/201/artifacts?per_page=100" "{\"artifacts\":[{\"name\":\"gate-tested-tree-$CG_T\"}]}"
  cgx "repos/$CG_R/compare/main...$CG_S" '{"status":"identical"}'
  cg_main
}
CG_FG=scripts/ci-full-green.sh
CG_REUSE=scripts/ci-reuse.sh
# A stub for ci-reuse.sh where the proof is not what a case is about: the
# real one runs once a suite, nine times a check, and costs the suite time.
printf '#!/usr/bin/env bash\necho proven=true\necho reason=stub\n' >"$CG/reuse-stub.sh"
cand() { # [tag]: the release check passes, the real proof behind it
  PATH="$CG/bin:$PATH" REPO="$CG_R" REUSE="$CG_REUSE" bash "$CG_FG" "$CG_S" "${1-$CG_TAG}" >/dev/null 2>&1
}
fg() { # [tag]: the release check passes, every suite proven in the queue
  PATH="$CG/bin:$PATH" REPO="$CG_R" REUSE="$CG/reuse-stub.sh" bash "$CG_FG" "$CG_S" "${1-$CG_TAG}" >/dev/null 2>&1
}
proof() { # suite: ci-reuse.sh --candidate proves it
  PATH="$CG/bin:$PATH" REPO="$CG_R" bash "$CG_REUSE" --candidate "$1" "$CG_S" 2>/dev/null | grep -x 'proven=true' >/dev/null
}
cg_without() { # check name in ci-reuse.sh, suite: the scenario set up now is proven once it is taken out
  grep -q "# check:$1\$" scripts/ci-reuse.sh || return 1
  sed -E "s/^([[:space:]]*).*# check:$1\$/\1: # check:$1 (taken out)/" scripts/ci-reuse.sh >"$CG/reuse-mutant.sh"
  ! cmp -s scripts/ci-reuse.sh "$CG/reuse-mutant.sh" && CG_REUSE="$CG/reuse-mutant.sh" proof "$2"
}
cg_fg_without() { # sed script on ci-full-green.sh, [tag]: the scenario set up now passes on that copy
  sed -E "$1" scripts/ci-full-green.sh >"$CG/fg-mutant.sh"
  ! cmp -s scripts/ci-full-green.sh "$CG/fg-mutant.sh" && CG_FG="$CG/fg-mutant.sh" fg "${2-$CG_TAG}"
}
refused() { # name, check in ci-reuse.sh, suite, then the setup: not proven, and proven with that check out
  local name="$1" chk="$2" suite="$3"
  shift 3
  cg_base
  "$@"
  check "candidate: $name: not proven" not proof "$suite"
  check "candidate: ... and with check:$chk taken out it would be" cg_without "$chk" "$suite"
}

# End to end, with the real proof.
cg_base
check "candidate: the queue's run of this very commit green, main's runs still going: passes" cand
check "candidate: ... the same with a stable tag: refused (main's runs decide)" not cand v0.2.0
cg_run pull_request
check "candidate: the newest gate.yml run on the commit is a pull request's: refused" not cand
cg_base
cg_set dashboard skipped
cg_main completed success dashboard.yml
for f in latest all; do cgx "repos/$CG_R/actions/runs/608/jobs?filter=$f&per_page=100" '{"jobs":[{"name":"dashboard","conclusion":"success"}]}'; done
check "candidate: the queue skipped the dashboard, main's dashboard.yml run green: passes" cand
check "candidate: ... the same with a stable tag: refused (the other suites' main runs still going)" not cand v0.2.0

# The tag's form.
cg_base
check "candidate: the base passes with every suite proven" fg
for t in v0.2.0 v0.2.0-rc3 v0.2.0-rc.03 v0.2.0-rc.0 v0.2.0-rc.3x V0.2.0-rc.3 v0.2.0-RC.3 v0.2.0-rc.3+1 v0.2.0-rc.3.1 refs/tags/v0.2.0-rc.3 'v0.2.0-rc.3 ' $'v0.2.0-rc.3\nx' v02.0-rc.3 v0.2-rc.3 ''; do
  check "candidate: a tag not exactly vX.Y.Z-rc.N ('${t//$'\n'/\\n}') gets main's rule: refused" not fg "$t"
done
check "candidate: ... and with the tag's form not checked, a stable tag would pass" cg_fg_without 's/^\[\[ "\$TAG" =~ .*&& candidate=1$/candidate=1/' v0.2.0

# The queue's run, read by ci-reuse.sh --candidate.
pr_run() { cg_run pull_request; }
refused "the newest gate.yml run on the commit is a pull request's" merge-group e2e pr_run
dispatch_run() { cg_run workflow_dispatch; }
refused "the newest gate.yml run on the commit is one by hand" merge-group e2e dispatch_run
fork_run() { cg_run merge_group octo/lem; }
refused "the queue run's head repository is a fork" same-repo e2e fork_run
cancelled() { cg_concl cancelled; }
refused "the queue's run was cancelled" success e2e cancelled
failed() { cg_concl failure; }
refused "the queue's run failed" success e2e failed
running() { cg_run merge_group "$CG_R" in_progress; }
refused "the queue's run is still going" running e2e running
queued() { cg_run merge_group "$CG_R" queued; }
refused "the queue's run is queued" running e2e queued
e2e_skipped() { cg_set 'e2e / e2e verdict' skipped; }
refused "the queue skipped the e2e suite (the plan did not ask for it)" suite e2e e2e_skipped
dash_skipped() { cg_set dashboard skipped; }
refused "the queue skipped the dashboard check" suite dashboard dash_skipped
reused() { cg_set 'go-full / reuse / tested on its pull request? (go)' success; cg_set 'go-full / go' skipped; cg_set 'go-full / go -race (engine, installer)' skipped; }
refused "the queue's go suite took a reuse job's word and ran nothing" not-reused go reused
outside() { cg_push pr_merge; }
refused "the commit came to main outside the queue" queue-push e2e outside
ci_change() { cgx "repos/$CG_R/compare/$CG_B...$CG_S" '{"status":"ahead","files":[{"filename":".github/workflows/gate.yml"}]}'; }
refused "the queue's push changed CI itself (its gate.yml judged its own change)" not-ci e2e ci_change
cg_base
cg_push merge_queue_merge "$CG_O"
check "candidate: no queue push of this commit to main (main never pointed at it): not proven" not proof e2e
cg_base
cg_run merge_group "$CG_R" completed .github/workflows/gate-copy.yml
check "candidate: the only run on the commit is another workflow (named Gate too): not proven" not proof e2e
# The path filter is no `# check:` line: it is taken out by hand.
sed 's/select(.path == ".github\/workflows\/gate.yml" and /select(/' scripts/ci-reuse.sh >"$CG/reuse-mutant.sh"
path_mutant() { ! cmp -s scripts/ci-reuse.sh "$CG/reuse-mutant.sh" && CG_REUSE="$CG/reuse-mutant.sh" proof e2e; }
check "candidate: ... and without the workflow's path filter it would be" path_mutant
for p in "$CG_ACT" "$CG_JOBS" "repos/$CG_R/actions/runs/201" "$CG_GATE_RUNS" "repos/$CG_R/actions/runs/201/artifacts?per_page=100"; do
  cg_base
  cgdrop "$p"
  check "candidate: the API unreadable ($p): not proven" not proof e2e
done
cg_base
for s in runtime e2e go bundle installer macos macos_installer dashboard license-headers; do
  check "candidate: ci-reuse.sh --candidate proves $s on the queue's run" proof "$s"
done
# Main's own reuse never takes the queue's run of a never-reused suite: only
# --candidate names them. (e2e is main's too, every lane: 48-main-only.sh.)
cg_usage() { PATH="$CG/bin:$PATH" REPO="$CG_R" bash scripts/ci-reuse.sh "$@" >/dev/null 2>&1; [ $? = 2 ]; }
for s in dashboard license-headers; do
  check "candidate: ci-reuse.sh without --candidate: $s is a usage error" cg_usage "$s" "$CG_S"
done
check "candidate: ci-reuse.sh --candidate with no suite is a usage error" cg_usage --candidate "$CG_S"

# Main: the commit on it, and its own runs of the commit.
cg_base
cgx "repos/$CG_R/compare/main...$CG_S" '{"status":"diverged"}'
check "candidate: a tag on a commit main does not contain: refused" not fg
check "candidate: ... and without that check it would pass" cg_fg_without 's/^case "\$st" in identical \| behind\) ;;.*$/:/'
cgx "repos/$CG_R/compare/main...$CG_S" '{"status":"ahead"}'
check "candidate: a commit ahead of main (pushed, never merged): refused" not fg
cg_base
cg_main completed failure e2e.yml
check "candidate: main's e2e.yml run on the commit already failed: refused" not fg
check "candidate: ... and without that check it would pass" cg_fg_without 's/^    if \[ -n "\$red" \]; then$/    if false; then/'
cg_base
cg_main completed cancelled go.yml
check "candidate: main's go.yml run on the commit cancelled: refused" not fg
cg_base
cgx "repos/$CG_R/actions/runs/602/jobs?filter=latest&per_page=100" '{"jobs":[{"name":"e2e (firefox:1/3 webkit:1/3)","conclusion":"failure"},{"name":"e2e (cut)","conclusion":null}]}'
check "candidate: main's e2e.yml run still going, one of its jobs failed: refused" not fg
check "candidate: ... and without that check it would pass" cg_fg_without 's/^.*# red-while-running$/:/'
cg_base
cgdrop "repos/$CG_R/actions/runs/602/jobs?filter=latest&per_page=100"
check "candidate: the jobs of main's e2e.yml run unreadable: refused" not fg
for body in '' '{"total_count":0}' '{"jobs":null}'; do
  cg_base
  cgx "repos/$CG_R/actions/runs/602/jobs?filter=latest&per_page=100" "$body"
  check "candidate: the jobs of main's e2e.yml run answered with no jobs list ('$body'): refused" not fg
done
# A merge whose message skips CI starts none of main's runs; the queue's run
# of it stands.
cg_base
cgx "$CG_MAIN_RUNS" '{"workflow_runs":[]}'
check "candidate: main has no run of the commit (a [skip ci] merge): refused" not fg
check "candidate: ... and without that check it would pass" cg_fg_without 's/^    if ! awk .*\$6 == "push".*$/    if false; then/; s/^if \[ "\$candidate" = 1 \] && \[ -z "\$runs" \]; then$/if false; then/'
cg_base
f="$CGF/$(cgp "$CG_MAIN_RUNS")"
jq -c '.workflow_runs |= map(select(.path != ".github/workflows/e2e.yml"))' "$f" >"$f.x" && mv "$f.x" "$f"
check "candidate: main has no e2e.yml run of the commit: refused" not fg
jq -c '.workflow_runs += [{"path":".github/workflows/e2e.yml","id":690,"event":"schedule","status":"in_progress","conclusion":null,"created_at":"2026-12-16T01:00:00Z"}]' "$f" >"$f.x" && mv "$f.x" "$f"
cgx "repos/$CG_R/actions/runs/690/jobs?filter=latest&per_page=100" '{"jobs":[{"name":"a job","conclusion":null}]}'
check "candidate: ... only a scheduled e2e.yml run: refused (main's push starts the runs)" not fg
cg_base
cgdrop "$CG_MAIN_RUNS"
check "candidate: main's run list unreadable: refused" not fg
