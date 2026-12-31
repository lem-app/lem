#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 16-
# Sourced by scripts/test/harness-test.sh; not run alone.

# What runs or reads on main alone: the full sizes, publish-main.yml's word for
# staging (scripts/ci-queue-proof.sh, read by lem-green), and main-red.yml's
# issue.
declare -F not >/dev/null || not() { ! "$@"; }
MO=/tmp/main-only
rm -rf "$MO" && mkdir -p "$MO"

mo_size_ok() { # e2e.yml: every lane at the full size, but for a pull request's
  [ "$(grep -c 'E2E_FULL' "$1")" = 2 ] &&
    grep -qxF "          E2E_FULL: \${{ github.event_name != 'pull_request' && '1' || '' }}" "$1"
}
check "main only: e2e's lanes run at the full size anywhere but on a pull request" mo_size_ok .github/workflows/e2e.yml
sed "s/^          E2E_FULL: .*/          E2E_FULL: ''/" .github/workflows/e2e.yml >"$MO/e2e.yml"
check "main only guard: ... short on main too fails" not mo_size_ok "$MO/e2e.yml"
# e2e.sh's switch, without a topology: an unknown lane or a shard is refused.
mo_e2e_lane() { # lane, the refusal expected
  E2E_FULL=1 E2E_FULL_ONLY=1 bash -c '. <(sed -n "/^lanes_dealt() {\$/,/^}\$/p; /^run_lanes() {\$/,/^}\$/p" "$1"); build_images() { :; }; say() { :; }; pick_subnet() { echo 10.0.0; }; OUT=/tmp; LANES="$2"; run_lanes' _ scripts/e2e.sh "$1" 2>"$MO/lane.err" >/dev/null
  [ $? = 1 ] && grep -qF "$2" "$MO/lane.err"
}
check "main only: E2E_FULL_ONLY refuses a shard" mo_e2e_lane "chromium:1/6" "E2E_FULL_ONLY takes E2E_FULL=1 and whole lanes"
check "main only: E2E_FULL_ONLY refuses a lane with no full-size test" mo_e2e_lane cut "lane cut has no full-size test"

# --- publish-main.yml's proof for staging (scripts/ci-queue-proof.sh): the
# merge queue's own green run of this very commit, which staging follows at once.
MQ=$MO/queue MQ_SHA="$(printf 'c%.0s' {1..40})"
mkdir -p "$MQ/bin"
cat >"$MQ/bin/gh" <<'EOF'
#!/usr/bin/env bash
q="${*: -1}"
case "$*" in
  *"/actions/workflows/gate.yml/runs?event=merge_group&head_sha=$MQ_SHA&"*) jq -r "$q" "$MQ/runs" ;;
  *"/actions/runs/7/jobs?filter=all&"*) jq -r "$q" "$MQ/jobs" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$MQ/bin/gh"
export MQ MQ_SHA
mq_run() { # [a jq edit of the queue's green run]
  jq -n --arg s "$MQ_SHA" '{id: 7, event: "merge_group", head_sha: $s, head_repository: {full_name: "o/r"}, status: "completed",
    conclusion: "success", run_attempt: 1, head_branch: "gh-readonly-queue/main/pr-9-abc"}'" | ${1:-.} | {workflow_runs: [.]}" >"$MQ/runs"
  echo '{"jobs": [{"name": "static", "conclusion": "success"}, {"name": "gate", "conclusion": "success"}]}' >"$MQ/jobs"
}
mq() { [ "$(PATH="$MQ/bin:$PATH" REPO=o/r bash "${MQ_SH:-scripts/ci-queue-proof.sh}" "$MQ_SHA" 2>/dev/null | sed -n 's/^proven=//p')" = "$1" ]; }
sed 's/sleep \$((i \* 5))/:/' scripts/lib/gh-retry.sh >"$MO/gh-retry.sh"
mkdir -p "$MO/s/lib" && cp scripts/ci-queue-proof.sh "$MO/s/" && cp "$MO/gh-retry.sh" "$MO/s/lib/gh-retry.sh"
MQ_SH="$MO/s/ci-queue-proof.sh"
mq_run
check "queue proof: the queue's green run of the commit lets staging take it, main's full run not awaited" mq true
while IFS='|' read -r what edit rule; do
  mq_run "$edit"
  check "queue proof: $what: not proven" mq false
  sed "/$rule/d" "$MQ_SH" >"$MO/s/mutant.sh"
  check "queue proof plant: ... and proven without that rule" eval '! cmp -s "$MQ_SH" "$MO/s/mutant.sh" && MQ_SH="$MO/s/mutant.sh" mq true'
done <<'EOF'
a red run|.conclusion = "failure"|completed success
a run still going|. + {status: "in_progress", conclusion: null}|completed success
green on its second attempt|.run_attempt = 2|attempt" = 1
a pull request's run|.event = "pull_request"|event" = merge_group
a run of another commit|.head_sha = "d"|event" = merge_group
another repository's|.head_repository.full_name = "x/r"|event" = merge_group
a queue into another branch|.head_branch = "gh-readonly-queue/dev/pr-9-abc"|event" = merge_group
EOF
mq_run; jq '.jobs |= map(select(.name != "gate"))' "$MQ/jobs" >"$MQ/x" && mv "$MQ/x" "$MQ/jobs"
check "queue proof: a green run with no gate job: not proven" mq false
mq_run; echo '{"workflow_runs": []}' >"$MQ/runs"
check "queue proof: no run of the queue: not proven" mq false
mq_run; rm "$MQ/jobs"
check "queue proof: jobs that cannot be read: not proven" mq false
mq_run; rm "$MQ/runs"
check "queue proof: runs that cannot be read: not proven" mq false
mq_usage() { REPO=o/r bash scripts/ci-queue-proof.sh 1234 >/dev/null 2>&1; [ $? = 2 ]; }
check "queue proof: a short sha is a usage error" mq_usage

# The job staging reads is the one publish-main.yml runs on the proof alone.
PM=.github/workflows/publish-main.yml
mo_marker_ok() { # publish-main.yml, lem-green
  local name b
  name="$(sed -n 's/^LEM_GREEN_QUEUE_JOB="\(.*\)"$/\1/p' "$2")"
  [ -n "$name" ] || return 1
  b="$(awk '/^  staging-may-deploy:$/ {p = 1; print; next} p && /^  [a-z]/ {p = 0} p' "$1")"
  grep -qxF "    name: $name" <<<"$b" && grep -qxF '    needs: queue-proof' <<<"$b" &&
    grep -qxF "    if: needs.queue-proof.outputs.proven == 'true'" <<<"$b" && grep -qxF '    permissions: {}' <<<"$b" &&
    [ "$(grep -c "^    name: $name\$" "$1")" = 1 ] &&
    grep -qxF '          out="$(scripts/ci-queue-proof.sh "$SHA")" || out="proven=false"' "$1" &&
    grep -qxF "          if grep -qx 'proven=true' <<<\"\$out\"; then echo proven=true; else echo proven=false; fi >>\"\$GITHUB_OUTPUT\"" "$1"
}
check "queue proof: lem-green reads publish-main.yml's job that runs only on proven=true" mo_marker_ok "$PM" deploy/bin/lem-green
sed 's/^    name: staging may deploy$/    name: staging may deploy now/' "$PM" >"$MO/pm1.yml"
check "queue proof guard: the job renamed in publish-main.yml alone fails" not mo_marker_ok "$MO/pm1.yml" deploy/bin/lem-green
sed "s/^    if: needs.queue-proof.outputs.proven == 'true'\$/    if: always()/" "$PM" >"$MO/pm2.yml"
check "queue proof guard: the job run whatever the proof fails" not mo_marker_ok "$MO/pm2.yml" deploy/bin/lem-green
sed 's/|| out="proven=false"$/|| out="proven=true"/' "$PM" >"$MO/pm3.yml"
check "queue proof guard: a failed proof read as proven fails" not mo_marker_ok "$MO/pm3.yml" deploy/bin/lem-green

# --- main-red.yml: every push workflow of main, read as data; it writes its issue and starts a red run's failed jobs again.
MR=.github/workflows/main-red.yml
mo_push_names() { # workflows dir: the name of each workflow a push to main starts
  local f
  for f in "$1"/*.yml; do
    sed -n '/^on:$/,/^[a-z]/p' "$f" | grep -A1 -x '  push:' | grep -xF '    branches: [main]' >/dev/null && sed -n 's/^name: //p' "$f"
  done | sort
}
# This repository's main alone: a push run, or a nightly or manual one of full.yml or the watch.
MO_RED_IF=" github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.head_repository.full_name == github.repository && ((github.event.workflow_run.path == '.github/workflows/flake-watch.yml' || github.event.workflow_run.path == '.github/workflows/full.yml') && (github.event.workflow_run.event == 'schedule' || github.event.workflow_run.event == 'workflow_dispatch') || github.event.workflow_run.path != '.github/workflows/flake-watch.yml' && github.event.workflow_run.event == 'push') "
mo_red_ok() { # workflows dir
  local f="$1/main-red.yml" b
  [ "$(sed -n '/^    workflows:$/,/^    [a-z]/p' "$f" | sed -n 's/^      - //p' | sort)" = "$({ mo_push_names "$1"; echo 'Flake watch'; } | sort)" ] || { echo "main-red.yml: not every push workflow of main, and the flake watch" >&2; return 1; }
  [ "$(sed -n '/^on:$/,/^[a-z]/p' "$f" | grep -E '^  [a-z_]+:' | tr -d ' ')" = "workflow_run:" ] || return 1
  grep -qx '    types: \[completed\]' "$f" && grep -qx '    branches: \[main\]' "$f" && grep -qx 'permissions: {}' "$f" || return 1
  b="$(sed -n '/^    permissions:$/,/^    [a-z]/p' "$f" | grep '^      ' | sort | tr -d ' ' | tr '\n' ' ')"
  [ "$b" = "actions:write contents:read issues:write " ] || { echo "main-red.yml: permissions $b" >&2; return 1; }
  [ "$(sed -n '/^    if: >-$/,/^    runs-on:/p' "$f" | sed '1d;$d' | tr -s ' \n' ' ')" = "$MO_RED_IF" ] || { echo "main-red.yml: another run than a push on main or the watch there counts" >&2; return 1; }
  grep -qxF "  group: main-red-\${{ github.event.workflow_run.path == '.github/workflows/flake-watch.yml' && 'watch' || github.event.workflow_run.path == '.github/workflows/full.yml' && 'push' || github.event.workflow_run.event }}" "$f" && grep -qx '  cancel-in-progress: false' "$f" || { echo "main-red.yml: a push's alert and the watch's can drop each other" >&2; return 1; }
  # main's own script at main's commit, never the triggering run's head: its
  # commit reaches the script as data, in one environment line.
  ! grep -vxF '          RUN_SHA: ${{ github.event.workflow_run.head_sha }}' "$f" | grep -E 'workflow_run\.head_(sha|commit)|pull_request_target|secrets\.' >/dev/null &&
    grep -qxF "          WATCH: \${{ github.event.workflow_run.path == '.github/workflows/flake-watch.yml' && github.event.workflow_run.id || '' }}" "$f" &&
    grep -qxF '          ref: ${{ github.sha }}' "$f" || return 1
  [ "$(grep -c '^ *uses: ' "$f")" = "$(grep -cE '^ *uses: [a-z0-9-]+/[a-z0-9-]+@[0-9a-f]{40} # v' "$f")" ] || { echo "main-red.yml: an action not pinned by commit" >&2; return 1; }
}
check "main red: workflow_run on every push workflow of main, an issue to write and jobs to start again, main's own script, pinned" mo_red_ok .github/workflows
mo_rplant() { rm -rf "$MO/wf" && cp -r .github/workflows "$MO/wf" && sed -i "$1" "$MO/wf/main-red.yml" && ! cmp -s "$MR" "$MO/wf/main-red.yml" && ! mo_red_ok "$MO/wf" 2>/dev/null; }
check "main red guard: a push workflow left out fails" mo_rplant '/^      - Full$/d'
check "main red guard: contents: write fails" mo_rplant 's/^      contents: read$/      contents: write/'
check "main red guard: the triggering run's head checked out fails" mo_rplant 's/^          ref: \${{ github.sha }}$/          ref: ${{ github.event.workflow_run.head_sha }}/'
check "main red guard: the run's commit put into the shell line fails" mo_rplant 's/^        run: scripts\/ci-main-red.sh$/        run: RUN_SHA=${{ github.event.workflow_run.head_sha }} scripts\/ci-main-red.sh/'
check "main red guard: any event's run counted fails" mo_rplant "s/ \&\& github.event.workflow_run.event == 'push')\$/)/"
check "main red guard: the watch on another branch counted fails" mo_rplant "s/^      github.event.workflow_run.head_branch == 'main' \&\& /      /"
check "main red guard: the watch's pull request runs counted fails" mo_rplant "/^      \&\& (github.event.workflow_run.event == 'schedule'/d"
check "main red guard: the flake watch left out fails" mo_rplant '/^      - Flake watch$/d'
check "main red guard: one group for both issues, where one waiting alert drops the other, fails" mo_rplant 's/^  group: main-red-.*/  group: main-red/'
check "main red guard: an alert cut short by the next fails" mo_rplant 's/^  cancel-in-progress: false$/  cancel-in-progress: true/'
check "main red guard: an action by tag fails" mo_rplant 's/actions\/checkout@[0-9a-f]\{40\} # v7.0.1/actions\/checkout@v7 # v7/'
rm -rf "$MO/wf" && cp -r .github/workflows "$MO/wf" && printf 'name: New push\non:\n  push:\n    branches: [main]\njobs: {}\n' >"$MO/wf/new.yml"
check "main red guard: a new push workflow of main not listed fails" not mo_red_ok "$MO/wf"

# scripts/ci-main-red.sh against a fake gh: main's commit H, its push runs,
# the open issues, each job's log; what it writes is recorded.
MRF="$MO/red"
mkdir -p "$MO/rbin"
cat >"$MO/rbin/gh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = api ] || exit 1
shift
m=GET jq="" body="" path=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) m="$2"; shift 2 ;;
    --jq) jq="$2"; shift 2 ;;
    --paginate) shift ;;
    -f | -F) body="$body $2"; [[ "$2" != body=@* ]] || cp "${2#body=@}" "$MRF/body.$m"; shift 2 ;;
    *) path="$1"; shift ;;
  esac
done
if [ "$m" != GET ]; then echo "$m $path$body" >>"$MRF/writes"; echo '{}'; exit 0; fi
f="$MRF/$(printf '%s' "$path" | tr '/?&=%' '_____')"
[ -f "$f" ] || { echo "gh: Not Found (HTTP 404): $path" >&2; exit 1; }
if [ -n "$jq" ]; then jq -r "$jq" "$f"; else cat "$f"; fi
EOF
chmod +x "$MO/rbin/gh"
export MRF
MR_H=b111111111111111111111111111111111111111
mrp() { printf '%s' "$1" | tr '/?&=%' '_____'; }
mrx() { printf '%s\n' "$2" >"$MRF/$(mrp "$1")"; }
mr_world() { # runs as "name|path|status|conclusion|id" ...: main's newest commit H's
  rm -rf "$MRF" && mkdir -p "$MRF" && : >"$MRF/writes"
  mrx "repos/lem-app/lem/commits/main" "{\"sha\":\"$MR_H\"}"
  mrx "repos/lem-app/lem/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100" '[]'
  mr_full "10|push|success|$MR_H"
  mr_runs "$MR_H" "$@"
}
mr_full() { # runs of full.yml, as "id|event|conclusion|sha[|status|attempt]" ...
  local r id ev c sha st at rows=()
  for r in "$@"; do
    IFS='|' read -r id ev c sha st at <<<"$r"
    [ "$c" = - ] && c=null || c="\"$c\""
    rows+=("{\"name\":\"Full\",\"path\":\".github/workflows/full.yml\",\"id\":$id,\"event\":\"$ev\",\"status\":\"${st:-completed}\",\"conclusion\":$c,\"run_attempt\":${at:-1},\"created_at\":\"2026-12-20T00:00:00Z\",\"head_branch\":\"main\",\"head_sha\":\"$sha\",\"head_repository\":{\"full_name\":\"lem-app/lem\"},\"html_url\":\"https://github.test/run/$id\"}")
  done
  mrx "repos/lem-app/lem/actions/workflows/full.yml/runs?branch=main&per_page=100" "{\"workflow_runs\":[$(IFS=,; echo "${rows[*]}")]}"
  # What GitHub answers when it is asked for the ended ones alone.
  jq '.workflow_runs |= map(select(.status == "completed"))' "$MRF/$(mrp "repos/lem-app/lem/actions/workflows/full.yml/runs?branch=main&per_page=100")" \
    >"$MRF/$(mrp "repos/lem-app/lem/actions/workflows/full.yml/runs?branch=main&status=completed&per_page=100")"
}
mr_runs() { # SHA, runs as mr_world's: that commit's push runs
  local sha="$1" r rows=() n p st c id
  shift
  for r in "$@"; do
    IFS='|' read -r n p st c id <<<"$r"
    [ "$c" = - ] && c=null || c="\"$c\""
    rows+=("{\"name\":\"$n\",\"path\":\"$p\",\"id\":$id,\"status\":\"$st\",\"conclusion\":$c,\"created_at\":\"2026-12-20T00:00:00Z\",\"head_branch\":\"main\",\"head_sha\":\"$sha\",\"head_repository\":{\"full_name\":\"lem-app/lem\"},\"html_url\":\"https://github.test/run/$id\"}")
  done
  mrx "repos/lem-app/lem/actions/runs?head_sha=$sha&event=push&per_page=100" "{\"workflow_runs\":[$(IFS=,; echo "${rows[*]}")]}"
}
mr_issue() { mrx "repos/lem-app/lem/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100" '[{"number":8,"title":"main is red","pull_request":{}},{"number":7,"title":"main is red"}]'; }
mr_job() { # run id, job id, name, conclusion, log
  local f="$MRF/$(mrp "repos/lem-app/lem/actions/runs/$1/jobs?filter=latest&per_page=50")"
  { [ -f "$f" ] && cat "$f" || echo '{"jobs":[]}'; } | jq -c --argjson id "$2" --arg n "$3" --arg c "$4" '.jobs += [{id: $id, name: $n, conclusion: $c}]' >"$f.x" && mv "$f.x" "$f"
  printf '%s\n' "$5" >"$MRF/$(mrp "repos/lem-app/lem/actions/jobs/$2/logs")"
}
mr() { PATH="$MO/rbin:$PATH" REPO=lem-app/lem RUN_SHA="${1:-$MR_H}" bash scripts/ci-main-red.sh >"$MRF/out" 2>&1; }
mr_wrote() { grep -q -- "$1" "$MRF/writes"; }
mr_none() { [ ! -s "$MRF/writes" ]; }

mr_world "Go|.github/workflows/go.yml|completed|failure|11" "E2E|.github/workflows/e2e.yml|completed|success|12"
mr_job 11 111 "go -race (engine, installer)" failure $'2026-12-20T00:00:01.000Z ok  \tlem/internal/x\n2026-12-20T00:00:02.000Z --- FAIL: TestHolderEvict (3.01s) ping @someone ```break```\n2026-12-20T00:00:03.000Z FAIL\tlem/internal/engine/holder'
mr_job 11 112 "go (harness tests)" success "fine"
mr
check "main red: a failed push run on main's newest commit opens the issue" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
check "... naming the workflow, its file, the commit and the failed job" bash -c 'grep -qF "## Go (.github/workflows/go.yml) on $2: failure" "$1" && grep -qF "### go -race (engine, installer): failure" "$1" && ! grep -qF "go (harness tests)" "$1"' _ "$MRF/body.POST" "$MR_H"
check "... with the failing test lines, no time stamps" bash -c 'grep -q "^--- FAIL: TestHolderEvict" "$1" && grep -q "^FAIL	lem/internal/engine/holder" "$1"' _ "$MRF/body.POST"
check "... a log's backquotes taken out: it cannot leave the code block" bash -c '[ "$(grep -c "\`\`\`" "$1")" = 2 ] && grep -qF "ping @someone break" "$1"' _ "$MRF/body.POST"
check "... and the @ of a log line only inside a code block" bash -c 'awk "/^\`\`\`/ {c = !c; next} !c && /@/ {f = 1} END {exit f}" "$1"' _ "$MRF/body.POST"
mr_issue
: >"$MRF/writes"
mr
check "main red: still red with the issue open: updated, not a second one" bash -c 'grep -q "^PATCH repos/lem-app/lem/issues/7 body=@" "$1" && ! grep -q "^POST" "$1"' _ "$MRF/writes"

mr_world "Go|.github/workflows/go.yml|completed|cancelled|11" "E2E|.github/workflows/e2e.yml|completed|success|12"
mr_issue
mr
check "main red: a cancelled run is not red: all ended, the issue closed" bash -c 'grep -q "^PATCH repos/lem-app/lem/issues/7 state=closed" "$1" && grep -q "^POST repos/lem-app/lem/issues/7/comments" "$1"' _ "$MRF/writes"
mr_world "Go|.github/workflows/go.yml|completed|success|11" "E2E|.github/workflows/e2e.yml|in_progress|-|12"
mr_issue
mr
check "main red: the newest commit green so far, a run still going: the issue stays as it is" mr_none
mr_world
mr_issue
mr
check "main red: no run yet on the newest commit: nothing changes" mr_none
mr_world "Go|.github/workflows/go.yml|completed|success|11" "E2E|.github/workflows/e2e.yml|completed|success|12"
mr
check "main red: green with no issue open: nothing written" mr_none
mr_world "Go|.github/workflows/go.yml|completed|timed_out|11"
mr_job 11 111 "go" timed_out "nothing useful"
mr
check "main red: a timed-out run is red" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
check "... a job with no test line says so" grep -qF "(no failing test line in the log)" "$MRF/body.POST"
mr_world "Go|.github/workflows/go.yml|completed|failure|11"
f="$MRF/$(mrp "repos/lem-app/lem/actions/runs?head_sha=$MR_H&event=push&per_page=100")"
jq -c '.workflow_runs[0].head_repository.full_name = "fork/lem"' "$f" >"$f.x" && mv "$f.x" "$f"
mr
check "main red: a run of another repository's branch named main never counts" mr_none

# A long run of failures: the body stays under GitHub's 65,536 characters,
# whole jobs only, the rest counted.
mr_world "Go|.github/workflows/go.yml|completed|failure|11"
mr_log="$(for i in $(seq 1 15); do printf -- '--- FAIL: TestLong%s (1.00s) %s\n' "$i" "$(head -c 280 /dev/zero | tr '\0' x)"; done)"
for i in $(seq 1 40); do mr_job 11 $((200 + i)) "go shard $i" failure "$mr_log"; done
mr
check "main red: 40 failed jobs: the issue opened" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
check "... its body under 65,536 characters" bash -c '[ "$(wc -m <"$1")" -lt 65536 ]' _ "$MRF/body.POST"
check "... whole jobs, then how many more" bash -c 'n="$(grep -c "^### go shard " "$1")"; [ "$n" -gt 0 ] && [ "$n" -lt 40 ] && grep -qx "+$((40 - n)) more failed jobs: see the runs above." "$1" && [ "$(grep -c "^\`\`\`" "$1")" = $((2 * n)) ]' _ "$MRF/body.POST"

# An older commit's run that ends red after main moved on.
MR_O=a222222222222222222222222222222222222222
mr_world "Go|.github/workflows/go.yml|in_progress|-|21"
mr_runs "$MR_O" "E2E|.github/workflows/e2e.yml|completed|failure|12" "Go|.github/workflows/go.yml|completed|success|11"
mr_job 12 121 "e2e (chromium:4/6)" failure $'  1) [chromium] \u203a specs/long.spec.ts:12:1 \u203a soak\n  1 failed'
mr "$MR_O"
check "main red: commit N red after N+1 landed, N+1 still running: reported" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
check "... naming N's run" grep -qF "## E2E (.github/workflows/e2e.yml) on $MR_O: failure" "$MRF/body.POST"
mr_world "Go|.github/workflows/go.yml|completed|success|21" "E2E|.github/workflows/e2e.yml|completed|success|22"
mr_runs "$MR_O" "E2E|.github/workflows/e2e.yml|completed|failure|12"
mr_job 12 121 "e2e (chromium:4/6)" failure "  1 failed"
mr_issue
mr "$MR_O"
check "main red: commit N red, N+1 already wholly green: not reported, the open issue closed" \
  bash -c 'grep -q "^PATCH repos/lem-app/lem/issues/7 state=closed" "$1" && ! grep -q "body=@" "$1"' _ "$MRF/writes"
mr_world "Go|.github/workflows/go.yml|in_progress|-|21"
mr_runs "$MR_O" "E2E|.github/workflows/e2e.yml|completed|failure|12"
f="$MRF/$(mrp "repos/lem-app/lem/actions/runs?head_sha=$MR_O&event=push&per_page=100")"
jq -c '.workflow_runs[0].head_branch = "other"' "$f" >"$f.x" && mv "$f.x" "$f"
mr "$MR_O"
check "main red: an older commit's red run of another branch never counts" mr_none
mr_world "Go|.github/workflows/go.yml|completed|success|21"
mr_rs() { PATH="$MO/rbin:$PATH" REPO=lem-app/lem RUN_SHA='$(touch /tmp/main-only/pwned)' bash scripts/ci-main-red.sh >/dev/null 2>&1; [ $? = 2 ] && [ ! -e "$MO/pwned" ]; }
check "main red: a run commit not of a commit's form is refused, never run" mr_rs

# full.yml, one run of which stands for several merges. In a repository of its
# own: the last green commit, a merge that touches documents, one that touches
# the engine.
MRG="$MO/repo"
mr_git() { /usr/bin/git -C "$MRG" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@"; }
mkdir -p "$MRG/scripts" "$MRG/docs" "$MRG/internal/engine" && mr_git init -q -b main
cp -r scripts/ci-main-red.sh scripts/ci-paths.sh scripts/ci-table.txt scripts/lib "$MRG/scripts/"
mr_commit() { mr_git add -A && mr_git commit -qm "$1" && mr_git rev-parse HEAD; }
MR_G="$(mr_commit 'the last green one')"
echo a >"$MRG/docs/a.md"; mr_commit 'words `alone`' >/dev/null
echo a >"$MRG/internal/engine/a.go"; MR_R="$(mr_commit 'the engine')"
mr_in() { (cd "$MRG" && PATH="$MO/rbin:/usr/bin:$PATH" REPO=lem-app/lem RUN_SHA="$MR_R" bash scripts/ci-main-red.sh) >"$MRF/out" 2>&1; }
mr_full_red() { # full.yml's newest run ends as this, on the engine's commit
  mr_world "CI|.github/workflows/ci.yml|completed|success|11"
  mr_runs "$MR_R" "CI|.github/workflows/ci.yml|completed|success|13"
  mr_full "20|push|$1|$MR_R" "10|${2:-push}|success|$MR_G"
  mr_job 20 201 "go / go -race (engine, installer)" failure "--- FAIL: TestEngine (0.01s)"
  mr_job 20 202 "full verdict" failure "1 failed"
}
for c in failure timed_out startup_failure; do
  mr_full_red "$c"; mr_in
  check "main red: full.yml ended $c: the issue opened" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
done
# Red once: its failed jobs run again, once, and the queue stays open.
MR_AGAIN='^POST repos/lem-app/lem/actions/runs/20/rerun-failed-jobs$'
mr_again() { mr_wrote "$MR_AGAIN" && [ "$(grep -c rerun "$MRF/writes")" = 1 ]; }
mr_no_again() { ! mr_wrote rerun; }
mr_body() { grep -qF -- "$1" "$MRF/body.POST"; }
mr_full_red failure; mr_in
check "main red: full.yml red on its first attempt: its failed jobs started again, once, and the issue says so" eval 'mr_again && mr_body "started again, once" && ! mr_body "gh pr revert"'
mr_full_red failure; mr_full "20|push|failure|$MR_R|completed|2" "10|push|success|$MR_G"; mr_in
check "... red on its second: never a third" mr_no_again
mr_full_red failure; mr_full "30|push|-|$MR_H|in_progress" "20|push|failure|$MR_R" "10|push|success|$MR_G"; mr_in
check "... a newer full run going: that is the second try" eval 'mr_no_again && mr_body "A newer full run is going"'
mr_full_red startup_failure; mr_in
check "... one that never started has no job to start again" mr_no_again
mr_full_red success; mr_in
check "... a green one is left alone" mr_no_again
mr_refused() { mr_full_red failure; sed 's/^if \[ "\$m" != GET \]; then/[[ "$path" != *rerun* ]] || exit 1\n&/' "$MO/rbin/gh" >"$MO/rbin/gh.x" && cp "$MO/rbin/gh" "$MO/gh.keep" && chmod +x "$MO/rbin/gh.x" && mv "$MO/rbin/gh.x" "$MO/rbin/gh"; mr_in; mv "$MO/gh.keep" "$MO/rbin/gh"; }
mr_refused
check "... GitHub refusing it: the issue says to do it by hand" mr_body "gh run rerun 20 --failed"
mr_full_red failure; mr_full "20|push|failure|$MR_R|completed|2" "10|push|success|$MR_G"; mr_in
check "... it says the queue is shut and the way in for the revert" eval 'mr_body "The merge queue is shut" && mr_body "gh pr revert" && mr_body "fixes-main"'
check "... the last green run's commit" mr_body "Merged since the last green full run ($MR_G)"
mr_reaches() { [ "$(grep -A1 -F "$1" "$MRF/body.POST" | sed -n 's/^    reaches: //p')" = "$2" ]; }
check "... each merge since with the failed jobs its paths reach" eval 'mr_reaches "the engine" "go / go -race (engine, installer)" && mr_reaches "words alone" "none of the failed jobs"'
check "... and the job's failing test" mr_body "--- FAIL: TestEngine"
# What GitHub answered for the jobs of run 52912167751, which a newer one replaced
# while it waited, and of 52961152795, one job of which hit its time limit (cut to
# what is read).
MR_REPLACED='{"total_count":0,"jobs":[]}'
MR_CUT='{"total_count":3,"jobs":[
  {"id":163974043380,"name":"e2e / e2e (firefox:1/3 webkit:1/3)","conclusion":"cancelled","steps":[{"name":"Checkout","conclusion":"success"},{"name":"Run the end-to-end harness (scripts/e2e.sh, these lanes)","conclusion":"cancelled"}]},
  {"id":164015987516,"name":"e2e / e2e verdict","conclusion":"skipped","steps":[]},
  {"id":164022274430,"name":"full verdict","conclusion":"failure","steps":[{"name":"Every suite passed","conclusion":"failure"}]}]}'
mr_cancelled() { # the jobs of full.yml's newest run, which ended cancelled
  mr_full_red cancelled
  mrx "repos/lem-app/lem/actions/runs/20/jobs?filter=latest&per_page=50" "$1"
  echo "2026-12-31T13:32:59.1Z ##[error]The operation was canceled." >"$MRF/$(mrp "repos/lem-app/lem/actions/jobs/163974043380/logs")"
}
mr_cut_told() { mr_cancelled "$MR_CUT"; mr_in; mr_wrote "^POST repos/lem-app/lem/issues title=main is red"; }
mr_replaced_quiet() { mr_cancelled "$MR_REPLACED"; mr_issue; mr_in; mr_wrote "^PATCH repos/lem-app/lem/issues/7 state=closed" && ! mr_wrote "body=@"; }
mr_without() { # a sed that takes the rule out, a test: then it fails
  local rc=0
  sed -i "$1" "$MRG/scripts/ci-main-red.sh" && ! cmp -s scripts/ci-main-red.sh "$MRG/scripts/ci-main-red.sh" && { "$2" && rc=1; true; } || rc=1
  cp scripts/ci-main-red.sh "$MRG/scripts/"
  return "$rc"
}
check "main red: a full run whose job hit its time limit, which ends cancelled: the issue opened" mr_cut_told
check "... naming the job" mr_body "### e2e / e2e (firefox:1/3 webkit:1/3): cancelled"
check "... and its jobs started again" mr_again
check "main red plant: ... and nobody is told where it is read as replaced" mr_without 's/ran="\$(jobs_ran .*$/ran=""/' mr_cut_told
check "main red: a full run that a newer merge replaced says nothing: the green one before it decides" mr_replaced_quiet
check "main red plant: ... and it is told where it is read as red" mr_without 's/ran="\$(jobs_ran .*$/ran=x/' mr_replaced_quiet
mr_cancelled "${MR_CUT/e2e \/ e2e (firefox:1\/3 webkit:1\/3)/go \/ go -race (engine, installer)}"; mr_in
check "main red: ... and the merge whose paths reach the job stopped" mr_reaches "the engine" "go / go -race (engine, installer)"
mr_cancelled "$MR_CUT"; mr_full "20|push|cancelled|$MR_R|completed|2" "10|push|success|$MR_G"; mr_issue; mr_in
check "main red: its second attempt cut short too: the issue updated" mr_wrote "^PATCH repos/lem-app/lem/issues/7 body=@"
mr_cancelled "$MR_CUT"; mr_full "30|push|success|$MR_R" "20|push|cancelled|$MR_R"; mr_issue; mr_in
check "main red: a green run after the one cut short closes the issue" mr_wrote "^PATCH repos/lem-app/lem/issues/7 state=closed"
mr_full_red success; mr_issue; mr_in
check "main red: full.yml green again closes the issue" mr_wrote "^PATCH repos/lem-app/lem/issues/7 state=closed"
mr_full_red failure; mr_issue; mr_in
check "main red: while full.yml's newest is red, green pushes of the rest do not close it" eval 'mr_wrote "^PATCH repos/lem-app/lem/issues/7 body=@" && ! mr_wrote "state=closed"'
mr_full_red failure; mr_full "20|pull_request|failure|$MR_R" "10|schedule|success|$MR_G"; mr_in
check "main red: a full run of another event never counts" mr_none
for a in "-|$MR_R|in_progress|2" "cancelled|$MR_R|completed|2"; do
  mr_full_red failure; mr_full "20|push|$a" "10|push|success|$MR_G"; mr_issue; mr_in
  check "main red: the red run started again (${a%%|*}) does not close the issue" mr_none
done
