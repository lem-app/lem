#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Each pull request event, planted: whether a Gate run starts. Only code
# events start one (the ruleset reads the newest Gate run on a head, so a run
# for a label or an edit would have to hold a whole gate). The full-ci label
# counts from the next run's plan, which reads it live; a title edit is
# checked in the queue on the message main gets; a new base, by the queue's
# run on it.
declare -F not >/dev/null || not() { ! "$@"; }
GY=.github/workflows/gate.yml
types_of() { sed -n 's/^    types: \[\(.*\)\]$/\1/p' "$1" | tr -d ' ' | tr ',' '\n'; }
gate_starts() { types_of "$GY" | grep -x "$1" >/dev/null; }
check "event: opened starts one Gate run" gate_starts opened
check "event: opened with a label: the label starts no second run" not gate_starts labeled
check "event: opened with full-ci: one run, whose plan reads the label live" \
  bash -c '! grep -qx labeled <<<"$1" && grep -qxF "        run: scripts/pr-now.sh | tee -a \"\$GITHUB_OUTPUT\"" "$2"' _ "$(types_of "$GY")" "$GY"
check "event: full-ci added later: no run until a push or a re-run" not gate_starts labeled
check "event: full-ci removed: the same" not gate_starts unlabeled
check "event: an unrelated label: nothing runs" not gate_starts labeled
check "event: the title or body edited: nothing runs" not gate_starts edited
check "event: the base changed: nothing runs on the pull request" not gate_starts edited
check "event: synchronize starts one Gate run" gate_starts synchronize
check "event: reopened and ready_for_review start a Gate run" bash -c 'grep -qx reopened <<<"$1" && grep -qx ready_for_review <<<"$1"' _ "$(types_of "$GY")"
check "event: no workflow takes a label or an edit (pull_request_target neither)" \
  bash -c '! grep -lE "^ +types:.*(labeled|edited)|^  pull_request_target:" .github/workflows/*.yml | grep -q .'
# A re-run of all jobs runs the plan again (it has no condition), so its live
# read sees the label; a re-run of failed jobs keeps a green plan's outputs.
check "gate.yml: the plan runs on every attempt (no condition), the label step on every pull request" \
  bash -c '! sed -n "/^  plan:\$/,/^    steps:\$/p" "$1" | grep -q "^    if:"' _ "$GY"

# A fake gh for pr-now.sh: the pull request's base and labels.
GA=/tmp/ga
GABIN=/tmp/ga-bin
mkdir -p "$GABIN"
cat >"$GABIN/gh" <<'EOF2'
#!/usr/bin/env bash
S="$GA"; shift; p="$1"; shift; jqx=.; [ "${1:-}" = --jq ] && jqx="$2"
f="$(cat "$S/fail" 2>/dev/null || echo 0)"; [ "$f" = 0 ] || { echo $((f - 1)) >"$S/fail"; exit 1; }
[ "$p" = repos/o/r/pulls/7 ] || { echo "fake gh: $p" >&2; exit 1; }
j="$(jq -n --arg b "$(cat "$S/base")" --arg t "$(cat "$S/title")" --argjson f "$(cat "$S/full")" '{base: {ref: $b}, title: $t, labels: ([{name: "bug"}] + (if $f then [{name: "full-ci"}] else [] end))}')"
jq -r "$jqx" <<<"$j"
EOF2
printf '#!/bin/sh\nexit 0\n' >"$GABIN/sleep"
chmod +x "$GABIN/gh" "$GABIN/sleep"
ga_state() { rm -rf "$GA" && mkdir -p "$GA" && echo main >"$GA/base" && echo "$1" >"$GA/full" && echo "engine: a fix" >"$GA/title"; }

# pr-now.sh (gate.yml's plan): the label and the base as they are now.
pn() { GA="$GA" PATH="$GABIN:$PATH" REPO=o/r PR=7 EVENT_BASE="$1" ATTEMPT="${2:-2}" bash scripts/pr-now.sh 2>/dev/null; }
ga_state true
check "pr-now: full-ci on, run again: full_label=true" test "$(pn main 2)" = full_label=true
check "pr-now: full-ci on, a push's own run: full_label=false" test "$(pn main 1)" = full_label=false
check "pr-now: ... and it says what runs the full tier" eval 'GA="$GA" PATH="$GABIN:$PATH" REPO=o/r PR=7 EVENT_BASE=main ATTEMPT=1 bash scripts/pr-now.sh 2>&1 >/dev/null | grep -F "full-ci is on: \"Re-run all jobs\" runs the full tier" >/dev/null'
check "pr-now: no attempt named: fails, no plan" not pn main 0
echo false >"$GA/full"
check "pr-now: full-ci off: full_label=false" test "$(pn main)" = full_label=false
check "pr-now: the base changed since the event: fails, no plan" not pn release
check "pr-now: the base changed since the event: nothing on stdout" test -z "$(pn release || true)"
# "Re-run all jobs" runs the plan again: the label added since is read.
echo true >"$GA/full"
check "pr-now: read again after full-ci was added: full_label=true" test "$(pn main)" = full_label=true
echo false >"$GA/full"
# On a runner the warning goes to stderr: stdout is the step's $GITHUB_OUTPUT.
check "pr-now: on a runner, a changed base fails with an error annotation, off stdout" bash -c '
  o="$(GITHUB_ACTIONS=true GA="$1" PATH="$2:$PATH" REPO=o/r PR=7 EVENT_BASE=release ATTEMPT=1 bash scripts/pr-now.sh 2>/tmp/ga-err)" && exit 1
  [ -z "$o" ] && grep -q "^::error title=The base changed since this run began::" /tmp/ga-err' _ "$GA" "$GABIN"
echo 2 >"$GA/fail"
check "pr-now: GitHub fails twice, then answers: read on the third try" test "$(pn main)" = full_label=false
echo 3 >"$GA/fail"
check "pr-now: GitHub fails three times: fails, no plan" not pn main
rm -f "$GA/fail"
echo "engine: a fix [skip ci]" >"$GA/title"
check "pr-now: a title that skips CI, read live, refuses" not pn main
echo "engine: a fix" >"$GA/title"
check "pr-now: the title fixed and read again passes" test "$(pn main)" = full_label=false
# The step as gate.yml runs it (shell: bash is -eo pipefail): pr-now.sh's
# failure fails the plan through the tee.
plan_step() { # the title file's text
  local run
  run="$(awk '/^        id: now$/ {p = 1} p && /^        run: / {sub(/^        run: /, ""); print; exit}' "$GY")"
  awk '/^        id: now$/ {p = 1} p {print} p && /^        run: / {exit}' "$GY" | grep -xF '        shell: bash' >/dev/null || return 2
  echo "$1" >"$GA/title"
  (export GA PATH="$GABIN:$PATH" REPO=o/r PR=7 EVENT_BASE=main ATTEMPT=1 GITHUB_OUTPUT=/tmp/ga-out; : >/tmp/ga-out
    bash --noprofile --norc -eo pipefail -c "$run" >/dev/null 2>&1)
}
plan_fails() { plan_step "$1"; [ $? = 1 ]; }
check "gate.yml plan step: a title that skips CI fails the plan" plan_fails "engine: a fix [skip ci]"
check "gate.yml plan step: a plain title passes it" plan_step "engine: a fix"
check "gate.yml: no step reads the title from the event (a re-run would keep it)" not grep -q 'event.pull_request.title' "$GY"
SLEEPBIN=/tmp/ga-nosleep
mkdir -p "$SLEEPBIN"
printf '#!/bin/sh\nexit 1\n' >"$SLEEPBIN/gh"; printf '#!/bin/sh\nexit 0\n' >"$SLEEPBIN/sleep"; chmod +x "$SLEEPBIN/gh" "$SLEEPBIN/sleep"
check "pr-now: GitHub unreadable: fails after its tries, no plan" not bash -c 'PATH="$1:$PATH" REPO=o/r PR=7 EVENT_BASE=main ATTEMPT=1 bash scripts/pr-now.sh >/dev/null 2>&1' _ "$SLEEPBIN"
pr_now_step() {
  awk '/^        id: now$/ {p = 1} p {print} p && /^        run: / {exit}' "$1" >/tmp/ga-step
  grep -qxF "        if: github.event_name == 'pull_request'" /tmp/ga-step &&
    grep -qxF '          EVENT_BASE: ${{ github.event.pull_request.base.ref }}' /tmp/ga-step &&
    grep -qxF '          ATTEMPT: ${{ github.run_attempt }}' /tmp/ga-step &&
    grep -qxF '        run: scripts/pr-now.sh | tee -a "$GITHUB_OUTPUT"' /tmp/ga-step &&
    grep -qxF "          FULL_LABEL: \${{ github.event_name == 'pull_request' && steps.now.outputs.full_label == 'true' }}" "$1" &&
    grep -qxF "        if: steps.now.outputs.full_label == 'true'" "$1" &&
    grep -qxF '      - name: The full-ci label is on' "$1"
}
check "gate.yml: the plan reads the label and base now (pr-now.sh), and marks a full-ci plan with a step" pr_now_step "$GY"

# The queue checks the message main gets: a title edited after the pull
# request's run, into one that skips CI, is refused there.
QT=/tmp/qt
rm -rf "$QT" && mkdir -p "$QT"
qt() { /usr/bin/git -C "$QT" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
qt init -q && qt commit -q --allow-empty -m base
QT_BASE="$(/usr/bin/git -C "$QT" rev-parse HEAD)"
mkdir -p "$QT/scripts" && cp scripts/check-pr-title.sh "$QT/scripts/"
awk '/^      - name: No queue commit.s message skips main.s CI/ {p = 1} p && /^        run: \|$/ {r = 1; next} r && !/^          / {exit} r {sub(/^          /, ""); print}' "$GY" >/tmp/qt-step.sh
qstep() { (cd "$QT" && BASE="$1" PATH=/usr/bin:/bin bash -e /tmp/qt-step.sh >/dev/null 2>&1); }
check "gate.yml queue title step: taken from gate.yml" grep -q 'check-pr-title.sh' /tmp/qt-step.sh
qt commit -q --allow-empty -m "$(printf 'Merge pull request #1 from o/b\n\nengine: a fix')"
check "gate.yml queue title step: a merge commit of a plain title passes" qstep "$QT_BASE"
check "gate.yml queue title step: nothing between base and head fails" not qstep "$(/usr/bin/git -C "$QT" rev-parse HEAD)"
qt commit -q --allow-empty -m "$(printf 'Merge pull request #2 from o/c\n\nengine: a fix [skip ci]')"
check "gate.yml queue title step: a message that skips CI fails" not qstep "$QT_BASE"
check "gate.yml queue title step: a base that is not a commit id fails" not qstep main

# A replaced queue group's job stops at its first step: no later step runs,
# not even one that runs after a failure (logs, summaries, the dashboard's
# checks). GitHub has no way for a step to end its job as cancelled or
# skipped, so the job stays failed, as the run it belonged to is dead.
LIVE_SUITES="gate e2e runtime-e2e go bundle installer macos macos-installer burn-in"
live_stops() { # the workflows directory
  local d="$1" f bad
  for f in $LIVE_SUITES; do
    bad="$(grep -nE '^ {8,}if: .*(cancelled\(\)|always\(\)|failure\(\))' "$d/$f.yml" | grep -v "steps.live.outcome != 'failure' }}\$" || true)"
    [ -z "$bad" ] || { echo "$f.yml: a step that runs after the queue check fails: $bad" >&2; return 1; }
  done
}
live_block_ifs_file() { ! grep -nE '^ {8,}if: *[>|]' "$@" >&2; }
live_block_ifs() { live_block_ifs_file $(for f in $LIVE_SUITES; do echo "$1/$f.yml"; done); }
check "queue: no step condition is a block scalar (which the check above could not read)" live_block_ifs .github/workflows
printf '      - name: x\n        if: >-\n          always()\n        run: true\n' >/tmp/lsb.yml
check "queue guard: a multi-line if is caught" not live_block_ifs_file /tmp/lsb.yml
check "queue: no step runs after its group's check found the group replaced" live_stops .github/workflows
LS=/tmp/ls
lsplant() { rm -rf "$LS" && cp -r .github/workflows "$LS" && sed -i "$2" "$LS/$1" && ! cmp -s ".github/workflows/$1" "$LS/$1" && ! live_stops "$LS" 2>/dev/null; }
check "queue guard: a dashboard step back on !cancelled() alone fails" lsplant gate.yml "0,/ \&\& steps.live.outcome != 'failure' }}\$/s// }}/"
check "queue guard: an upload on failure() alone fails" lsplant installer.yml "s/if: \${{ failure() \&\& steps.live.outcome != 'failure' }}/if: failure()/"
check "dashboard.yml: its checkout drops its token" bash -c 'grep -A2 "uses: actions/checkout@" "$1" | grep -qx "          persist-credentials: false"' _ .github/workflows/dashboard.yml

# queue-entries.sh (gate.yml's plan in the queue): each entry's pull request
# run tested the queue's base. Against a fake gh, in a queue group of two.
QE=/tmp/qe
QEBIN=/tmp/qe-bin
rm -rf "$QE" /tmp/qe-origin.git "$QEBIN" && mkdir -p "$QE/w" "$QEBIN"
qe() { /usr/bin/git -C "$QE/w" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
qe init -q -b main && qe commit -q --allow-empty -m base
/usr/bin/git init -q --bare /tmp/qe-origin.git && qe push -q /tmp/qe-origin.git main && qe remote add origin /tmp/qe-origin.git && qe fetch -q origin
for n in 1 2; do
  qe checkout -q -b "b$n" main && qe commit -q --allow-empty -m "pr $n" && /usr/bin/git -C "$QE/w" rev-parse HEAD >"$QE/head.$n"
done
qe checkout -q --detach main
qe merge -q --no-ff -m "$(printf 'Merge pull request #1 from o/b1\n\nengine: one')" b1
qe merge -q --no-ff -m "$(printf 'Merge pull request #2 from o/b2\n\nengine: two')" b2
cat >"$QEBIN/gh" <<'EOF2'
#!/usr/bin/env bash
S=/tmp/qe; shift; asked="$*"
[ -f "$S/down" ] && exit 1
p="$1"; shift
case "$p" in graphql) k=graphql ;; */runs*) k=runs ;; *) k=pulls ;; esac
f="$(cat "$S/fail.$k" 2>/dev/null || echo 0)"; [ "$f" = 0 ] || { echo $((f - 1)) >"$S/fail.$k"; exit 1; }
if [ "$p" = graphql ]; then
  n=""; jqx=.; while [ $# -gt 0 ]; do case "$1" in -F) [[ "$2" == n=* ]] && n="${2#n=}"; shift 2 ;; --jq) jqx="$2"; shift 2 ;; *) shift 2 ;; esac; done
  c="$(cat "$S/changed.$n" 2>/dev/null || true)"
  # "itself TIME": GitHub's own move, given to a query that asks for that event.
  [[ "$c" != "itself "* ]] || { c="${c#itself }"; [[ "$asked" == *AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT* ]] || c=""; }
  j="$(jq -n --arg c "$c" '{data: {repository: {pullRequest: {timelineItems: {nodes: (if $c == "" then [] else [{createdAt: $c}] end)}}}}}')"
else
  jqx="$2"
  case "$p" in
    repos/o/r/pulls/*) n="${p##*/}"; j="$(jq -n --arg h "$(cat "$S/head.$n")" --arg b "$(cat "$S/prbase.$n" 2>/dev/null || echo main)" '{head: {sha: $h}, base: {ref: $b}}')" ;;
    repos/o/r/actions/workflows/gate.yml/runs*)
      h="${p#*head_sha=}"; h="${h%%&*}"; n="$(grep -lx "$h" "$S"/head.* | sed 's/.*head\.//')"
      c="$(cat "$S/created.$n" 2>/dev/null || true)"
      r="$(cat "$S/rerun.$n" 2>/dev/null || true)"
      j="$(jq -n --arg c "$c" --arg r "$r" '{workflow_runs: (if $c == "" then [] else [{id: 5, created_at: $c, run_attempt: (if $r == "" then 1 else 2 end), run_started_at: (if $r == "" then $c else $r end), updated_at: (if $r == "" then $c else $r end)}] end)}')" ;;
    *) echo "fake gh: $p" >&2; exit 1 ;;
  esac
fi
jq -r "$jqx" <<<"$j"
EOF2
printf '#!/bin/sh\nexit 0\n' >"$QEBIN/sleep"
chmod +x "$QEBIN/gh" "$QEBIN/sleep"
qe_run() { (cd "$QE/w" && PATH="$QEBIN:/usr/bin:/bin" REPO=o/r BASE_REF=refs/heads/main bash "$REPO_ROOT_QE/scripts/queue-entries.sh" >/dev/null 2>&1); }
REPO_ROOT_QE="$PWD"
qe_reset() { rm -f "$QE"/created.* "$QE"/changed.* "$QE"/prbase.* "$QE"/rerun.* "$QE"/fail.* "$QE/down"; echo 2026-12-20T10:00:00Z >"$QE/created.1"; echo 2026-12-20T11:00:00Z >"$QE/created.2"; }
qe_reset
check "queue-entries: two entries, each run on its base, never retargeted: passes" qe_run
echo 2026-12-20T09:00:00Z >"$QE/changed.2"
check "queue-entries: a retarget before the run: passes (the run tested the new base)" qe_run
echo 2026-12-20T11:30:00Z >"$QE/changed.2"
check "queue-entries: the second entry retargeted after its run: refused" not qe_run
echo "itself 2026-12-20T11:30:00Z" >"$QE/changed.2"
check "queue-entries: ... by GitHub itself, when the branch below it merged: refused" not qe_run
qe_reset; echo 2026-12-20T10:00:00Z >"$QE/changed.1"
check "queue-entries: retargeted the same second as its run: refused" not qe_run
qe_reset; rm "$QE/created.1"
check "queue-entries: an entry with no pull request Gate run: refused" not qe_run
qe_reset; : >"$QE/down"
check "queue-entries: GitHub unreadable: refused" not qe_run
for k in pulls runs graphql; do
  qe_reset; echo 2 >"$QE/fail.$k"
  check "queue-entries: the $k call fails twice, then answers: passes" qe_run
  qe_reset; echo 3 >"$QE/fail.$k"
  check "queue-entries: the $k call fails three times: refused" not qe_run
done
# A re-run keeps its run's creation time: one started after a retarget
# still tested the old base (the event's), and is refused.
qe_reset; echo 2026-12-20T11:30:00Z >"$QE/changed.2"; echo 2026-12-20T11:45:00Z >"$QE/rerun.2"
check "queue-entries: re-run after a retarget (same created time): refused" not qe_run
qe_reset; echo release >"$QE/prbase.2"
check "queue-entries: an entry whose pull request is on another base: refused" not qe_run
qe_reset; cp "$QE/head.1" "$QE/head.keep"; echo 0000000000000000000000000000000000000001 >"$QE/head.1"
check "queue-entries: a pull request whose head is not the entry's: refused" not qe_run
mv "$QE/head.keep" "$QE/head.1"
# The queue's first-parent line holds only pull request merge commits.
qe_reset; qe commit -q --allow-empty -m "engine: pushed straight"
check "queue-entries: a non-merge commit on the first-parent line: refused" not qe_run
qe reset -q --hard HEAD~1
QE_HEAD="$(/usr/bin/git -C "$QE/w" rev-parse HEAD)"
qe checkout -q -b b3 main && qe commit -q --allow-empty -m "pr 3" && /usr/bin/git -C "$QE/w" rev-parse HEAD >"$QE/head.3"
qe checkout -q --detach "$QE_HEAD"
qe merge -q --no-ff -m "$(printf 'Merge branch b3\n\nengine: three')" b3
echo 2026-12-20T12:00:00Z >"$QE/created.3"
check "queue-entries: a merge whose subject names no pull request: refused" not qe_run
qe reset -q --hard HEAD~1
qe_reset
check "queue-entries: the group back as it was: passes" qe_run
check "gate.yml: the queue's plan runs queue-entries.sh, after the base branch is fetched" bash -c '
  a="$(grep -n "run: scripts/queue-entries.sh$" "$1" | cut -d: -f1)"; b="$(grep -n "git fetch --no-tags origin" "$1" | cut -d: -f1)"
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" -gt "$b" ] && grep -qxF "          BASE_REF: \${{ github.event.merge_group.base_ref }}" "$1"' _ "$GY"
