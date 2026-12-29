#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 60-
# Sourced by scripts/test/harness-test.sh; not run alone.

# queue.sh takes a pull request at the commit its review read, and no other. Each
# refusal is planted, and seen let in by a queue.sh without the rule (60's
# made-up GitHub).
qv() { qg_world; qg_set states.7 "MERGED none"; [ $# = 0 ] || qg_set "$@"; } # one that would merge, but for this file's lines
qv_no() { ! qg && ! grep -q queued "$QG/log" && qg_says "$1"; } # what it says
QV_WITHOUT=/tmp/qv-without.sh
qv_without() { # a sed expression that takes the rule out: then it goes in
  sed "$1" scripts/queue.sh >"$QV_WITHOUT"
  ! cmp -s scripts/queue.sh "$QV_WITHOUT" && find "$QG" -name '*.n' -delete && rm -f "$QG/log" &&
    QG_SH="$QV_WITHOUT" qg && grep -q queued "$QG/log"
}

qv head.7 "OPEN $QG_B"
check "reviewed: a head that moved is refused, with what to do" qv_no "#7's head is $QG_B, not the $QG_A its review read: have what was pushed since reviewed, and name that commit"
check "reviewed plant: ... not without the rule" qv_without 's/\[ "\$head" = "\$commit" \] || .*/commit="$head"/'
qv gate.7 fail
check "reviewed: a gate that is not green is refused" qv_no "#7: gate failed"
check "reviewed plant: ... not without the rule" qv_without 's/^    verdict=fail$/    verdict=pass/'
qv draft.7 true
check "reviewed: a draft is refused" qv_no "#7 is a draft"
check "reviewed plant: ... not without the rule" qv_without '/^  \[ "\$draft" = false \]/d'
qv mergeable.7 CONFLICTING
check "reviewed: one that conflicts with main is refused" qv_no "#7 conflicts with main"

qv base.7 feat/below; qg_set list.below '[{"number": 6}]'
check "reviewed: one of a stack is refused, with the one to land first and the command after it" eval '
  qv_no "#7 stands on feat/below (#6), not on main. Land that one first" && qg_says "gh pr close 7 && gh pr reopen 7" && qg_says "scripts/queue.sh 7@$QG_A"'
check "reviewed plant: ... not without the rule" qv_without 's/if \[ "\$base" != main \]/if false/'
qv moved.7 "$(qg_moved 2026-01-01T01:30:00Z)"
check "reviewed: one moved onto main after its Gate began is refused, with how to start another" eval '
  qv_no "#7 was moved onto main after its Gate began" && qg_says "gh pr close 7 && gh pr reopen 7"'
check "reviewed plant: ... not without the rule" qv_without 's/^    verdict=stale$/    verdict=pass/'
qv moved.7 "$(qg_moved 2026-01-01T00:30:00Z)"
check "reviewed: one moved before its Gate began is queued" qg_ok "7 MERGEABLE|7 queued a"

qg_world; qg_set states.7 "OPEN QUEUED" "OPEN none"; qg_left failed_checks >"$QG/timeline.7"
check "reviewed: one the queue found red is not queued again" qg_once "GitHub's reason: failed_checks"

# A green Gate that left out jobs the change needs, as one an older main planned
# did, is started anew by
# closing and reopening. GitHub, as it was seen to do it: the new run is on the
# test merge the pull request already had, and then one on main is made. In
# $QG: `main` and `merge`, what main is and what the test merge is on; `on.N`,
# what run N is on; `going`, the reads a new run is still going for; `nomerge`,
# the reopenings that make no merge; `noreopen`, those that fail; `hold`:
# closing takes until `go` is there. A run on main has the jobs in `ran.new`.
mkdir -p "$QG/bin2"
cat >"$QG/bin2/gh" <<'EOF'
#!/usr/bin/env bash
q=""
for ((i = 1; i < $#; i++)); do [ "${!i}" != -q ] || { j=$((i + 1)); q="${!j}"; }; done
last="$(cat "$QG/last" 2>/dev/null || echo 1)"
take() { # FILE: one off its count, while there is one
  local c
  c="$(cat "$QG/$1" 2>/dev/null || echo 0)"
  [ "$c" -gt 0 ] && echo $((c - 1)) >"$QG/$1"
}
case "$*" in
  "pr view"*author*) jq -n --arg a "$(cat "$QG/author" 2>/dev/null || echo someone)" '{author: {login: $a}}' | jq -r "$q" ;;
  "pr close "*)
    echo "$3 closed" >>"$QG/log"
    # Not for good, should the script outlive its signal.
    for ((i = 0; i < 400; i++)); do [ -f "$QG/hold" ] && [ ! -f "$QG/go" ] || break; sleep 0.05; done ;;
  "pr reopen "*)
    ! take noreopen || { echo "GraphQL: Could not open the pull request" >&2; exit 1; }
    echo "$3 reopened" >>"$QG/log"
    [ ! -f "$QG/norun" ] || exit 0
    echo $((last + 1)) >"$QG/last"
    cp "$QG/merge" "$QG/on.$((last + 1))"
    take nomerge || cp "$QG/main" "$QG/merge" ;;
  "pr checks"*) echo "pass $last" ;;
  "run list"*"--event pull_request"*)
    st="completed success"
    if [ "$last" -gt 1 ] && take going; then st="in_progress -"; fi
    echo "1 completed success 2026-01-01T01:00:00Z"
    [ "$last" = 1 ] || echo "$last $st 2026-01-01T02:00:00Z" ;;
  "api --paginate "*'.conclusion + " "'*)
    run="${3#*/runs/}"
    if [ "$(cat "$QG/on.${run%%/*}" 2>/dev/null)" = "$(cat "$QG/main")" ]; then jq -r "$q" "$QG/ran.new"; else jq -r "$q" "$QG/ran"; fi ;;
  "api repos/"*"/commits/main "*) jq -n --arg s "$(cat "$QG/main")" '{sha: $s}' | jq -r "$q" ;;
  "api repos/"*"/commits/merge-"*) s="${2##*/merge-}"; jq -n --arg s "$s" '{parents: [{sha: $s}, {sha: "head"}]}' | jq -r "$q" ;;
  "api repos/"*"/actions/runs/"*) jq -n --arg s "merge-$(cat "$QG/on.${2##*/}")" '{referenced_workflows: [{sha: $s}]}' | jq -r "$q" ;;
  "api repos/"*"/pulls/7 "*) jq -n --arg s "merge-$(cat "$QG/merge")" '{merge_commit_sha: $s}' | jq -r "$q" ;;
  *) exec "$QG/bin/gh" "$@" ;;
esac
EOF
chmod +x "$QG/bin2/gh"
qv_jobs() { # each job of a run, as "conclusion name"
  printf '%s\n' "$@" | jq -Rn '{jobs: [inputs | capture("^(?<conclusion>[a-z]+) (?<name>.*)$")]}'
}
qv_ran() { qv_jobs "$@" >"$QG/ran"; }
qv_needs() { echo "$1" >/tmp/qv-files; bash scripts/ci-paths.sh --jobs --files /tmp/qv-files; }
qv_all() { mapfile -t QV_JOBS < <(qv_needs "$1" | sed 's/^/success /'); } # sets QV_JOBS, each job of it green
QV_DASH=web/dashboard/src/components/MachineView.tsx QV_CP=internal/cp/auth/oidc.go
qv_old() { # FILE: one that needs suites, its green Gate and its test merge on an older main
  qv files.7 "$1"
  qg_set main new; qg_set merge old; qg_set on.1 old
  qv_ran "success static" "success dashboard / dashboard" "skipped runtime" "skipped e2e" "skipped go"
  qv_all "$1"
  qv_jobs "${QV_JOBS[@]}" >"$QG/ran.new"
}
qn() { QG_BIN="$QG/bin2" LEM_QUEUE_RENEW_WAIT=1 qg; }
qn_ok() { qn && [ "$(grep -v MERGEABLE "$QG/log" | paste -sd'|')" = "$1" ] && qg_says "queue: #7 merged"; }
qn_no() { ! qn && ! grep -q queued "$QG/log" && qg_says "$1"; }
qn_closed() { [ "$(grep -c '^7 closed' "$QG/log")" = "$1" ] && [ "$(grep -c '^7 reopened' "$QG/log")" = "$1" ]; }
QN_ONCE="7 closed|7 reopened"

qv_old "$QV_DASH"; qg_set merge new
check "renewed: a green Gate without its jobs, the test merge on main: one new Gate, and queued" qn_ok "$QN_ONCE|7 queued a"
qv_old "$QV_DASH"
check "renewed: a stale test merge: its run is not waited for, the one after it is on main, and queued" qn_ok "$QN_ONCE|$QN_ONCE|7 queued a"
check "renewed: ... and says what each run was on" eval 'qg_says "run 2, is on old, an older test merge" && qg_says "run 3, is on main: waiting for it"'
qv_old "$QV_DASH"; qg_set nomerge 1
check "renewed: a reopening that makes no merge is followed by another" qn_ok "$QN_ONCE|$QN_ONCE|$QN_ONCE|7 queued a"
qv_old "$QV_DASH"; qg_set nomerge 9
check "renewed: a test merge that never reaches main is refused, with what it is on" eval '
  qn_no "its newest Gate, run 4, still tests the merge into old, where main was new" && qn_closed 3'
qv_old "$QV_DASH"; qg_set merge new; qg_set going 4
check "renewed: the new Gate is waited for" qn_ok "$QN_ONCE|7 queued a"
qv_old "$QV_CP"; qg_set merge new
check "renewed: a control plane change gets its own so too" qn_ok "$QN_ONCE|7 queued a"

QN_STILL="leaves out jobs its change needs too"
QN_LEFT="$(qv_needs "$QV_DASH" | grep -E '^(runtime|e2e) ' | paste -sd';')"
qv_old "$QV_DASH"; qg_set merge new; cp "$QG/ran" "$QG/ran.new"
check "renewed: a new Gate that ran none of them either is refused, with what it left out" eval '
  qn_no "run 2 $QN_STILL ($QN_LEFT)" && qn_closed 1'
qv_old "$QV_DASH"; qg_set merge new; qg_set going 999999; cp "$QG/ran" "$QG/ran.new"
check "renewed: ... as soon as its plan has skipped them" eval 'qn_no "run 2 $QN_STILL ($QN_LEFT)" && qn_closed 1'
qv_old "$QV_CP"; qg_set merge new; qv_jobs "${QV_JOBS[@]/success e2e \/ e2e (cut)/skipped e2e / e2e (cut)}" >"$QG/ran.new"
check "renewed: ... or the one job" qn_no "run 2 $QN_STILL (e2e / e2e (cut))"
qv_old "$QV_CP"; qg_set merge new; qg_set going 999999; qv_jobs "${QV_JOBS[@]/success go \/ go -race (control plane, protocol)/skipped go / go -race (control plane, protocol)}" >"$QG/ran.new"
check "renewed: ... or one of Go's, as soon as it is skipped" qn_no "run 2 $QN_STILL (go / go -race (control plane, protocol))"
qv_old "$QV_CP"; qg_set merge new; qg_set going 4; qv_jobs "${QV_JOBS[@]}" "skipped dashboard" "skipped installer" >"$QG/ran.new"
check "renewed: ... but a suite that nothing asked for, skipped, is not left out" qn_ok "$QN_ONCE|7 queued a"

qv_old "$QV_DASH"; qg_set author app/dependabot
check "renewed: a Dependabot one is refused, and never closed" eval '
  qn_no "a Dependabot pull request'"'"'s branch goes when it is closed" && ! grep -q closed "$QG/log"'
qv_old "$QV_DASH"; qg_set noreopen 1
check "renewed: a reopening that fails, whatever for, is tried again" qn_ok "$QN_ONCE|$QN_ONCE|7 queued a"
# A signal to queue.sh and all it started, while closing is held; closing goes on
# once the script is dead, and the case is over when nothing of it is left: a
# child still at work would write into the next one's GitHub. All of them hold
# the pipe its output goes to, so that is its end.
qn_signal() { # SIGNAL
  local pid fd i rc=0
  qv_old "$QV_DASH"; qg_set merge new; touch "$QG/hold"
  exec {fd}< <(PATH="$QG/bin2:$PATH" REPO=o/r LEM_QUEUE_POLL=0 exec setsid bash "${QG_SH:-scripts/queue.sh}" "7@$QG_A" 2>&1)
  pid=$!
  for ((i = 0; i < 200; i++)); do ! grep -qs closed "$QG/log" || break; sleep 0.1; done
  kill -s "$1" -- "-$pid" || rc=1
  wait "$pid" 2>/dev/null
  [ $? = $((128 + $(kill -l "$1"))) ] || rc=1
  touch "$QG/go"
  timeout 30 cat <&"$fd" >"$QG/out" || rc=1
  exec {fd}<&-
  return "$rc"
}
qn_kept() { qn_signal "$1" && qn_closed 1; }
qn_lost() { # what the plant takes out of queue.sh
  sed "$1" scripts/queue.sh >"$QV_WITHOUT"
  ! cmp -s scripts/queue.sh "$QV_WITHOUT" && QG_SH="$QV_WITHOUT" qn_signal TERM &&
    grep -q closed "$QG/log" && ! grep -q reopened "$QG/log"
}
for sig in TERM HUP; do
  check "renewed: $sig while it closes the pull request leaves it reopened" qn_kept "$sig"
done
check "renewed plant: ... not without the signals held off" qn_lost "/^    trap '' INT TERM HUP$/d"
check "renewed plant: ... nor without a folder of its own" qn_lost '/^    SCRATCH="$(mktemp -d)" || exit$/,+1d'
qv_old "$QV_DASH"; qg_set noreopen 99
check "renewed: one that could not be reopened is said to be closed" qn_no "#7 is closed now and could not be reopened: gh pr reopen 7"
qv_old "$QV_DASH"; touch "$QG/norun"
check "renewed: no new Gate begun is refused" eval 'qn_no "#7 was closed and reopened, and no Gate began in 1 s" && qn_closed 1'
qv_old "$QV_DASH"; sed 's/if \[ "\$on" = "\$main" \]; then/if true; then/' scripts/queue.sh >"$QV_WITHOUT"
check "renewed plant: without a look at what the new run is on, a stale one is waited for" eval '
  ! cmp -s scripts/queue.sh "$QV_WITHOUT" && QG_SH="$QV_WITHOUT" qn_no "run 2 $QN_STILL" && qn_closed 1'
qv_old "$QV_DASH"; sed '/|| verdict=partial$/d' scripts/queue.sh >"$QV_WITHOUT"
check "renewed plant: ... and without the rule it goes in without them" eval '
  ! cmp -s scripts/queue.sh "$QV_WITHOUT" && QG_SH="$QV_WITHOUT" qn_ok "7 queued a"'

qv_all "$QV_DASH"
qv files.7 "$QV_DASH"; qv_ran "${QV_JOBS[@]}"
check "reviewed: a green Gate with the jobs its change needs is queued, and never closed" qg_ok "7 MERGEABLE|7 queued a"
qv_all web/dashboard/src/lock/core.ts
qv files.7 web/dashboard/src/lock/core.ts; qv_ran "${QV_JOBS[@]}"
check "reviewed: ... a Lock change's own too" qg_ok "7 MERGEABLE|7 queued a"
# A runtime spec that the pull request deletes is still in this checkout, so the
# burn-in is asked for here; its Gate, of the merged tree, rightly had none.
QV_SPEC=web/tests-runtime/tests/specs/qv-gone.spec.ts
mkdir -p "${QV_SPEC%/*}" && touch "$QV_SPEC"
qv_all "$QV_SPEC"
qv_deleted() { qv files.7 "$QV_SPEC"; qv_ran "${QV_JOBS[@]/success burn-in \/ burn-in plan/skipped burn-in}"; }
qv_deleted
check "reviewed: one that deletes a runtime spec is queued without its burn-in" eval '
  [[ " ${QV_JOBS[*]} " == *" burn-in / burn-in plan "* ]] && qg_ok "7 MERGEABLE|7 queued a"'
qv_deleted; sed "/grep -vxF 'burn-in . burn-in plan'/d" scripts/queue.sh >"$QV_WITHOUT"
check "reviewed plant: ... and without the rule never would be" eval '
  ! cmp -s scripts/queue.sh "$QV_WITHOUT" && ! QG_SH="$QV_WITHOUT" qg && qg_says "(burn-in / burn-in plan)"'
rm -f "$QV_SPEC"
qv files.7 "$QV_DASH"
check "reviewed: a run whose jobs cannot be read is not queued" eval '! qg && ! grep -q queued "$QG/log"'
qv
check "reviewed: a change to documents alone needs no job" qg_ok "7 MERGEABLE|7 queued a"

qv moved.7 ""
check "reviewed: an empty answer about its base is no word on it" qv_no "GitHub did not say when its base last changed"
check "reviewed plant: ... and would be taken for never moved" qv_without '/^  \[ "\$changed" = never \] ||/,+1d'
