#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 13-
# Sourced by scripts/test/harness-test.sh; not run alone.

# A fake gh answers each API path (its last argument) from a file; a missing
# one is an API error. --paginate's pages are JSON documents one after
# another in the file. The base scenario: the merge queue pushed commit S
# (tree T) to main, from B (GitHub's activity record, merge_queue_merge);
# B...S changes no CI path; gate.yml run 101 has event merge_group, head S
# on the queue branch gh-readonly-queue/main/pr-7-B, its referenced
# workflows at that branch and S (the shape of a real queue run's record),
# ran every full-tier suite (the job names of a real full run) and
# recorded T.
CR=/tmp/cr
CRF="$CR/fix"
mkdir -p "$CR/bin"
cat >"$CR/bin/gh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = api ] || exit 1
f="$CRF/$(printf '%s' "${!#}" | tr '/?&=' '____')"
[ -f "$f" ] && exec cat "$f"
echo "gh: Not Found (HTTP 404): ${!#}" >&2
exit 1
EOF
chmod +x "$CR/bin/gh"
export CRF
CR_REPO=lem-app/lem
CR_SHA=1111111111111111111111111111111111111111
CR_TREE=2222222222222222222222222222222222222222
CR_B=3333333333333333333333333333333333333333
CR_OTHER=4444444444444444444444444444444444444444
CR_P=5555555555555555555555555555555555555555
CR_X=7777777777777777777777777777777777777777
CR_BRANCH="gh-readonly-queue/main/pr-7-$CR_B"
CR_ACT="repos/$CR_REPO/activity?ref=refs/heads/main&activity_type=merge_queue_merge&per_page=100"
fxp() { printf '%s' "$1" | tr '/?&=' '____'; }
fx() { printf '%s\n' "$2" >"$CRF/$(fxp "$1")"; }
fxdrop() { rm -f -- "/tmp/cr/fix/$(fxp "$1")"; } # that API path an error from now on
cr_push() { # [activity type] [ref] [after] [before]: one activity entry
  printf '{"before":"%s","after":"%s","ref":"%s","activity_type":"%s"}' "${4-$CR_B}" "${3:-$CR_SHA}" "${2:-refs/heads/main}" "${1:-merge_queue_merge}"
}
cr_activity() { fx "$CR_ACT" "[$(IFS=,; echo "$*")]"; }
cr_files() { # status, then files: the diff of everything the push brought (B...S)
  local st="$1"
  shift
  fx "repos/$CR_REPO/compare/$CR_B...$CR_SHA" "{\"status\":\"$st\",\"files\":[$(for f in "$@"; do printf '{"filename":"%s"},' "$f"; done | sed 's/,$//')]}"
}
cr_run() { # id [event] [head branch] [head repo] [status] [head sha] [path]
  printf '{"id":%s,"path":"%s","event":"%s","head_sha":"%s","head_branch":"%s","head_repository":{"full_name":"%s"},"status":"%s","created_at":"2026-12-09T00:0%s:00Z"}' \
    "$1" "${7:-.github/workflows/gate.yml}" "${2:-merge_group}" "${6:-$CR_SHA}" "${3:-$CR_BRANCH}" "${4:-$CR_REPO}" "${5:-completed}" "$(($1 % 10))"
}
cr_runs() { fx "repos/$CR_REPO/actions/workflows/gate.yml/runs?head_sha=$CR_SHA&per_page=100" "{\"workflow_runs\":[$(IFS=,; echo "$*")]}"; }
cr_refs() { # id conclusion, then "ref sha" pairs: the run object with its referenced_workflows
  local id="$1" c="$2" w=() e
  shift 2
  for e in "$@"; do w+=("{\"path\":\"lem-app/lem/.github/workflows/go.yml@${e#* }\",\"ref\":\"${e%% *}\",\"sha\":\"${e#* }\"}"); done
  fx "repos/$CR_REPO/actions/runs/$id" "{\"id\":$id,\"conclusion\":\"$c\",\"referenced_workflows\":[$(IFS=,; echo "${w[*]}")]}"
}
cr_tree() { fx "repos/$CR_REPO/actions/runs/$1/artifacts?per_page=100" "{\"artifacts\":[$(for t in "${@:2}"; do printf '{"name":"gate-tested-tree-%s"},' "$t"; done | sed 's/,$//')]}"; }
CR_FULL='plan;license-headers;go (gate);gate;runtime (chromium 1/8);runtime (chromium 2/8);runtime (chromium 3/8);runtime (chromium 4/8);runtime (chromium 5/8);runtime (chromium 6/8);runtime (chromium 7/8);runtime (chromium 8/8);runtime-full / runtime-e2e (webkit 1/6);runtime-full / runtime-e2e (webkit 2/6);runtime-full / runtime-e2e (webkit 3/6);runtime-full / runtime-e2e (webkit 4/6);runtime-full / runtime-e2e (webkit 5/6);runtime-full / runtime-e2e (webkit 6/6);runtime-full / runtime-e2e (firefox 1/4);runtime-full / runtime-e2e (firefox 2/4);runtime-full / runtime-e2e (firefox 3/4);runtime-full / runtime-e2e (firefox 4/4);go-full / go;go-full / go -race (control plane, protocol);go-full / go -race (engine, installer);go-full / go (harness tests);bundle / bundle (part 1);bundle / bundle (part 2);bundle / bundle (part 3);bundle / bundle (part 4);bundle / bundle (part 5);installer / installer (debian12);installer / installer (ubuntu2204);installer / installer (alma9);installer / release pipeline;runtime-full / runtime-e2e verdict;go-full / go verdict;bundle / bundle verdict;installer / installer verdict;macos-installer / macos-installer verdict;macos / darwin unit tests (macos-15 arm64);macos-installer / test releases with the darwin tarball (ubuntu);macos-installer / install, both LaunchAgents, uninstall (macos-15 arm64);'"macos-installer / curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify's steps)"
CR_GATEONLY='plan;license-headers;go (gate);gate;runtime (chromium 1/8);runtime (chromium 2/8);runtime (chromium 3/8);runtime (chromium 4/8);runtime (chromium 5/8);runtime (chromium 6/8);runtime (chromium 7/8);runtime (chromium 8/8)'
cr_jobs() { # id, the green job names joined by ';' (the others skipped), [all job names]
  # One jq for them all: some hundreds of these lists are made here.
  fx "repos/$CR_REPO/actions/runs/$1/jobs?filter=latest&per_page=100" "$(
    jq -n --arg all "${3:-$CR_FULL}" --arg green "$2" '($green | split(";")) as $g |
      {jobs: [$all | split(";")[] | . as $n | {name: $n, conclusion: (if ($g | index($n)) != null then "success" else "skipped" end)}]}')"
}
cr_conclude() { # job, conclusion: that job of run 101's latest attempt ends so
  local f="$CRF/$(fxp "repos/$CR_REPO/actions/runs/101/jobs?filter=latest&per_page=100")"
  jq -c --arg n "$1" --arg c "$2" '.jobs |= map(if .name == $n then .conclusion = $c else . end)' "$f" >"$f.x" && mv "$f.x" "$f"
}
cr_run_bound() { # id conclusion: a queue run on S, every suite green
  cr_refs "$1" "$2" "refs/heads/$CR_BRANCH $CR_SHA" "refs/heads/$CR_BRANCH $CR_SHA"
  cr_tree "$1" "$CR_TREE"
  cr_jobs "$1" "$CR_FULL"
}
cr_base() {
  rm -rf /tmp/cr/fix && mkdir -p "$CRF"
  fx "repos/$CR_REPO/git/commits/$CR_SHA" "{\"sha\":\"$CR_SHA\",\"tree\":{\"sha\":\"$CR_TREE\"},\"parents\":[{\"sha\":\"$CR_P\"},{\"sha\":\"$CR_X\"}]}"
  cr_activity "$(cr_push merge_queue_merge refs/heads/main "$CR_OTHER")" "$(cr_push)"
  cr_files ahead internal/cp/x.go web/dashboard/src/a.tsx
  cr_runs "$(cr_run 101)"
  cr_run_bound 101 success
}
CR_SCRIPT=scripts/ci-reuse.sh
reuse() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash "$CR_SCRIPT" "$1" "${2:-$CR_SHA}" 2>/dev/null; }
proven() { reuse "$@" | grep -x 'proven=true' >/dev/null; }  # no -q: an early exit would cut the script's output (SIGPIPE, a flake)
unproven() { local o; o="$(reuse "$@")" && grep -qx 'proven=false' <<<"$o" && ! grep -q '^run=' <<<"$o"; }
# without CHECK: the script with that check's line taken out proves the
# scenario set up now (each forged case passes once its check is gone).
without() {
  local n="$1"
  grep -q "# check:$n\$" scripts/ci-reuse.sh || return 1
  sed -E "s/^([[:space:]]*).*# check:$n\$/\1: # check:$n (taken out)/" scripts/ci-reuse.sh >"$CR/mutant.sh"
  CR_SCRIPT="$CR/mutant.sh" proven go
}
secure() { # name, check, then the scenario's setup command: refused with the check, proven without it
  local name="$1" chk="$2"
  shift 2
  cr_base
  "$@"
  check "ci-reuse: $name: runs" unproven go
  check "ci-reuse: ... and with check:$chk taken out it would be reused" without "$chk"
}
# The end of what other sections need of this one.
[ -z "$HT_HELPERS" ] || return 0
CR_SUITES="runtime go bundle installer macos macos_installer"
# Every check the script marks has a forged case below.
checks_covered() {
  local n
  for n in $(grep -oE '# check:[a-z-]+$' scripts/ci-reuse.sh | sed 's/# check://'); do
    grep -qE "^secure \".*\" $n [a-z_]+\$" scripts/test/harness/16-ci-reuse.sh || { echo "no forged case for check:$n" >&2; return 1; }
  done
}
check "ci-reuse: every check has a forged case" checks_covered

cr_base
for s in $CR_SUITES; do
  check "ci-reuse: the queue's run tested this very commit: $s reused" proven "$s"
done
names() { [ "$(reuse go | grep -E '^(run|tree|before)=' | tr '\n' ' ')" = "run=101 tree=$CR_TREE before=$CR_B " ]; }
check "ci-reuse: the proof names the run, the tree and main before the push" names

two_pushes() { cr_activity "$(cr_push)" "$(cr_push)"; }
secure "two queue pushes of the commit on record" one-push two_pushes
outside_queue() { cr_activity "$(cr_push pr_merge)"; }
secure "a merge outside the queue (a pull request merged directly)" queue-push outside_queue
other_branch() { cr_activity "$(cr_push merge_queue_merge refs/heads/release)"; }
secure "a queue push to another branch" main other_branch
not_ahead() { cr_files diverged internal/cp/x.go; }
secure "the commit not ahead of main before the push" ahead not_ahead
no_before() { # the push on record with no commit before it; a diff from nothing, clean
  cr_activity "$(cr_push merge_queue_merge refs/heads/main "$CR_SHA" '')"
  fx "repos/$CR_REPO/compare/...$CR_SHA" '{"status":"ahead","files":[{"filename":"internal/cp/x.go"}]}'
}
secure "the queue's push on record with no commit before it" before no_before
cr_base
cr_activity "$(cr_push merge_queue_merge refs/heads/main "$CR_OTHER")"
check "ci-reuse: no queue push of the commit (merged before the queue, or pushed): runs" unproven go
cr_base
cr_activity
check "ci-reuse: no queue push at all on record: runs" unproven go

ci_change() { cr_files ahead internal/cp/x.go .github/workflows/go.yml; }
secure "a push that changes .github/" not-ci ci_change
script_change() { cr_files ahead scripts/go-test.sh; }
secure "a push that changes scripts/" not-ci script_change
# A move out of scripts/ changes it as much as an edit: the compare API
# names the old path in previous_filename only.
moved_out() { fx "repos/$CR_REPO/compare/$CR_B...$CR_SHA" '{"status":"ahead","files":[{"filename":"tools/x.sh","previous_filename":"scripts/x.sh","status":"renamed"}]}'; }
secure "a push that moves a file out of scripts/" not-ci moved_out
# A group of two: the first pull request changed scripts/, the last (whose
# merge is the commit) did not. The diff against the commit's first parent
# would miss it; the push's diff from B holds it.
cr_base
cr_files ahead internal/cp/x.go scripts/ci-reuse.sh
fx "repos/$CR_REPO/compare/$CR_P...$CR_SHA" '{"status":"ahead","files":[{"filename":"internal/cp/x.go"}]}'
check "ci-reuse: CI changed by an earlier pull request of the group, not the last: runs" unproven go
cr_base
cr_files ahead
check "ci-reuse: a push whose diff lists no files: runs" unproven go
# The compare API lists 300 files at most: a CI path past the cut would be
# unseen, so a full list proves nothing.
cut_short() { cr_files ahead $(seq -f 'internal/cp/f%g.go' 1 300); }
secure "a push whose diff is cut at 300 files" file-count cut_short

# The run: the queue's, on this very commit, bound by GitHub's record.
pr_run() { cr_runs "$(cr_run 101 pull_request)"; }
secure "the newest run on the commit is a pull request's, not the queue's" merge-group pr_run
cr_base
cr_runs "$(cr_run 101 push main)"
check "ci-reuse: the newest run on the commit is a push's: runs" unproven go
cr_base
cr_runs "$(cr_run 102 workflow_dispatch main)" "$(cr_run 101)"
cr_refs 102 failure "refs/heads/main $CR_SHA"
check "ci-reuse: a later run by hand on the commit (red), after the queue's green one: runs" unproven go
cr_refs 102 success "refs/heads/main $CR_SHA"
cr_tree 102 "$CR_TREE"
cr_jobs 102 "$CR_FULL"
check "ci-reuse: ... and green: still runs (only the queue's run proves)" unproven go
not_queue_branch() { cr_runs "$(cr_run 101 merge_group fix/x)"; cr_refs 101 success "refs/heads/fix/x $CR_SHA"; }
secure "a run on a branch that is not a queue branch" queue-branch not_queue_branch
other_queue() { cr_runs "$(cr_run 101 merge_group "gh-readonly-queue/release/pr-7-$CR_B")"; cr_refs 101 success "refs/heads/gh-readonly-queue/release/pr-7-$CR_B $CR_SHA"; }
secure "a run in another branch's queue" queue-branch other_queue
fork_run() { cr_runs "$(cr_run 101 merge_group "$CR_BRANCH" octo/lem)"; }
secure "a run whose head repository is a fork" same-repo fork_run
running() { cr_runs "$(cr_run 102 merge_group "$CR_BRANCH" "$CR_REPO" in_progress)" "$(cr_run 101)"; cr_run_bound 102 success; }
secure "a later run on the commit still going" running running
queued() { cr_runs "$(cr_run 102 merge_group "$CR_BRANCH" "$CR_REPO" queued)" "$(cr_run 101)"; cr_run_bound 102 success; }
secure "a later run on the commit queued" running queued
two_shas() { cr_refs 101 success "refs/heads/$CR_BRANCH $CR_SHA" "refs/heads/$CR_BRANCH $CR_OTHER"; }
secure "the run's workflows from two commits" one-commit two_shas
two_refs() { cr_refs 101 success "refs/heads/$CR_BRANCH $CR_SHA" "refs/heads/main $CR_SHA"; }
secure "the run's workflows from two refs" one-commit two_refs
other_sha() { cr_refs 101 success "refs/heads/$CR_BRANCH $CR_OTHER"; }
secure "the run's workflows at another commit" workflows-at-sha other_sha
other_ref() { cr_refs 101 success "refs/heads/fix/x $CR_SHA"; }
secure "the run's workflows from another branch than its queue branch" workflows-ref other_ref
cr_base
cr_refs 101 success
check "ci-reuse: a run with no referenced workflows (no record of what it ran): runs" unproven go
cr_base
cr_runs "$(cr_run 101 merge_group "$CR_BRANCH" "$CR_REPO" completed "$CR_OTHER")"
check "ci-reuse: a run on another commit proves nothing" unproven go
cr_runs "$(cr_run 101 merge_group "$CR_BRANCH" "$CR_REPO" completed "$CR_SHA" .github/workflows/other.yml)"
check "ci-reuse: a run of another workflow proves nothing" unproven go
cr_runs
check "ci-reuse: no run on the commit: runs" unproven go

# Its verdict: the newest run decides.
failed() { cr_refs 101 failure "refs/heads/$CR_BRANCH $CR_SHA"; }
secure "the queue's run failed (its jobs green: a re-run's record)" success failed
cr_base
cr_refs 101 cancelled "refs/heads/$CR_BRANCH $CR_SHA"
check "ci-reuse: the queue's run was cancelled: runs" unproven go
cr_base
cr_runs "$(cr_run 102)" "$(cr_run 101)"
cr_run_bound 102 failure
check "ci-reuse: a later run on the commit failed, an earlier one passed: runs" unproven go
cr_base
cr_runs "$(cr_run 101)" "$(cr_run 102)"
cr_run_bound 102 success
cr_refs 101 failure "refs/heads/$CR_BRANCH $CR_SHA"
check "ci-reuse: the newest by time decides, whatever the list's order" proven go
gate_red() { cr_jobs 101 "${CR_FULL/;gate;/;}"; }
secure "the run's gate job not green" gate gate_red

shard_red() { cr_conclude 'go-full / go (harness tests)' failure; }
secure "a shard of the suite failed beside its verdict green" suite-jobs shard_red
reused_inside() { # go.yml's own reuse job ran in the queue: its jobs skipped, its verdict green
  local f="$CRF/$(fxp "repos/$CR_REPO/actions/runs/101/jobs?filter=latest&per_page=100")"
  jq -c '.jobs |= (map(if (.name | startswith("go-full / go")) and .name != "go-full / go verdict" then .conclusion = "skipped" else . end)
    + [{name: "go-full / reuse / tested on its pull request? (go)", conclusion: "success"}])' "$f" >"$f.x" && mv "$f.x" "$f"
}
secure "the queue's suite took its own reuse job's word and ran nothing" not-reused reused_inside
gate_only() { cr_jobs 101 "$CR_GATEONLY"; }
secure "the queue ran the gate only" suite gate_only
cr_base
cr_jobs 101 "$CR_GATEONLY"
for s in $CR_SUITES; do check "ci-reuse: the queue ran the gate only: $s runs" unproven "$s"; done
cr_jobs 101 "${CR_FULL/;macos \/ darwin unit tests (macos-15 arm64)/}"
check "ci-reuse: a suite the plan left out runs (macos)" unproven macos
check "ci-reuse: ... and the suites it asked for are reused" proven bundle
cr_jobs 101 "$CR_FULL" "${CR_FULL/;go-full \/ go verdict/}"
check "ci-reuse: the suite's verdict absent from the run, its shards green: runs" unproven go
cr_jobs 101 "${CR_FULL/;go-full \/ go verdict/}"
check "ci-reuse: the suite's verdict skipped, its shards green: runs" unproven go
cr_jobs 101 "${CR_FULL/;runtime-full \/ runtime-e2e verdict/}"
check "ci-reuse: runtime's verdict skipped, gate.yml's own Chromium shards green: runs" unproven runtime
cr_jobs 101 "$CR_FULL"
cr_conclude 'bundle / bundle verdict' failure
check "ci-reuse: the suite's verdict failed, its shards green: runs" unproven bundle
cr_jobs 101 "$CR_FULL" "${CR_FULL/;go-full \/ go verdict/}"
cr_conclude 'go-full / go (harness tests)' failure
check "ci-reuse: a shard failed and no verdict (a run from before them): runs" unproven go
cr_jobs 101 "$CR_FULL"
cr_conclude 'runtime (chromium 7/8)' failure
check "ci-reuse: one of gate.yml's own Chromium shards failed beside runtime's verdict green: runs" unproven runtime
cr_base
# Past 100 jobs: --paginate's second page holds the suite.
f="$CRF/$(fxp "repos/$CR_REPO/actions/runs/101/jobs?filter=latest&per_page=100")"
jq -c '{jobs: .jobs[0:10]}' "$f" >"$f.1" && jq -c '{jobs: .jobs[10:]}' "$f" >"$f.2" && cat "$f.1" "$f.2" >"$f" && rm -f "$f.1" "$f.2"
check "ci-reuse: the jobs on two pages (--paginate): reused" proven go
cr_base
# The activity on two pages: the queue's push of the commit on the second.
cr_activity "$(cr_push merge_queue_merge refs/heads/main "$CR_OTHER")"
printf '[%s]\n' "$(cr_push)" >>"$CRF/$(fxp "$CR_ACT")"
check "ci-reuse: the queue's push on the activity's second page (--paginate): reused" proven go

two_trees() { cr_tree 101 "$CR_TREE" "$CR_OTHER"; }
secure "two tested-tree artifacts in one run" artifact two_trees
lying_tree() { cr_tree 101 "$CR_OTHER"; }
secure "the artifact names another tree" artifact lying_tree
cr_base
fxdrop "repos/$CR_REPO/actions/runs/101/artifacts?per_page=100"
check "ci-reuse: a run that recorded no tested tree: runs" unproven go

cr_base
fxdrop "repos/$CR_REPO/actions/runs/101/jobs?filter=latest&per_page=100"
check "ci-reuse: an API error (no job list): runs" unproven go
apierr_kept() { reuse go | grep '^reason=no job list for run 101: gh: Not Found (HTTP 404)' >/dev/null; }
check "ci-reuse: ... and the reason keeps the API's error" apierr_kept
cr_base
fxdrop "repos/$CR_REPO/git/commits/$CR_SHA"
check "ci-reuse: an API error (no commit): runs" unproven go
cr_base
fxdrop "$CR_ACT"
check "ci-reuse: an API error (no activity list): runs" unproven go
cr_base
fxdrop "repos/$CR_REPO/compare/$CR_B...$CR_SHA"
check "ci-reuse: an API error (no diff of the push): runs" unproven go
cr_base
fxdrop "repos/$CR_REPO/actions/runs/101"
check "ci-reuse: an API error (no run record): runs" unproven go
usage() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash scripts/ci-reuse.sh "$@" >/dev/null 2>&1; [ $? = 2 ]; }
check "ci-reuse: a candidate-only suite without --candidate is a usage error" usage dashboard "$CR_SHA"
check "ci-reuse: a short sha is a usage error" usage go 1111111
check "ci-paths: ci-reuse.sh itself runs everything" is_all scripts/ci-reuse.sh
check "ci-paths: ci-full-green.sh itself runs everything" is_all scripts/ci-full-green.sh

# Each of main's workflows has a push run on S, every job green (the jobs
# the table names, their shards beside them, a reusable workflow's reuse
# job); a stub stands for ci-reuse.sh (tested above): proven=true unless
# FG_PROOF=false.
FGS="$CR/reuse-stub.sh"
printf '#!/usr/bin/env bash\necho "proven=${FG_PROOF:-true}"\necho "reason=stub"\n' >"$FGS"
FT=$'\t'
fg_wf() { bash scripts/ci-full-green.sh --want | awk -F'|' -v w="$1" '$1 == w {print $3}'; }
fg_id() { bash scripts/ci-full-green.sh --want | awk -F'|' -v w="$1" '$1 == w {print 500 + NR}'; }
fg_suite_of() { bash scripts/ci-full-green.sh --want | awk -F'|' -v w="$1" '$1 == w && $2 != "-" {print $2}'; }
fg_shards() { # workflow: the jobs its run holds beside the ones the table names
  case "$1" in
    go.yml) printf '%s\n' go 'go (harness tests)' 'go -race (engine, installer)' ;;
    e2e.yml) printf '%s\n' 'e2e (chromium:1/6)' 'e2e (cut)' ;;
    runtime-e2e.yml) printf '%s\n' 'runtime-e2e (webkit 1/6)' 'runtime-e2e (firefox 1/4)' ;;
    bundle.yml) printf '%s\n' 'bundle (part 1)' 'bundle (part 2)' ;;
  esac
}
fg_rows() { # run id, [filter: latest and all if none]; stdin: name<TAB>conclusion a job (- for none), exactly these
  local r f
  r="$(jq -R -n '[inputs | split("\t") | {name: .[0], conclusion: (if .[1] == "-" then null else .[1] end)}] | {jobs: .}')"
  for f in ${2:-latest all}; do fx "repos/$CR_REPO/actions/runs/$1/jobs?filter=$f&per_page=100" "$r"; done
}
fg_suite() { # workflow, its shards' conclusion, [its listed jobs' conclusion (- drops them)], [filter]: its run, its reuse job green
  local s
  s="$(fg_suite_of "$1")"
  {
    [ "${3:-success}" = - ] || fg_wf "$1" | tr ';' '\n' | sed "s/\$/$FT${3:-success}/"
    fg_shards "$1" | sed "s/\$/$FT$2/"
    [ -z "$s" ] || printf 'reuse / tested on its pull request? (%s)\tsuccess\n' "$s"
  } | fg_rows "$(fg_id "$1")" "${4:-}"
}
fg_base() {
  rm -rf "$CRF" && mkdir -p "$CRF"
  fx "repos/$CR_REPO/compare/main...$CR_SHA" '{"status":"identical"}'
  local i=0 runs=() wf suite jobs
  while IFS='|' read -r wf suite jobs; do
    i=$((i + 1))
    runs+=("{\"path\":\".github/workflows/$wf\",\"id\":$((500 + i)),\"event\":\"push\",\"status\":\"completed\",\"conclusion\":\"success\",\"created_at\":\"2026-12-09T01:00:00Z\"}")
    fg_suite "$wf" success
  done < <(bash scripts/ci-full-green.sh --want)
  fx "repos/$CR_REPO/actions/runs?head_sha=$CR_SHA&per_page=100" "{\"workflow_runs\":[$(IFS=,; echo "${runs[*]}")]}"
}
FG_SCRIPT=scripts/ci-full-green.sh
green_full() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" REUSE="$FGS" bash "$FG_SCRIPT" "$CR_SHA" >/dev/null 2>&1; }
unproven_full() { FG_PROOF=false green_full; }
fg_base
check "full-green: every workflow's run on main green: passes" green_full
fg_suite go.yml skipped
check "full-green: go skipped on main (its verdict green), proven in the merge queue: passes" green_full
check "full-green: go skipped on main (its verdict green), not proven: refused" not unproven_full
fg_suite go.yml skipped success latest
{ fg_wf go.yml | sed "s/\$/${FT}success/"; fg_shards go.yml | sed "s/\$/${FT}skipped/"; printf 'go\tfailure\nreuse / tested on its pull request? (go)\tsuccess\n'; } | fg_rows "$(fg_id go.yml)" all
check "full-green: go skipped in a re-run, failed in an earlier attempt: refused, though proven" not green_full
fg_base
fg_suite macos.yml skipped skipped
check "full-green: macos (its one job named) skipped on main, proven: passes" green_full
check "full-green: ... and not proven: refused" not unproven_full
fg_base
fg_suite e2e.yml skipped
check "full-green: e2e skipped on main (its verdict green), proven in the merge queue: passes" green_full
check "full-green: ... and not proven: refused" not unproven_full
# e2e.yml on main: the lanes skipped for the queue's proof and the full-size
# tests run, or the lanes run at the full size and e2e-full a no-op.
fg_e2e() { # lanes' conclusion, full-size jobs' conclusion
  { printf 'e2e verdict\tsuccess\nreuse / tested on its pull request? (e2e)\tsuccess\n'
    printf 'e2e (%s)\t%s\n' chromium:1/6 "$1" cut "$1"
    printf 'e2e full size (%s)\t%s\n' chromium "$2" 'probe samesite' "$2"; } | fg_rows "$(fg_id e2e.yml)"
}
fg_base
fg_e2e skipped success
check "full-green: e2e's lanes skipped, its full-size tests green, proven in the merge queue: passes" green_full
check "full-green: ... and not proven: refused" not unproven_full
fg_e2e success success
check "full-green: e2e's lanes run on main, the full-size job green: passes with no proof" unproven_full
fg_e2e skipped skipped
check "full-green: e2e's full-size tests skipped beside its lanes (its verdict green): refused, though proven" not green_full
fg_e2e success skipped
check "full-green: e2e's full-size tests skipped, its lanes green (its verdict green): refused, though proven" not green_full
fg_e2e skipped failure
check "full-green: e2e's full-size tests red beside its lanes skipped: refused, though proven" not green_full
fg_e2e skipped -
check "full-green: e2e's full-size job with no conclusion (not run): refused, though proven" not green_full
fg_base
fg_suite go.yml success failure
check "full-green: go's verdict failed, every shard green: refused" not green_full
fg_base
fg_suite go.yml success -
check "full-green: go's verdict missing, every shard green: refused" not green_full
fg_base
fg_suite runtime-e2e.yml success skipped
check "full-green: runtime-e2e's verdict skipped, every shard green: refused, though proven" not green_full
fg_base
fg_suite go.yml skipped skipped
check "full-green: go's verdict skipped with its shards (a proven reuse): refused, though proven" not green_full
fg_base
{ fg_shards go.yml | sed "s/\$/${FT}success/; s/^go (harness tests)${FT}success\$/go (harness tests)${FT}failure/"; printf 'reuse / tested on its pull request? (go)\tsuccess\n'; } | fg_rows "$(fg_id go.yml)"
check "full-green: a shard of go failed and no verdict (a run from before them): refused" not green_full
fg_base
{ fg_wf go.yml | sed "s/\$/${FT}success/"; fg_shards go.yml | sed "s/\$/${FT}success/; s/^go (harness tests)${FT}success\$/go (harness tests)${FT}failure/"; printf 'reuse / tested on its pull request? (go)\tsuccess\n'; } | fg_rows "$(fg_id go.yml)"
check "full-green: a shard of go failed beside its verdict green: refused" not green_full
# A schedule run: its reuse caller job skipped, recorded as one job `reuse`.
fg_sched() { # [shards' conclusion] [verdict's conclusion]: go.yml's run a schedule's
  { fg_wf go.yml | sed "s/\$/${FT}${2:-success}/"; fg_shards go.yml | sed "s/\$/${FT}${1:-success}/"; printf 'reuse\tskipped\n'; } | fg_rows "$(fg_id go.yml)"
  local f="$CRF/$(fxp "repos/$CR_REPO/actions/runs?head_sha=$CR_SHA&per_page=100")"
  jq -c --argjson id "$(fg_id go.yml)" '.workflow_runs |= map(if .id == $id then .event = "schedule" else . end)' "$f" >"$f.x" && mv "$f.x" "$f"
}
fg_base
fg_sched
check "full-green: go's schedule run, \`reuse\` skipped, every shard and its verdict green: passes" green_full
fg_base
fg_sched skipped
check "full-green: ... with its shards skipped: refused, though proven" not green_full
fg_base
fg_sched success skipped
check "full-green: ... with its verdict skipped: refused" not green_full
fg_base
fx "repos/$CR_REPO/compare/main...$CR_SHA" '{"status":"ahead"}'
check "full-green: a commit not on main: refused" not green_full
fg_base
fx "repos/$CR_REPO/actions/runs?head_sha=$CR_SHA&per_page=100" '{"workflow_runs":[]}'
check "full-green: no runs on main: refused" not green_full

# A cancelled run cancels its verdicts. For every suite with one, no reader
# takes a verdict that ended other than green, whatever else did.
eval "$(sed -n '/^jobs_of() {$/,/^}$/p' scripts/ci-reuse.sh)"
CR_E2E="$CR_FULL;$(jobs_of e2e | paste -sd';')"
candidate_proven() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash scripts/ci-reuse.sh --candidate "$1" "$CR_SHA" 2>/dev/null | grep -x 'proven=true' >/dev/null; }
for v in "runtime runtime-e2e.yml runtime-full" "go go.yml go-full" "bundle bundle.yml bundle" "installer installer.yml installer" \
  "macos_installer macos-installer.yml macos-installer" "e2e e2e.yml e2e"; do
  read -r s f c <<<"$v"
  cr_base
  cr_jobs 101 "$CR_E2E" "$CR_E2E"
  check "ci-reuse: $s reused with its verdict green, for a release candidate too" eval 'proven "$s" && candidate_proven "$s"'
  for r in skipped cancelled; do
    cr_base
    cr_jobs 101 "$CR_E2E" "$CR_E2E"
    cr_conclude "$c / ${f%.yml} verdict" "$r"
    check "ci-reuse: ... and with it $r: runs" unproven "$s"
    check "ci-reuse: ... for a release candidate too" not candidate_proven "$s"
    fg_base
    fg_suite "$f" success "$r"
    check "full-green: $f's verdict $r, every shard green: refused, though proven" not green_full
  done
done

# GitHub never expands a matrix skipped whole: it lists one job under the
# unexpanded name. A main run whose runtime-e2e.yml was reused at every
# attempt: its reuse job green, that one job skipped, its verdict green.
RT_ID="$(fg_id runtime-e2e.yml)"
RT_TPL='runtime-e2e (${{ matrix.part }})'
RT_RJ='reuse / tested on its pull request? (runtime)'
RT_V="runtime-e2e verdict${FT}success"
fg_mskip() { # name, conclusion, [reuse job row]: runtime-e2e.yml's run is its reuse job, that one job and its verdict
  printf '%s\n%s\t%s\n%s\n' "${3-$RT_RJ${FT}success}" "$1" "$2" "$RT_V" | grep . | fg_rows "$RT_ID"
}
fg_base
fg_mskip "$RT_TPL" skipped
check "full-green: runtime-e2e.yml's matrix skipped whole (main's 648a27ba), proven in the merge queue: passes" green_full
check "full-green: ... and not proven (ci-reuse.sh, run here): refused" not unproven_full
fg_base
printf '%s\tsuccess\n%s\tskipped\n%s\n' "$RT_RJ" "$RT_TPL" "$RT_V" | fg_rows "$RT_ID" latest
printf '%s\tsuccess\n%s\tfailure\n%s\tskipped\n%s\n' "$RT_RJ" "$RT_TPL" "$RT_TPL" "$RT_V" | fg_rows "$RT_ID" all
check "full-green: the matrix skipped whole in the latest attempt, failed in an earlier one: refused, though proven" not green_full
for c in success failure cancelled -; do
  fg_base
  fg_mskip "$RT_TPL" "$c"
  check "full-green: runtime-e2e.yml's unexpanded matrix job concluding $c: refused, though proven" not green_full
done
fg_base
{ printf '%s\n' "$RT_RJ${FT}success" "$RT_TPL${FT}failure" "$RT_V"; fg_shards runtime-e2e.yml | sed 's/$/\tsuccess/'; } | fg_rows "$RT_ID"
check "full-green: every job green beside its unexpanded matrix job that failed: refused" not green_full
fg_base
{ printf '%s\n' "$RT_RJ${FT}success" "$RT_TPL${FT}skipped" "runtime-e2e (webkit 1/6)${FT}cancelled" "$RT_V"; } | fg_rows "$RT_ID"
check "full-green: a matrix skipped whole beside one of its jobs cancelled: refused, though proven" not green_full
fg_base
fg_mskip "$RT_TPL" skipped ''
check "full-green: a matrix skipped whole with no reuse job: refused, though proven" not green_full
fg_base
fg_mskip "$RT_TPL" skipped "$RT_RJ${FT}failure"
check "full-green: a matrix skipped whole when its reuse job failed: refused, though proven" not green_full
fg_base
fg_mskip "$RT_TPL" skipped "reuse / tested on its pull request? (go)${FT}success"
check "full-green: a matrix skipped whole beside another suite's reuse job: refused, though proven" not green_full
fg_base
printf '%s\n' 'e2e (${{ matrix.lanes }})'"${FT}skipped" 'e2e full size (${{ matrix.lanes }})'"${FT}skipped" "e2e verdict${FT}success" "reuse / tested on its pull request? (e2e)${FT}success" | fg_rows "$(fg_id e2e.yml)"
check "full-green: e2e.yml's full-size matrix skipped whole: refused, though proven" not green_full
fg_base
{ fg_wf go.yml | sed "s/\$/${FT}success/"; fg_shards go.yml | sed "s/\$/${FT}skipped/"; } | fg_rows "$(fg_id go.yml)"
check "full-green: go skipped with no reuse job: refused, though proven" not green_full

# In the reused workflows and gate.yml's runtime job, nothing may depend on
# the event outside this allowlist: the reuse job's own `if`, runtime-e2e's
# Chromium exclusion on a pull request and in the queue (gate.yml's runtime
# job runs those specs there), e2e's lanes excluded by the gate's plan (main
# reuses only a run of every lane), RT_ALL_ENGINES, the queue's liveness
# check, and the retried-pass steps: the queue and a push to main must
# judge alike, so the result main reuses was judged as main judges. Only
# e2e's full sizes differ, as written: main's lanes run them, or, when main
# reuses the queue's lanes, its e2e-full job runs them alone.
E2E_SIZE="$(cat <<'SIZE'
          E2E_FULL: ${{ github.event_name != 'pull_request' && github.event_name != 'merge_group' && '1' || '' }}
    if: ${{ !cancelled() && github.event_name != 'pull_request' && github.event_name != 'merge_group' }}
          E2E_FULL: "1"
          E2E_FULL_ONLY: "1"
          EVENT: ${{ github.event_name }}
SIZE
)"
event_free() { # the workflows directory
  local d="$1" f bad=0 body
  for f in runtime-e2e.yml e2e.yml go.yml bundle.yml installer.yml macos.yml macos-installer.yml gate.yml; do
    [ -f "$d/$f" ] || return 1
    if [ "$f" = gate.yml ]; then
      body="$(awk '/^  runtime:$/ {p = 1; print; next} p && /^  [a-z]/ {p = 0} p' "$d/$f")"
      [ -n "$body" ] || return 1
    else
      body="$(cat "$d/$f")"
      # The decision step, alone: its own lines, from its id to its run.
      if [ "$f" = runtime-e2e.yml ] || [ "$f" = e2e.yml ]; then
        body="$(awk -v want='        run: scripts/retried-pass.sh | tee -a "$GITHUB_OUTPUT"' '
          /^        id: retried$/ {s = 1; next}
          s && /^        run: / {s = 0; if ($0 != want) print "a decision step that is not retried-pass.sh: github.event"; next}
          !s {print}
          END {if (s) print "a decision step with no run: github.event"}' <<<"$body")"
      fi
      [ "$(grep -cxF "    if: github.event_name == 'push'" <<<"$body")" = 1 ] || bad=1
      grep -A1 -x '  reuse:' <<<"$body" | grep -qxF "    if: github.event_name == 'push'" || bad=1
    fi
    # The queue's liveness check stops a replaced run and changes nothing a
    # run tests: allowed as written, nowhere else.
    body="${body//"$QUEUE_LIVE"/}"
    grep -vE '^[[:space:]]*#' <<<"$body" |
      grep -E 'github\.(event|ref|base_ref|head_ref)|GITHUB_(EVENT|REF|BASE_REF|HEAD_REF)|E2E_FULL|RT_ALL_ENGINES|inputs\.' |
      grep -vxF "    if: github.event_name == 'push'" |
      grep -vxF "        exclude: \${{ fromJSON((github.event_name == 'pull_request' || github.event_name == 'merge_group') && '[{\"part\":\"chromium 1/5\"},{\"part\":\"chromium 2/5\"},{\"part\":\"chromium 3/5\"},{\"part\":\"chromium 4/5\"},{\"part\":\"chromium 5/5\"}]' || '[]') }}" |
      grep -vxF "        exclude: \${{ fromJSON(inputs.tier == 'fast' && '[{\"lanes\":\"probe:1/4\"},{\"lanes\":\"probe:2/4\"},{\"lanes\":\"probe:3/4 probe:4/4\"},{\"lanes\":\"samesite:1/3\"},{\"lanes\":\"samesite:2/3 allowance\"},{\"lanes\":\"samesite:3/3\"},{\"lanes\":\"cut\"},{\"lanes\":\"firefox:1/3 webkit:1/3\"},{\"lanes\":\"firefox:2/3 webkit:2/3\"},{\"lanes\":\"firefox:3/3 webkit:3/3\"}]' || (github.event_name == 'pull_request' || github.event_name == 'merge_group') && !inputs.all_engines && '[{\"lanes\":\"firefox:1/3 webkit:1/3\"},{\"lanes\":\"firefox:2/3 webkit:2/3\"},{\"lanes\":\"firefox:3/3 webkit:3/3\"}]' || '[]') }}" |
      grep -vxF '          RT_ALL_ENGINES: "1"' | { if [ "$f" = e2e.yml ]; then grep -vxF "$E2E_SIZE"; else cat; fi; } | grep -q . && bad=1
  done
  [ "$bad" = 0 ]
}
WFT=/tmp/wf
check "reused suites: no event-dependent step in the workflows as they are" event_free .github/workflows
plant() { # file, after this line (fixed string), insert this line
  rm -rf "$WFT" && cp -r .github/workflows "$WFT"
  awk -v a="$2" -v l="$3" '{print} $0 == a && !d {print l; d = 1}' "$WFT/$1" >"$WFT/x" && mv "$WFT/x" "$WFT/$1"
}
plant bundle.yml '    steps:' "      - if: github.event_name == 'push'"
check "reused suites: a main-only step in bundle.yml fails the guard" not event_free "$WFT"
plant installer.yml '    steps:' "    if: github.event_name == 'push'"
check "reused suites: a second event \`if\` in installer.yml fails the guard" not event_free "$WFT"
plant go.yml '    steps:' '    env: { E2E_FULL: "${{ github.ref == '"'"'refs/heads/main'"'"' }}" }'
check "reused suites: a value from github.ref in go.yml fails the guard" not event_free "$WFT"
plant gate.yml '          RT_SPLIT: "2"' '          RT_ALL_ENGINES: ${{ github.event_name }}'
check "reused suites: an event-dependent env in gate.yml's runtime job fails the guard" not event_free "$WFT"
plant runtime-e2e.yml '          RT_SPLIT: "2"' '          EVENT: ${{ github.event_name }}'
check "reused suites: runtime-e2e's run step reading the event, as the decision step does, fails the guard" not event_free "$WFT"
plant runtime-e2e.yml '          WHAT: ${{ matrix.part }}' '          REF: ${{ github.ref }}'
check "reused suites: another step reading the ref fails the guard" not event_free "$WFT"
plant macos.yml '    steps:' '      - run: test "$GITHUB_EVENT_NAME" = push || exit 0'
check "reused suites: a step reading GITHUB_EVENT_NAME in macos.yml fails the guard" not event_free "$WFT"
plant e2e.yml '          E2E_LANES: ${{ matrix.lanes }}' "          E2E_SMALL: \${{ github.event_name == 'merge_group' && '1' || '' }}"
check "reused suites: another event-dependent value in e2e.yml fails the guard" not event_free "$WFT"
plant go.yml '    steps:' '      - env: { E2E_FULL_ONLY: "1" }'
check "reused suites: e2e's full-size lines in go.yml fail the guard" not event_free "$WFT"

