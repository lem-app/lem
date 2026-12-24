#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# pipeline-guard.sh, the hook on how agents drive the pipeline. Each line: the
# verdict, then the command line as typed, run in a real repository whose
# checkout is $PG/repo, on a branch "feat", with the tags v0.1.0, v1.2.3 and
# v1.2.3-rc.1, a branch v1.2.3-fix, and a worktree under its .worktrees/ (the
# fake git of lib.sh is not on PATH here).
PG=/tmp/pg
rm -rf "$PG"
mkdir -p "$PG"
(
  export PATH=/usr/bin:/bin
  cd "$PG" && git init -q -b main repo && cd repo &&
    git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one &&
    git tag v0.1.0 && git tag v1.2.3 && git tag v1.2.3-rc.1 && git branch v1.2.3-fix &&
    git branch feat && git worktree add -q .worktrees/w feat
) || bad "pipeline guard: the test repository"
export PG
pguard() { # DIR COMMAND: the guard's exit code, 99 for a refusal in other words
  local err rc
  err="$(cd "$1" && PATH=/usr/bin:/bin:$PATH timeout 20 bash "$REPO/${PG_SCRIPT:-scripts/hooks/pipeline-guard.sh}" --command "$2" 2>&1 >/dev/null)"
  rc=$?
  [ "$rc" != 2 ] || grep -q '^pipeline-guard (scripts/hooks/pipeline-guard.sh): refused: ' <<<"$err" || rc=99
  return "$rc"
}
pguard_table() { # DIR
  local verdict cmd rc
  while read -r verdict cmd; do
    [ -z "$verdict" ] || [ "${verdict:0:1}" = '#' ] && continue
    pguard "$1" "$cmd"
    rc=$?
    case "$verdict" in
      block) check "pipeline guard refuses: $cmd" test "$rc" = 2 ;;
      allow) check "pipeline guard allows: $cmd" test "$rc" = 0 ;;
    esac
  done
}
pguard_table "$PG/repo/.worktrees/w" <<'EOF'
# Merging: through scripts/queue.sh.
block gh pr merge 5 --squash
block gh -R o/r pr merge 5
block gh --repo o/r pr merge 5
block gh --repo=o/r pr merge 5
block gh pr merge --auto 5
block cd x && gh pr merge 5
block bash -c 'gh pr merge 5'
block gh api graphql -f query='mutation{enqueuePullRequest(input:{pullRequestId:"x"}){clientMutationId}}'
block gh api -X PUT repos/o/r/pulls/5/merge
allow gh pr edit 5 --title t --add-label fixes-main
allow gh pr view 5 --json state
allow gh pr checks 5
allow gh pr create --title t --body b --label ci
allow scripts/queue.sh 5@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
allow git commit -m "never gh pr merge; scripts/queue.sh does"
allow echo gh pr merge
# Pushes.
block git push origin main
block git push origin HEAD:main
block git push origin feat:refs/heads/main
block git -C . push origin main
block git push origin :main
block git push --all origin
block git push --force origin feat
block git push -f origin feat
block git push -uf origin feat
block git push origin +feat
block git push origin +feat:feat
block git push --tags
block git push --follow-tags origin feat
block git push origin v0.1.0
block git push origin refs/tags/v0.1.0
block git push origin v1.2.3
block git push origin tag v1.2.3
block git push origin v1.2.3-rc.1 feat
allow git push origin v1.2.3-fix
allow git push -u origin v9.9.9-branch-not-a-tag
# A release tag's shape is a tag even before it exists here.
block git tag -a v0.4.0 -m x && git push origin v0.4.0
block git push origin v9.9.9
block git push origin HEAD:v9.9.9
block git -C /tmp push origin v0.2.0
allow git tag -a v0.4.0-rc.1 -m x && git push origin v0.4.0-rc.1
block git push --delete origin v1.2.3-rc.1
block git push --force-with-lease origin v1.2.3-rc.1
allow git push -u origin feat
allow git push origin HEAD
allow git push
allow git push --force-with-lease origin feat
allow git push --force-with-lease=feat:abc origin +feat
allow git push origin v1.2.3-rc.1
allow git push origin refs/tags/v1.2.3-rc.4
allow git push origin tag v1.2.3-rc.1
# Stash.
block git stash
block git stash -u
block git stash --include-untracked
block git stash pop
block git stash pop stash@{1}
allow git stash list
allow git stash show -p
allow git stash apply
# Worktrees: under the checkout's .worktrees/ only.
block git worktree add ../../../w2 -b x
block git worktree add /tmp/pg/elsewhere -b x
block git worktree add -b x /tmp/pg/repo-w2
block git worktree add /tmp/pg/repo/.worktrees -b x
allow git worktree add ../w2 -b x
allow git worktree add /tmp/pg/repo/.worktrees/w3 -b x
allow git worktree add --detach /tmp/pg/repo/.worktrees/w4
allow git worktree list
# The maintainer's own files.
block git add docs/HANDOFF.local.md
block git add -f docs/HANDOFF.local.md
block git add -f docs/private.local/x.md
block git add -f docs/private.local
block git add LEM_Workbench_02.html
block git commit -m x docs/roadmap.local.md
block git commit -m x -- notes.local.md
allow git add docs/README.md scripts/x.sh
allow git commit -m "keep docs/HANDOFF.local.md out" -a
allow git add -A
allow git add -A -- . ':!docs/HANDOFF.local.md'
allow git add . :^LEM_Workbench_02.html
allow git add . ':(exclude)docs/private.local/'
# The whole local gate from an agent's worktree.
block scripts/gate.sh
block scripts/gate.sh --full
block scripts/gate.sh --all
block bash scripts/gate.sh
block /tmp/pg/repo/.worktrees/w/scripts/gate.sh
allow scripts/gate.sh --quick
allow scripts/gate.sh --dry-run
allow scripts/gate.sh --full-local
allow GATE_ONLY=go scripts/gate.sh
allow env GATE_ONLY="go harness" scripts/gate.sh
allow export GATE_ONLY=go; scripts/gate.sh
allow scripts/gate.sh --files /tmp/f
# A word missing at the end of the line: no hang, nothing refused.
allow git -C
allow git worktree add -b
allow xargs -n
allow git push --repo
allow gh -R
EOF
# From the main checkout (not a worktree), the whole gate is the person's call.
check "pipeline guard allows: scripts/gate.sh from the main checkout" pguard "$PG/repo" "scripts/gate.sh"
pguard_refuses() { pguard "$@"; [ $? = 2 ]; }
check "pipeline guard refuses: a push from main with no refspec" pguard_refuses "$PG/repo" "git push"
check "pipeline guard refuses: a push of HEAD from main" pguard_refuses "$PG/repo" "git push origin HEAD"
check "pipeline guard refuses: git worktree add beside the checkout, from it" pguard_refuses "$PG/repo" "git worktree add ../w5 -b y"
check "pipeline guard: each refusal names what to run instead" bash -c '
  cd "$1" && for c in "gh pr merge 1" "git push origin main" "git push -f origin x" "git stash" "scripts/gate.sh"; do
    PATH=/usr/bin:/bin:$PATH bash "$2/scripts/hooks/pipeline-guard.sh" --command "$c" 2>&1 | grep -qE "scripts/(pr|queue|gate)\.sh|--force-with-lease|git switch -c" || { echo "no hint: $c" >&2; exit 1; }
  done' _ "$PG/repo/.worktrees/w" "$REPO"

# Each refusal seen failing without its rule: the guard with that rule's
# refuse taken out lets the command through.
PG_MUT=/tmp/pg/mut
mkdir -p "$PG_MUT/scripts/hooks"
cp scripts/hooks/guard-lib.sh "$PG_MUT/scripts/hooks/"
pg_mutant() { # NAME PHRASE-ON-THE-REFUSE-LINE COMMAND
  sed "\#refuse .*$2#s/refuse /true /" scripts/hooks/pipeline-guard.sh >"$PG_MUT/scripts/hooks/pipeline-guard.sh"
  cmp -s scripts/hooks/pipeline-guard.sh "$PG_MUT/scripts/hooks/pipeline-guard.sh" && { bad "pipeline guard mutant $1: no line holds '$2'"; return; }
  pguard "$PG/repo/.worktrees/w" "$3"
  check "pipeline guard: refused with its rule ($1)" test $? = 2
  REPO="$PG_MUT" pguard "$PG/repo/.worktrees/w" "$3"
  check "pipeline guard: allowed without its rule ($1)" test $? = 0
}
pg_mutant "gh pr merge" "the merge queue is entered through scripts/queue.sh, which" "gh pr merge 5"
pg_mutant "push to main" "main takes changes only through the merge queue: push" "git push origin main"
pg_mutant "force without lease" "without a lease" "git push --force origin feat"
pg_mutant "tag push" "a push of a tag" "git push origin v1.2.3"
pg_mutant "stash" "git stash: stash entries" "git stash"
pg_mutant "stash pop" "git stash pop drops" "git stash pop"
pg_mutant "worktree" "a worktree goes under" "git worktree add /tmp/pg/elsewhere -b x"
pg_mutant "local files" "the maintainer's own file" "git add -f docs/HANDOFF.local.md"
pg_mutant "whole local gate" "the whole local gate" "scripts/gate.sh"

# The hook's input, and its wiring beside host-guard.sh, failing closed.
check "pipeline guard hook: refuses from JSON on stdin, in the input's cwd" bash -c '
  printf "%s" "{\"cwd\":\"$1\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"scripts/gate.sh\"}}" |
    PATH=/usr/bin:/bin:$PATH bash scripts/hooks/pipeline-guard.sh 2>/dev/null; [ $? = 2 ]' _ "$PG/repo/.worktrees/w"
# The wiring: each hook runs before every Bash call, blocks when it fails or
# times out, and when its script is gone says how to get it back.
pg_hook() { # NAME: the settings' command line of that hook
  jq -r --arg n "$1" '.hooks.PreToolUse[] | select(.matcher == "Bash") | .hooks[]
    | select(.command | contains("scripts/hooks/" + $n + ".sh")) | .command' .claude/settings.json
}
for h in host-guard pipeline-guard; do
  check "$h: wired before Bash, blocking when it fails, with a timeout" bash -c '
    jq -e --arg n "$1" "[.hooks.PreToolUse[] | select(.matcher == \"Bash\") | .hooks[]
      | select((.command | contains(\"scripts/hooks/\" + \$n + \".sh\")) and .onFailure == \"block\" and .timeout == 10)] | length == 1" .claude/settings.json >/dev/null' _ "$h"
  check "$h: its script and the library are there and executable" test -x "scripts/hooks/$h.sh" -a -r scripts/hooks/guard-lib.sh
  check "$h: the settings' command runs the script" bash -c '
    printf "%s" "{\"cwd\":\"/tmp\",\"tool_input\":{\"command\":\"$2\"}}" | CLAUDE_PROJECT_DIR=/work/repo bash -c "$1" 2>/dev/null; [ $? = 2 ]' _ "$(pg_hook "$h")" \
    "$([ "$h" = host-guard ] && echo "go test ./..." || echo "gh pr merge 5")"
  check "$h: with its script gone, the settings' command refuses and says how to restore it" bash -c '
    mkdir -p /tmp/pg/empty; err="$(CLAUDE_PROJECT_DIR=/tmp/pg/empty bash -c "$1" </dev/null 2>&1)"; rc=$?
    [ "$rc" = 2 ] && grep -qF "! git -C \"/tmp/pg/empty\" checkout HEAD -- scripts/hooks" <<<"$err"' _ "$(pg_hook "$h")"
done
check "pipeline guard: gh pr merge is denied in the permission rules too" \
  bash -c 'jq -e ".permissions.deny == [\"Bash(gh pr merge *)\"]" .claude/settings.json >/dev/null'

# The reader failing is not an allowance: without awk each hook exits 1, so
# that onFailure blocks the call, and says why.
PG_NOAWK=/tmp/pg/noawk
mkdir -p "$PG_NOAWK"
for t in bash cat git printf; do ln -sf "$(command -v "$t" 2>/dev/null || echo /usr/bin/$t)" "$PG_NOAWK/$t"; done
check "host-guard: without awk it fails (1), not allows" bash -c '
  err="$(PATH=/tmp/pg/noawk /bin/bash scripts/hooks/host-guard.sh --command "go test ./..." 2>&1)"; [ $? = 1 ] && grep -q "awk" <<<"$err"'
check "pipeline-guard: without awk it fails (1), not allows" bash -c '
  PATH=/tmp/pg/noawk /bin/bash scripts/hooks/pipeline-guard.sh --command "gh pr merge 5" 2>/dev/null; [ $? = 1 ]'
check "pipeline-guard hook: without awk, from JSON too, it fails (1)" bash -c '
  printf "%s" "{\"tool_input\":{\"command\":\"ls\"}}" | PATH=/tmp/pg/noawk /bin/bash scripts/hooks/pipeline-guard.sh 2>/dev/null; [ $? = 1 ]'

check "pipeline guard: from a directory that is no repository, a stable tag is refused" pguard_refuses /tmp "git push origin v0.2.0"
# Without cat nothing is read, and nothing allowed; an awk that stops early
# and exits 0 is caught by the reader's end mark.
PG_NOCAT=/tmp/pg/nocat PG_SHORT=/tmp/pg/shortawk
mkdir -p "$PG_NOCAT" "$PG_SHORT"
ln -sf /bin/bash "$PG_NOCAT/bash"; ln -sf "$(command -v awk)" "$PG_NOCAT/awk"
# The JSON reader's awk stops after "gh ", an allowed prefix; the tokenizer's is whole.
printf '#!/bin/bash\ncase "$*" in *WANT=*) %s "$@" | head -c 3 ;; *) exec %s "$@" ;; esac\n' "$(command -v awk)" "$(command -v awk)" >"$PG_SHORT/awk"; chmod +x "$PG_SHORT/awk"
for h in host-guard pipeline-guard; do
  check "$h hook: without cat it fails (1), an allowed command too" bash -c '
    err="$(printf "%s" "{\"tool_input\":{\"command\":\"ls\"}}" | PATH=/tmp/pg/nocat /bin/bash "scripts/hooks/$1.sh" 2>&1)"; [ $? = 1 ] && grep -q "could not be read" <<<"$err"' _ "$h"
done
check "pipeline-guard hook: an awk that stops early and exits 0 fails (1)" bash -c '
  printf "%s" "{\"tool_input\":{\"command\":\"gh pr merge 5\"}}" | PATH=/tmp/pg/shortawk:/usr/bin:/bin /bin/bash scripts/hooks/pipeline-guard.sh 2>/dev/null; [ $? = 1 ]'

# Long command lines are read in time linear in their length: a 600 KB
# heredoc and a 600 KB quoted message each in well under the hook's 10 s.
pg_big() { # KB KIND: a command line of that size
  awk -v kb="$1" -v kind="$2" 'BEGIN {
    if (kind == "heredoc") { printf "git commit -F - <<'"'"'EOF'"'"'\n"; for (i = 0; i < kb * 16; i++) printf "line %d with \"quotes\" and $(not run) go test ./...\n", i; printf "EOF\ngh pr merge 5" }
    else if (kind == "words") { printf "echo"; for (i = 0; i < kb * 100; i++) printf " \"w%06d\"", i; printf " && gh pr merge 5" }
    else { printf "git commit -m \""; for (i = 0; i < kb * 205; i++) printf "word "; printf "\" && gh pr merge 5" } }'
}
export -f pg_big
for k in heredoc quoted words; do
  check "pipeline guard: a 600 KB $k command is read to its end in time" bash -c '
    pg_big 600 "$1" | jq -Rs "{tool_input: {command: .}}" >/tmp/pg/big.json &&
    PATH=/usr/bin:/bin timeout 8 bash scripts/hooks/pipeline-guard.sh </tmp/pg/big.json 2>/dev/null; [ $? = 2 ]' _ "$k"
done
check "pipeline guard: guard-lib.sh is shared, not copied" bash -c '
  [ "$(grep -l "^read -r -d .. TOK_AWK" scripts/hooks/*.sh)" = scripts/hooks/guard-lib.sh ]'
