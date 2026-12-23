#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 31-
# Sourced by scripts/test/harness-test.sh; not run alone.

# scripts/rollup.sh on a real git: a bare origin whose refs/pull/N/head are the
# pull requests, a clone it runs in, and a made-up GitHub ($RU/pr/N.json each).
RU=/tmp/ru
rg() { /usr/bin/git -c user.name=t -c user.email=t@example.invalid "$@"; }
ru_world() { # main; #1 a doc, #2 the engine, #3 like #2 on the same line, #4 CI, #5 on #2's branch, #6 a dashboard file
  rm -rf "$RU" && mkdir -p "$RU/bin" "$RU/pr"
  /usr/bin/git init -q --bare "$RU/origin.git"
  /usr/bin/git clone -q "$RU/origin.git" "$RU/work" 2>/dev/null
  cp -r scripts "$RU/work/scripts"
  (
    cd "$RU/work" || exit 1
    rg config user.name t; rg config user.email t@example.invalid
    rg checkout -q -b main
    echo scripts/ >.git/info/exclude
    mkdir -p docs internal/engine web/dashboard/src .github
    echo a >docs/a.md; printf 'one\ntwo\n' >internal/engine/x.go; echo x >web/dashboard/src/a.tsx; echo c >.github/c.yml
    rg add -A; rg commit -q -m base; rg push -q origin main
  )
  ru_pr 1 main doc docs/a.md 'more words'
  ru_pr 2 main engine internal/engine/x.go 'one\nTWO'
  ru_pr 3 main clash internal/engine/x.go 'one\nthree'
  ru_pr 4 main ci .github/c.yml 'd'
  ru_pr 5 engine stacked internal/engine/y.go 'package engine'
  ru_pr 6 main dash web/dashboard/src/a.tsx 'y'
  ln -s /usr/bin/git "$RU/bin/git"
  cat >"$RU/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$RU/calls"
q="" n="$3"
a=("$@")
for ((i = 0; i < $#; i++)); do case "${a[$i]}" in -q) q="${a[$((i + 1))]}" ;; --head) head="${a[$((i + 1))]}" ;; --body-file) body="${a[$((i + 1))]}" ;; --title) title="${a[$((i + 1))]}" ;; esac; done
case "$1 $2" in
  "pr view") [ ! -f "$RU/unread" ] || { cat "$RU/unread"; [ -s "$RU/unread" ]; exit; }; jq '{isCrossRepository: false} + .' "$RU/pr/$n.json" | jq -r "$q" ;;
  "pr list") [ ! -f "$RU/unlisted" ] || exit 1
    for f in "$RU"/pr/*.json; do jq --arg n "$(basename "$f" .json)" '{number: ($n | tonumber), isCrossRepository: false} + .' "$f"; done | jq -s 'map(select(.state == "OPEN"))' | jq -r "$q" ;;
  "api graphql") n="$(grep -oE 'n=[0-9]+' <<<"$*" | cut -c3-)"
    jq -n --arg s "$(cat "$RU/entry.$n" 2>/dev/null)" '{data: {repository: {pullRequest: {mergeQueueEntry: (if $s == "" then null else {state: $s} end)}}}}' | jq -r "$q" ;;
  "pr create")
    n=90; while [ -f "$RU/pr/$n.json" ]; do n=$((n + 1)); done
    oid="$(/usr/bin/git -C "$RU/origin.git" rev-parse "refs/heads/$head")" || exit 1
    /usr/bin/git -C "$RU/origin.git" update-ref "refs/pull/$n/head" "$oid"
    jq -n --arg h "$head" --arg o "$oid" --arg t "$title" '{state: "OPEN", isDraft: false, baseRefName: "main", headRefName: $h, headRefOid: $o, title: $t}' >"$RU/pr/$n.json"
    cp "$body" "$RU/body"
    echo "https://github.com/o/r/pull/$n" ;;
  "pr close") echo "$n" >>"$RU/closed"; jq '.state = "CLOSED"' "$RU/pr/$n.json" >"$RU/x" && mv "$RU/x" "$RU/pr/$n.json" ;;
  "run list") case "$*" in *"--event pull_request"*) jq -r "$q" "$RU/gates" ;; *) jq -r "$q" "$RU/runs" ;; esac ;;
  "run cancel") echo "$n" >>"$RU/cancelled" ;;
  "run view") case "$*" in *--log-failed*) cat "$RU/log" ;; *) jq -r "$q" "$RU/jobs" ;; esac ;;
  *) exit 1 ;;
esac
EOF
  # The queue: merges the batch into main and GitHub marks the members it
  # names merged, or, with RU_RED, puts it out again.
  cat >"$RU/queue.sh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$RU/queued"
[ -z "${RU_IDLE:-}" ] || exit 0
[ -z "${RU_THEN:-}" ] || eval "$RU_THEN"
[ -z "${RU_RED:-}" ] || exit 1
for n in "$@"; do :; done
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
g() { /usr/bin/git -C "$RU/origin.git" "$@"; }
g update-ref refs/heads/main "$(g commit-tree "refs/pull/$n/head^{tree}" -p refs/heads/main -p "refs/pull/$n/head" -m "Merge pull request #$n from x")"
for m in ${RU_MARKS-1 2 6}; do jq '.state = "MERGED"' "$RU/pr/$m.json" >"$RU/x" && mv "$RU/x" "$RU/pr/$m.json"; done
EOF
  chmod +x "$RU/bin/gh" "$RU/queue.sh"
  echo '[]' >"$RU/gates"; echo '[]' >"$RU/runs"
}
ru_pr() { # number, base branch, branch, file, its content: one commit
  (
    cd "$RU/work" || exit 1
    rg checkout -q -B "$3" "$([ "$2" = main ] && echo main || echo "$2")"
    printf "$5\n" >"$4"; rg add -A; rg commit -q -m "$3"
    rg push -q origin "+HEAD:refs/heads/$3" "+HEAD:refs/pull/$1/head"
    jq -n --arg b "$2" --arg h "$3" --arg o "$(rg rev-parse HEAD)" '{state: "OPEN", isDraft: false, baseRefName: $b, headRefName: $h, headRefOid: $o, title: "\($h): `a` | b"}' >"$RU/pr/$1.json"
    rg checkout -q main
  )
}
export RU
ru_at() { echo "$1@$(jq -r .headRefOid "$RU/pr/$1.json")"; }
ru_set() { jq "$2" "$RU/pr/$1.json" >"$RU/x" && mv "$RU/x" "$RU/pr/$1.json"; }
ru() { (cd "$RU/work" && PATH="$RU/bin:/usr/bin:/bin" LEM_QUEUE_POLL=0 LEM_ROLLUP_QUEUE="$RU/queue.sh" bash "$REPO/scripts/rollup.sh" "$@") >"$RU/out" 2>&1; }
ru_says() { grep -qF -- "$1" "$RU/out"; }
# Refused with this said, and nothing pushed, opened, queued or closed.
ru_no() { # words, then rollup.sh's arguments
  local w="$1"
  shift
  ! ru "$@" && ru_says "$w" && [ -z "$(/usr/bin/git -C "$RU/origin.git" for-each-ref 'refs/heads/land/')" ] &&
    ! grep -qE '^pr (create|close)' "$RU/calls" 2>/dev/null && [ ! -f "$RU/queued" ]
}
ru_heads() { /usr/bin/git -C "$RU/origin.git" for-each-ref --format='%(refname:short)' refs/heads/land/ | wc -l; }

# The end of what other sections need of this one.
[ -z "$HT_HELPERS" ] || return 0
ru_world
ru_landed() {
  ru "$(ru_at 1)" "$(ru_at 2)" "$(ru_at 6)" && ru_says '#90 carries #1, #2, #6' && [ "$(cat "$RU/queued")" = "--wait 90" ] &&
    [ "$(grep -c '^rollup: #[126] merged$' "$RU/out")" = 3 ] && [ ! -f "$RU/closed" ]
}
check "rollup: three reviewed pull requests land as one, queued once, each seen merged" ru_landed
ru_shape() { # each member's own commit is on the batch, by a merge of its own, and nothing else is
  local n g="/usr/bin/git -C $RU/origin.git"
  [ "$($g rev-list --first-parent --count refs/pull/90/head~3..refs/pull/90/head)" = 3 ] &&
    [ "$($g log --first-parent --format=%s -3 refs/pull/90/head | cut -d: -f1 | paste -sd' ')" = "Merge #6 Merge #2 Merge #1" ] &&
    for n in 1 2 6; do $g merge-base --is-ancestor "refs/pull/$n/head" refs/pull/90/head || return 1; done
}
check "rollup: the batch is one merge of each, their commits unchanged in it" ru_shape
ru_table() { local n; for n in 1 2 6; do grep -qF "| #$n | $(jq -r .headRefOid "$RU/pr/$n.json") |" "$RU/body" || return 1; done; }
check "rollup: its body names each member with the commit" ru_table
check "rollup: a title cannot end its cell of the table" not grep -qF '`a` | b' "$RU/body"

ru_world
RU_OTHER="$(printf 'a%.0s' {1..40})"
check "rollup: a head that is not the commit given is refused" ru_no "not the $RU_OTHER given for it" "1@$RU_OTHER" "$(ru_at 2)"
RU_SHORT="$(ru_at 1)"
check "rollup: a commit cut short is refused, though it is the head's" ru_no "names no whole commit" "${RU_SHORT:0:20}" "$(ru_at 2)"
check "rollup: ... and one digit short too" ru_no "names no whole commit" "${RU_SHORT:0:41}" "$(ru_at 2)"
check "rollup: a member without its commit is told so" ru_no "1 names no whole commit" 1
check "rollup: GitHub unreadable: refused" eval ': >"$RU/unread"; ru_no "#1 could not be read" "$(ru_at 1)"'
check "rollup: an answer that names no commit: refused" eval 'echo "OPEN	false	false	main	doc		x" >"$RU/unread"; ru_no "#1 could not be read" "$RU_SHORT"'
rm -f "$RU/unread"
check "rollup: a pull request that is closed is refused" eval 'ru_set 1 ".state = \"CLOSED\"" && ru_no "#1 is CLOSED" "$(ru_at 1)" "$(ru_at 2)"'
ru_world
check "rollup: a draft is refused" eval 'ru_set 1 ".isDraft = true" && ru_no "#1 is a draft" "$(ru_at 1)" "$(ru_at 2)"'
ru_world
check "rollup: a title that skips CI is refused" eval 'ru_set 1 ".title = \"doc [skip ci]\"" && ru_no "tells GitHub to skip CI" "$(ru_at 1)"'
ru_world
check "rollup: one named twice is refused" ru_no "#1 is named twice" "$(ru_at 1)" "$(ru_at 1)"
check "rollup: two that conflict stop it, both named with the file" ru_no "#3 conflicts with #2 in: internal/engine/x.go" "$(ru_at 1)" "$(ru_at 2)" "$(ru_at 3)"
check "rollup: a change to CI beside another is refused" ru_no "#4 change CI" "$(ru_at 1)" "$(ru_at 4)"
check "rollup: one on another branch is refused without that branch's" ru_no "#5 stands on engine, not on main" "$(ru_at 5)"
check "rollup: ... and before it" ru_no "#5 stands on engine, not on main" "$(ru_at 5)" "$(ru_at 2)"
check "rollup: a commit already on main is refused" eval '
  /usr/bin/git -C "$RU/origin.git" update-ref refs/heads/main refs/pull/1/head && ru_no "#1 is on main already" "$(ru_at 1)" "$(ru_at 2)"'
ru_world
ru_main_conflict() { # main moved on: #2 alone conflicts with it
  (cd "$RU/work" && rg checkout -q main && printf 'one\nmain\n' >internal/engine/x.go && rg commit -qam moved && rg push -q origin main) &&
    ru_no "#2 conflicts with main in: internal/engine/x.go" "$(ru_at 1)" "$(ru_at 2)"
}
check "rollup: one that conflicts with main says so" ru_main_conflict
ru_usage() { (cd "$RU/work" && PATH="$RU/bin:/usr/bin:/bin" bash "$REPO/scripts/rollup.sh" "$@") >/dev/null 2>&1; [ $? = 2 ]; }
check "rollup: a member without its commit is a usage error" ru_usage 1
check "rollup: no member is a usage error" ru_usage
ru_world
check "rollup: changes to CI alone are one batch" eval 'RU_MARKS=4 ru "$(ru_at 4)" && ru_says "#4 merged"'
ru_world
check "rollup: a stacked one goes in after its base; left open by GitHub, it is closed" eval '
  RU_MARKS=2 ru "$(ru_at 2)" "$(ru_at 5)" && ru_says "#5 is on main and GitHub had left it open: closed" && [ "$(cat "$RU/closed")" = 5 ]'
# A stack of three, each member read at its own commit.
ru_stack() { ru_world; ru_pr 8 stacked top docs/top.md top; }
ru_stacked() {
  local g="/usr/bin/git -C $RU/origin.git"
  RU_MARKS=2 ru "$(ru_at 2)" "$(ru_at 5)" "$(ru_at 8)" && ru_says "#90 carries #2, #5, #8" && [ "$(paste -sd' ' "$RU/closed")" = "5 8" ] &&
    [ "$($g log --first-parent --format=%s -3 refs/pull/90/head | cut -d: -f1 | paste -sd' ')" = "Merge #8 Merge #5 Merge #2" ] &&
    [ "$($g rev-parse "refs/pull/90/head^{tree}")" = "$($g rev-parse "refs/pull/8/head^{tree}")" ]
}
ru_stack
check "rollup: a stack goes in member by member, as its top has it, and those GitHub leaves open are closed" ru_stacked
ru_stack
check "rollup: a stack not named from the bottom up is refused" ru_no "#8 stands on stacked, not on main" "$(ru_at 2)" "$(ru_at 8)" "$(ru_at 5)"
ru_stack
check "rollup: ... and one with a member left out" ru_no "#8 stands on stacked, not on main" "$(ru_at 2)" "$(ru_at 8)"
# The lower one is pushed again, read again, and given at its new commit.
ru_lower() { # how it changes
  (cd "$RU/work" && rg checkout -q -B engine "$1" && echo again >docs/again.md && rg add -A && rg commit -q -m again && rg push -q origin +HEAD:refs/heads/engine +HEAD:refs/pull/2/head && rg rev-parse HEAD >"$RU/x2"; rg checkout -q main)
  ru_set 2 ".headRefOid = \"$(cat "$RU/x2")\""
}
ru_stack; ru_lower engine
check "rollup: a member that lacks what the one below it was given since is refused" ru_no "#5 stands on #2 and does not hold its" "$(ru_at 2)" "$(ru_at 5)" "$(ru_at 8)"
ru_stack; ru_lower main
check "rollup: ... and one that would bring back what the one below took out" ru_no "#5 stands on #2 and does not hold its" "$(ru_at 2)" "$(ru_at 5)" "$(ru_at 8)"

ru_world
ru_gates() { # id, commit, event, status, [branch]: a Gate run
  jq --argjson i "$1" --arg c "$2" --arg e "$3" --arg s "$4" --arg b "${5:-doc}" '. + [{databaseId: $i, headSha: $c, event: $e, status: $s, headBranch: $b}]' "$RU/gates" >"$RU/x" && mv "$RU/x" "$RU/gates"
}
ru_cancels() {
  local c1 c2
  c1="$(jq -r .headRefOid "$RU/pr/1.json")" c2="$(jq -r .headRefOid "$RU/pr/2.json")"
  ru_gates 11 "$c1" pull_request in_progress; ru_gates 12 "$c2" pull_request queued engine; ru_gates 13 "$c1" pull_request completed
  ru_gates 14 "$c1" merge_group in_progress; ru_gates 15 "$RU_OTHER" pull_request in_progress
  ru_gates 16 "$c1" pull_request in_progress another
  RU_MARKS="1 2" ru "$(ru_at 1)" "$(ru_at 2)" && [ "$(sort "$RU/cancelled" | paste -sd' ')" = "11 12" ] && ru_says "cancelled Gate run 11 of #1"
}
check "rollup: the members' own Gates of the commits it carries are cancelled, and no other run" ru_cancels
ru_world
ru_gates 11 "$(jq -r .headRefOid "$RU/pr/1.json")" pull_request in_progress
check "rollup: ... and none when no batch was opened" eval 'ru_no "#3 conflicts with #2" "$(ru_at 1)" "$(ru_at 2)" "$(ru_at 3)" && [ ! -f "$RU/cancelled" ]'

# The members read again before the batch is queued, as queue.sh asks.
ru_world
RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" "$(ru_at 6)" || true
ru_head() { jq -r .headRefOid "$RU/pr/90.json"; }
check "rollup --check: a batch whose members are as merged passes" ru --check 90 "$(ru_head)"
ru_moved() { ru_pr 2 main engine internal/engine/x.go 'one\nafter the review' && ! ru --check 90 "$(ru_head)" && ru_says "#2 was pushed to since #90 was built"; }
check "rollup --check: a member pushed to since is refused" ru_moved
ru_set 1 '.state = "CLOSED"'
check "rollup --check: a member closed since is refused" eval '! ru --check 90 "$(ru_head)" && ru_says "#1 is CLOSED since #90 was built"'
ru_extra() { # what is put on top of the batch in place of its head
  (cd "$RU/work" && rg fetch -q origin refs/pull/90/head && rg checkout -q FETCH_HEAD && eval "$1" && rg push -q origin +HEAD:refs/pull/90/head &&
    rg rev-parse HEAD >"$RU/extra"; rg checkout -q main) 2>/dev/null
  ru_set 90 ".headRefOid = \"$(cat "$RU/extra")\""
}
# Its branch named for the head it has now: what is on it is looked at by itself.
ru_renamed() { ru_set 90 ".headRefName = \"land/rollup-$(cat "$RU/extra")\""; }
ru_world
RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" || true
ru_extra 'echo z >z && rg add z && rg commit -q -m "a fix on the way"'
ru_renamed
check "rollup --check: a commit that is no member's merge is refused" eval '! ru --check 90 "$(ru_head)" && ru_says "(a fix on the way) is not the merge of a member"'
ru_world
RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" || true
ru_extra 'echo z >z && rg add z && rg commit -q --amend --no-edit'
ru_renamed
check "rollup --check: a merge that carries more than its member is refused" eval '! ru --check 90 "$(ru_head)" && ru_says "holds more than the merge of #2"'
ru_world
RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" || true
ru_set 1 '.isDraft = true'
check "rollup --check: a member turned back into a draft is refused" eval '! ru --check 90 "$(ru_head)" && ru_says "#1 is a draft since #90 was built"'
# A merge as well formed as the script's own, of a pull request nobody named.
ru_world
RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" || true
ru_extra 'rg fetch -q origin refs/pull/6/head && rg merge -q --no-ff -m "Merge #6: dash" FETCH_HEAD'
check "rollup --check: a clean merge of another one, pushed on, is refused" eval '! ru --check 90 "$(ru_head)" && ru_says "is not the commit scripts/rollup.sh built"'
check "rollup --drop: ... and is not carried on" eval '! ru --drop 2 90 && ru_says "is not the commit scripts/rollup.sh built" && [ "$(ru_heads)" = 1 ]'
ru_world
RU_RED=1 ru "$(ru_at 1)" || true
ru_set 90 '.headRefName = "land/rollup-1"'
check "rollup --check: a batch put together by hand is refused" eval '! ru --check 90 "$(ru_head)" && ru_says "made by hand"'
ru_asked() { # queue.sh, with a batch and then with any other branch
  local b
  for b in land/rollup-x feat/x; do
    printf '#!/usr/bin/env bash\ncase "$*" in *headRefName*) echo %s ;; *) exec "$QU/bin/gh" "$@" ;; esac\n' "$b" >"$RU/bin/gh"
    rm -f "$QU"/checks.* "$QU/n" "$QU/enqueued"; echo "gate pass pull_request" >"$QU/checks.1"
    PATH="$RU/bin:$QU/bin:$BIN:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh 7 >"$RU/out" 2>&1
    [ "$b" = feat/x ] || [ ! -f "$QU/enqueued" ] || return 1
  done
  [ -f "$QU/enqueued" ]
}
rm -f "$RU/bin/git"
check "queue.sh: a batch whose members cannot be shown unchanged is not queued; any other branch is" ru_asked

# After the queue: nothing is closed that main does not hold, or that holds more.
ru_world
check "rollup: the queue done but main without the batch: said, and nothing closed" eval '
  ! RU_IDLE=1 ru "$(ru_at 1)" "$(ru_at 2)" && ru_says "main does not hold it" && [ ! -f "$RU/closed" ]'
ru_world
check "rollup: the queue failed: nothing is closed" eval '! RU_RED=1 ru "$(ru_at 2)" "$(ru_at 5)" && [ ! -f "$RU/closed" ] && ! ru_says "merged"'
ru_world
ru_grew() { # #5, which GitHub leaves open, is pushed to while the batch is in the queue
  jq --arg o "$RU_OTHER" '.headRefOid = $o' "$RU/pr/5.json" >"$RU/grown"
  ! RU_THEN='cp "$RU/grown" "$RU/pr/5.json"' RU_MARKS=2 ru "$(ru_at 2)" "$(ru_at 5)" && ru_says "look at what is left" && [ ! -f "$RU/closed" ]
}
check "rollup: a member pushed to meanwhile is not closed" ru_grew

# A run that gave up while its batch was in the queue, which then merged it.
ru_later() { # what the queue does once nobody watches; #1 and #2 are marked, #5 GitHub leaves open
  ru_world
  RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" "$(ru_at 5)"
  ru_says "should it merge after all: scripts/rollup.sh --settle 90" && [ ! -f "$RU/closed" ] || return 1
  # Another one landed first: main is not where the batch began.
  (cd "$RU/work" && rg checkout -q main && echo o >docs/other.md && rg add -A && rg commit -q -m other && rg push -q origin main) || return 1
  [ -n "${1:-}" ] || { RU_MARKS="1 2" bash "$RU/queue.sh" --wait 90 && ru_set 90 '.state = "MERGED"'; }
}
check "rollup --settle: a batch that merged unwatched is settled, its open member closed" eval '
  ru_later && ru --settle 90 && [ "$(grep -c "^rollup: #[12] merged$" "$RU/out")" = 2 ] && [ "$(cat "$RU/closed")" = 5 ]'
check "rollup --settle: ... and a second time changes nothing" eval 'ru --settle 90 && ru_says "#5 is on main, and closed already" && [ "$(cat "$RU/closed")" = 5 ]'
check "rollup --settle: one main does not hold is refused, and nothing closed" eval '
  ru_later not && ! ru --settle 90 && ru_says "main does not hold #90" && [ ! -f "$RU/closed" ]'
check "rollup --settle: a member pushed to since is left open" eval '
  ru_later && ru_set 5 ".headRefOid = \"$RU_OTHER\"" && ! ru --settle 90 && ru_says "look at what is left" && [ ! -f "$RU/closed" ]'
check "rollup --settle: a pull request that is no batch is refused" eval 'ru_world; ! ru --settle 2 && ru_says "#2 is no batch"'
ru_other_head() { # the batch's branch was pushed to, and that is what main took
  ru_later && ru_set 90 ".headRefOid = \"$(/usr/bin/git -C "$RU/origin.git" rev-parse refs/heads/main)\"" && ! ru --settle 90 && [ ! -f "$RU/closed" ]
}
check "rollup --settle: a batch with another head than was built is refused" ru_other_head

# A red batch: whose it likely is, and the rest without it.
ru_red() { # job, a line of its log
  ru_world
  RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" "$(ru_at 6)"
  jq -n '[{databaseId: 7, headBranch: "gh-readonly-queue/main/pr-90-x", headSha: "x", event: "merge_group", status: "completed", conclusion: "failure", url: "https://x/7"}]' >"$RU/runs"
  jq -n --arg j "$1" '{jobs: [{name: $j, conclusion: "failure"}, {name: "gate", conclusion: "failure"}, {name: "plan", conclusion: "success"}]}' >"$RU/jobs"
  printf '%s\tstep\t2026-12-22T00:00:00Z %b\n' "$1" "$2" >"$RU/log"
  ru --blame 90
}
check "rollup --blame: a failing package is the member's that changed it" eval 'ru_red "go-full / go" "FAIL\tgithub.com/x/y/internal/engine\t4.1s" && ru_says "go-full / go: likely #2 (the failure names its files)"'
check "rollup --blame: else those whose paths make the job run, and no other" eval 'ru_red "bundle / bundle (part 1)" "it broke" && ru_says "bundle / bundle (part 1): of #2 (whose paths make it run)" && ru_red dashboard "it broke" && ru_says "dashboard: of #2 #6 (whose paths make it run)"'
check "rollup --blame: a job every change runs is not to be told apart" eval 'ru_red "license-headers" "it broke" && ru_says "license-headers: cannot tell whose"'
ru_red_stack() {
  ru_stack; RU_RED=1 ru "$(ru_at 2)" "$(ru_at 5)" "$(ru_at 8)"
  jq -n '[{databaseId: 7, headBranch: "gh-readonly-queue/main/pr-90-x", headSha: "x", event: "merge_group", status: "completed", conclusion: "failure", url: "https://x/7"}]' >"$RU/runs"
  jq -n '{jobs: [{name: "go-full / go", conclusion: "failure"}]}' >"$RU/jobs"
  printf 'go-full / go\tstep\t2026-12-22T00:00:00Z FAIL\tgithub.com/x/y/internal/engine\t4.1s\n' >"$RU/log"
  ru --blame 90 && ru_says "go-full / go: likely #2 #5 (the failure names its files)"
}
check "rollup --blame: in a stack a member answers for what it adds, not for those below" ru_red_stack
check "rollup: a batch the queue put out says whose it is and fails" eval '
  ru_world; ! RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" && ru_says "#90 has no finished Gate run"'
ru_dropped() {
  ru_world; RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" "$(ru_at 6)"
  RU_MARKS="1 6" ru --drop 2 90 && ru_says '#91 carries #1, #6' && [ "$(cat "$RU/closed")" = 90 ] && [ "$(tail -1 "$RU/queued")" = "--wait 91" ] &&
    ! /usr/bin/git -C "$RU/origin.git" merge-base --is-ancestor refs/pull/2/head refs/pull/91/head
}
check "rollup --drop: builds, opens and queues the rest, and closes the batch it replaces" ru_dropped
check "rollup --drop: one that is not in the batch is refused" eval 'ru_world; RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)"; ! ru --drop 6 90 && ru_says "#6 is not in #90" && [ "$(ru_heads)" = 1 ]'
check "rollup --drop: a pull request that is no batch is refused" eval 'ru_world; ! ru --drop 1 2 && ru_says "#2 is no batch"'
check "rollup --drop: a batch no longer open is refused" eval '
  ru_world; RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)"; ru_set 90 ".state = \"CLOSED\""; ! ru --drop 2 90 && ru_says "#90 is CLOSED" && [ "$(ru_heads)" = 1 ]'
# A member that names main as its base but was built on another's commits.
ru_on_engine() { ru_pr 7 engine onengine docs/b.md 'on it' && ru_set 7 '.baseRefName = "main"'; }
ru_brings_back() {
  RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)" "$(ru_at 7)"
  ! ru --drop 2 90 && ru_says "#7 carries commits of #2" && [ "$(ru_heads)" = 1 ] && [ ! -f "$RU/closed" ]
}
ru_world; ru_on_engine
check "rollup --drop: refused when a member left brings the dropped one's commits" ru_brings_back
ru_world; ru_on_engine
(cd "$RU/work" && rg checkout -q engine && echo more >docs/c.md && rg add -A && rg commit -q -m more && rg push -q origin +HEAD:refs/pull/2/head && rg rev-parse HEAD >"$RU/x2"; rg checkout -q main)
ru_set 2 ".headRefOid = \"$(cat "$RU/x2")\""
check "rollup --drop: ... or only the first of them" ru_brings_back
check "rollup --drop: one that stands on a member left is dropped alone" eval '
  ru_world; RU_RED=1 ru "$(ru_at 2)" "$(ru_at 5)"; RU_MARKS=2 ru --drop 5 90 && ru_says "#91 carries #2"'

# One batch at a time.
ru_old_runs() { # of #90: its Gate and its queue run; and those of others
  local c
  c="$(ru_head)"
  ru_gates 21 "$c" pull_request in_progress "$(jq -r .headRefName "$RU/pr/90.json")"
  ru_gates 22 "$c" pull_request in_progress another
  jq -n '[{databaseId: 23, headBranch: "gh-readonly-queue/main/pr-90-x", event: "merge_group", status: "in_progress"},
    {databaseId: 24, headBranch: "gh-readonly-queue/main/pr-9-x", event: "merge_group", status: "in_progress"},
    {databaseId: 25, headBranch: "gh-readonly-queue/main/pr-90-y", event: "merge_group", status: "completed"}]' >"$RU/runs"
}
ru_old_cancelled() { [ "$(sort "$RU/cancelled" | paste -sd' ')" = "21 23" ]; }
ru_open() { ru_world; RU_RED=1 ru "$(ru_at 1)" "$(ru_at 2)"; rm -f "$RU/queued"; }
ru_second() { # words, then rollup.sh's arguments: refused with #90 as it was
  local w="$1"
  shift
  ! ru "$@" && ru_says "$w" && [ "$(ru_heads)" = 1 ] && [ ! -f "$RU/queued" ] && [ ! -f "$RU/closed" ] && [ ! -f "$RU/cancelled" ]
}
ru_open
check "rollup: a second batch is refused while one is open, which is named" ru_second "batch #90 is open: its Gate has not started" "$(ru_at 6)"
check "rollup: ... with its members at their commits" ru_says "it holds: $(ru_at 1) $(ru_at 2)"
check "rollup: ... and the command that builds it again with the new one" ru_says "  scripts/rollup.sh --add $(ru_at 6) 90"
ru_as_told() { local -a c; read -ra c <<<"$(grep '^  scripts/rollup.sh ' "$RU/out")"; RU_MARKS="1 2 6" ru "${c[@]:1}" && ru_says "#91 carries #1, #2, #6"; }
check "rollup: ... which does so as it is printed" ru_as_told
ru_open; ru_gates 21 "$(ru_head)" pull_request in_progress "$(jq -r .headRefName "$RU/pr/90.json")"
check "rollup: a batch whose Gate runs is said to" ru_second "#90 is open: its Gate is running" "$(ru_at 6)"
echo AWAITING_CHECKS >"$RU/entry.90"
check "rollup: ... and one in the queue" ru_second "#90 is open: in the merge queue (AWAITING_CHECKS)" "$(ru_at 6)"
check "rollup: one the open batch holds already waits for it" ru_second "all of these are in it: wait for it" "$(ru_at 1)"
check "rollup: a conflict is said beside the open batch" eval 'ru_second "#3 conflicts with #2" "$(ru_at 2)" "$(ru_at 3)" && ru_says "batch #90 is open"'
: >"$RU/unlisted"
check "rollup: whether a batch is open cannot be read: refused" ru_second "the open pull requests could not be read" "$(ru_at 6)"
rm -f "$RU/unlisted"
check "rollup: a second one is opened when told to compete" eval 'RU_MARKS=6 ru --compete-with-open-batch "$(ru_at 6)" && ru_says "#91 carries #6"'
ru_open; ru_set 90 '.state = "MERGED"'
check "rollup: a batch that merged stops none" eval 'RU_MARKS=6 ru "$(ru_at 6)" && ru_says "#91 carries #6"'
ru_open; ru_set 90 '.isCrossRepository = true'
check "rollup: a fork's branch named like a batch stops none" eval 'RU_MARKS=6 ru "$(ru_at 6)" && ru_says "#91 carries #6"'

ru_added() {
  ru_open; ru_old_runs
  RU_MARKS="1 2 6" ru --add "$(ru_at 6)" 90 && ru_says "#91 carries #1, #2, #6" && [ "$(cat "$RU/closed")" = 90 ] && [ "$(tail -1 "$RU/queued")" = "--wait 91" ]
}
check "rollup --add: builds, opens and queues the batch with one more, and closes the one it replaces" ru_added
check "rollup --add: ... whose runs are cancelled, and no other" ru_old_cancelled
check "rollup --drop: ... too" eval 'ru_open; ru_old_runs; RU_MARKS=1 ru --drop 2 90 && ru_old_cancelled'
ru_open
check "rollup --add: one that conflicts with a member is refused, the batch as it was" ru_second "#3 conflicts with #2 in: internal/engine/x.go" --add "$(ru_at 3)" 90
check "rollup --add: one in it at that commit is refused" ru_second "#1 is in #90 at that commit already" --add "$(ru_at 1)" 90
check "rollup --add: one without its commit is a usage error" ru_usage --add 6 90
check "rollup --add: one dropped and added at once is refused" eval 'ru_lower engine; ru_second "#2 is both dropped and added" --drop 2 --add "$(ru_at 2)" 90'
check "rollup --add: a member at a newer commit takes its own place" eval 'RU_MARKS="1 2" ru --add "$(ru_at 2)" 90 && ru_says "#91 carries #1, #2"'
ru_newer_below() { # how #2 changed, under #7, which was built on it as it was
  ru_world; ru_on_engine; RU_RED=1 ru "$(ru_at 2)" "$(ru_at 7)"; rm -f "$RU/queued"; ru_lower "$1"
}
check "rollup --add: ... under one that was built on it" eval 'ru_newer_below engine; RU_MARKS="2 7" ru --add "$(ru_at 2)" 90 && ru_says "#91 carries #2, #7"'
check "rollup --add: ... unless that one would bring back what it took out" eval 'ru_newer_below main; ru_second "#7 carries commits of #2" --add "$(ru_at 2)" 90'

# Every conflict in one run.
ru_all_conflicts() {
  ru_world; ru_pr 9 main dash2 web/dashboard/src/a.tsx z
  ru_no "#3 conflicts with #2 in: internal/engine/x.go" "$(ru_at 2)" "$(ru_at 3)" "$(ru_at 6)" "$(ru_at 9)" && ru_says "#9 conflicts with #6 in: web/dashboard/src/a.tsx"
}
check "rollup: each member that conflicts is named in one run" ru_all_conflicts
ru_both_conflicts() {
  ru_world
  (cd "$RU/work" && printf 'one\nmain\n' >internal/engine/x.go && rg commit -qam moved && rg push -q origin main) &&
    ru_no "#3 conflicts with main, #2 in: internal/engine/x.go" "$(ru_at 2)" "$(ru_at 3)"
}
check "rollup: ... with main and with another both" ru_both_conflicts

# Two merge bases: main took the branch's first commit, the branch an older
# main with a change to CI, and the base git names first is the branch's own.
ru_crossed() { # what else the branch changes: file, content
  ru_world
  (
    cd "$RU/work" || exit 1
    rg checkout -q -B crossed main; echo first >docs/first.md; rg add -A
    GIT_COMMITTER_DATE="2040-01-01T00:00:00Z" rg commit -q -m first
    rg checkout -q main; echo newer >.github/new.yml; rg add -A; rg commit -qm 'CI on main'
    rg checkout -q crossed; rg merge -q --no-ff -m 'an older main' main
    printf "$2\n" >"$1"; rg add -A; rg commit -q -m second
    rg checkout -q main; rg merge -q --no-ff -m 'the first of it' crossed~2; rg push -q origin main
    rg push -q origin +crossed:refs/heads/crossed +crossed:refs/pull/7/head
    jq -n --arg o "$(rg rev-parse crossed)" '{state: "OPEN", isDraft: false, baseRefName: "main", headRefName: "crossed", headRefOid: $o, title: "crossed"}' >"$RU/pr/7.json"
    [ "$(rg merge-base --all main crossed | wc -l)" = 2 ] && [ "$(rg merge-base main crossed)" = "$(rg rev-parse crossed~2)" ]
  )
}
check "rollup: a branch that merged an older main does not change CI for what main brought" eval '
  ru_crossed docs/second.md two && RU_MARKS="1 7" ru "$(ru_at 1)" "$(ru_at 7)" && ru_says "#90 carries #1, #7"'
check "rollup: ... and does for what it changes itself" eval 'ru_crossed .github/own.yml two && ru_no "#7 change CI" "$(ru_at 1)" "$(ru_at 7)"'
check "rollup: ... and is told to merge main when it conflicts" eval '
  ru_crossed internal/engine/x.go "one\nCROSSED" && ru_no "#7 conflicts with #2 in: internal/engine/x.go (it has 2 merge bases with main: merge origin/main into it)" "$(ru_at 2)" "$(ru_at 7)"'

# --ready says it and changes nothing.
ru_of() { sed -n "/^$1@/,/^[0-9]/p" "$RU/out" | sed '1!{/^[0-9]/d}'; } # what is said of one
ru_ready() {
  ru_crossed docs/second.md two; ru_set 6 '.isDraft = true'
  RU_RED=1 ru "$(ru_at 1)"; rm -f "$RU/queued" "$RU/calls"
  ru --ready && ! grep -vE '^pr list ' "$RU/calls" && [ "$(ru_heads)" = 1 ] && ! ru_says "90@"
}
ru_ready_is() { [ "$(ru_of "$1")" = "$2" ]; }
check "rollup --ready: lists what is open and no batch, and only reads" ru_ready
check "rollup --ready: one that merges with all, at its whole commit" ru_ready_is 1 "$(ru_at 1) doc
  merges with main
  merges with each other one that merges with main
  does not change CI"
check "rollup --ready: two that conflict, each with the other and the file" eval 'ru_of 2 | grep -xF "  conflicts with #3 in: internal/engine/x.go" >/dev/null && ru_of 3 | grep -xF "  conflicts with #2 in: internal/engine/x.go" >/dev/null'
check "rollup --ready: one that changes CI" eval 'ru_of 4 | grep -xF "  changes CI" >/dev/null'
check "rollup --ready: one that stands on another" eval 'ru_of 5 | grep -xF "  stands on #2" >/dev/null'
check "rollup --ready: a draft" eval 'ru_of 6 | grep -xF "$(ru_at 6) dash (draft)" >/dev/null'
check "rollup --ready: one with two merge bases, which does not change CI" ru_ready_is 7 "$(ru_at 7) crossed
  merges with main
  merges with each other one that merges with main
  does not change CI
  it has 2 merge bases with main: merge origin/main into it"
ru_lower main
check "rollup --ready: one whose base was changed under it" eval 'ru --ready && ru_of 5 | grep -xF "  stands on #2, and does not hold its $(ru_at 2 | cut -c3-10)" >/dev/null'
ru_set 2 '.state = "CLOSED"'
check "rollup --ready: one whose base nobody brings" eval 'ru --ready && ru_of 5 | grep -xF "  stands on engine, which no open pull request brings" >/dev/null'
ru_ready_moved() { # main moved under #2 and #3, and #9 was built on it since
  ru_world
  (cd "$RU/work" && printf 'one\nmain\n' >internal/engine/x.go && rg commit -qam moved && rg push -q origin main) &&
    ru_pr 9 main fresh internal/engine/x.go 'one\nfresh' && ru --ready
}
ru_ready_moved
check "rollup --ready: one that conflicts with main says so" ru_ready_is 3 "$(ru_at 3) clash
  conflicts with main in: internal/engine/x.go
  does not change CI"
check "rollup --ready: ... and is not held against the others" ru_ready_is 9 "$(ru_at 9) fresh
  merges with main
  merges with each other one that merges with main
  does not change CI"

# Anyone can open a pull request from a fork whose branch has a batch's name and
# shape: #95 merges #94, which nobody here named, and #6.
ru_fork() {
  ru_world; ru_pr 94 main evil docs/evil.md evil; ru_set 94 '.isCrossRepository = true'
  (
    cd "$RU/work" || exit 1
    c="$(rg commit-tree "$(rg merge-tree --write-tree main evil)" -p main -p evil -m 'Merge #94: x')"
    c="$(rg commit-tree "$(rg merge-tree --write-tree "$c" dash)" -p "$c" -p dash -m 'Merge #6: x')"
    rg push -q origin "$c:refs/pull/95/head"
    jq -n --arg o "$c" '{state: "OPEN", isDraft: false, isCrossRepository: true, baseRefName: "main", headRefName: "land/rollup-\($o)", headRefOid: $o, title: "x"}' >"$RU/pr/95.json"
  )
}
ru_fork
RU_FORKS="#95 is no batch: its branch is in a fork"
check "rollup --add: a fork's batch is refused" ru_no "$RU_FORKS" --add "$(ru_at 1)" 95
check "rollup --drop: a fork's batch is refused" ru_no "$RU_FORKS" --drop 6 95
check "rollup --check: a fork's batch is refused" ru_no "$RU_FORKS" --check 95 "$(jq -r .headRefOid "$RU/pr/95.json")"
ru_set 95 '.isCrossRepository = false'
check "rollup --check: ... and only for being a fork's" ru --check 95 "$(jq -r .headRefOid "$RU/pr/95.json")"

# None changes CI against main, and the batch does. #7 and #8 each have main's
# own change to CI by a commit of theirs, and #8 takes it back.
ru_undone() {
  ru_world
  (
    cd "$RU/work" || exit 1
    rg checkout -q -B crossed main; echo first >docs/first.md; rg add -A; rg commit -q -m first
    echo W >.github/c.yml; rg commit -qam 'CI'; rg branch -f undone
    rg checkout -q main; echo W >.github/c.yml; rg commit -qam 'CI on main'
    rg checkout -q crossed; rg merge -q --no-ff -m 'an older main' main
    rg checkout -q main; rg merge -q --no-ff -m 'the first of it' crossed~2; rg push -q origin main
    rg checkout -q undone; echo c >.github/c.yml; echo u >docs/u.md; rg add -A; rg commit -q -m undone
    rg checkout -q crossed; echo s >docs/s.md; rg add -A; rg commit -q -m second; rg checkout -q main
    ru_push 7 crossed; ru_push 8 undone
  )
}
ru_push() { # number, branch
  rg push -q origin "+$2:refs/heads/$2" "+$2:refs/pull/$1/head"
  jq -n --arg h "$2" --arg o "$(rg rev-parse "$2")" '{state: "OPEN", isDraft: false, baseRefName: "main", headRefName: $h, headRefOid: $o, title: $h}' >"$RU/pr/$1.json"
}
ru_undone
check "rollup: two that change CI only together are refused, with the path" ru_no "together these change CI (.github/ or scripts/), though none does alone: .github/c.yml" "$(ru_at 7)" "$(ru_at 8)"
check "rollup: ... and land when told to" eval 'RU_MARKS="7 8" ru --with-ci-paths "$(ru_at 7)" "$(ru_at 8)" && ru_says "#90 carries #7, #8"'
ru_carried() { # main moved a file into a CI path, and #7 changes it where it was
  ru_world
  (
    cd "$RU/work" || exit 1
    seq 1 40 >docs/tool; rg add -A; rg commit -q -m tool
    rg checkout -q -B mover main; sed -i 's/^20$/twenty/' docs/tool; rg commit -qam edit
    rg checkout -q main; rg mv docs/tool .github/tool; rg commit -q -m moved; rg push -q origin main; ru_push 7 mover
  )
}
ru_carried
check "rollup: one whose change lands on a file main moved into CI is refused beside another" ru_no "though none does alone: .github/tool" "$(ru_at 1)" "$(ru_at 7)"
ru_world
mkdir -p "$RU/work/docs/x"$'\n.github'
ru_pr 7 main broken "docs/x"$'\n.github/y.md' x
check "rollup: a line break in a name does not make a change to CI of what is none" eval 'RU_MARKS="1 7" ru "$(ru_at 1)" "$(ru_at 7)" && ru_says "#90 carries #1, #7"'
for f in $'\303\251.yml' 'a"b.yml' 'a\b.yml'; do
  ru_world; ru_pr 7 main quoted ".github/$f" x
  check "rollup: a change to CI in a file git names in quotes is seen: $f" ru_no "#7 change CI" "$(ru_at 1)" "$(ru_at 7)"
done
