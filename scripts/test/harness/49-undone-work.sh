#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# check-undone-work.sh in a real repository: main holds a base and three
# merged pull requests; each case is a branch, checked against main.
UW=/tmp/uw
uw_git() { PATH=/usr/bin:/bin git -C "$UW" -c user.name=t -c user.email=t@t "$@" >/dev/null 2>&1; }
uw_put() { # FILE TEXT
  mkdir -p "$UW/$(dirname "$1")"
  printf '%s\n' "$2" >"$UW/$1"
}
uw_merge() { # NUMBER, then FILE TEXT pairs: a pull request merged into main
  local n="$1"
  shift
  uw_git switch -q -c "pr-$n" main || return 1
  while [ $# -gt 0 ]; do uw_put "$1" "$2"; shift 2; done
  uw_git add -A && uw_git commit -qm "pr $n: work" && uw_git switch -q main &&
    uw_git merge -q --no-ff -m "Merge pull request #$n from o/pr-$n" "pr-$n"
}
uw_reset() { # main: base (tag cut), then #1, #2 and #3
  rm -rf "$UW"
  PATH=/usr/bin:/bin git init -q -b main "$UW"
  cp -r "$REPO/scripts" "$UW/"
  uw_put a.txt "a: base" && uw_put b.txt "b: base" && uw_put old.txt "old: base" && uw_put lib/x.txt x
  uw_git add -A && uw_git commit -qm base && uw_git tag cut
  uw_merge 1 a.txt "a: one" new1.txt "one" &&
    uw_merge 2 b.txt "b: two" &&
    uw_merge 3 a.txt "a: three" new3.txt "three"
}
uw() { (cd "$UW" && PATH=/usr/bin:/bin bash "${UW_SCRIPT:-scripts/check-undone-work.sh}" main) >/tmp/uw.out 2>&1; }
uw_refused() { local rc=0; uw || rc=$?; [ "$rc" = 1 ]; }
uw_commit() { uw_git add -A && uw_git commit -qm "${1:-feat: x}"; }
# A branch cut at CUT with its work, squashed onto main as it is now.
uw_stale() { # CUT
  uw_git switch -q -c feat "$1" && uw_put feat.txt mine && uw_commit && uw_git reset --soft main && uw_commit "feat: squashed"
}

check "undone work: the planted repository is as the cases need it" eval 'uw_reset && uw_git switch -q -c feat main && uw'

# Refused.
uw_reset && uw_stale cut
check "undone work refuses: a branch squashed onto a main three merges on" uw_refused
uw_says() {
  local s
  for s in "#1 from" "#2 from" "#3 from" "    new1.txt" "    b.txt" "git switch -c redo" "git revert -m 1" "    This reverts commit "; do
    grep -qF -- "$s" /tmp/uw.out || return 1
  done
}
check "undone work: the refusal names the merges, the files, and what to do" uw_says
uw_cure() { # the command it prints, run
  local cmd
  cmd="$(sed -n 's/^ *\(git switch -c redo .*\)$/\1/p' /tmp/uw.out)"
  [ -n "$cmd" ] && (cd "$UW" && export PATH=/usr/bin:/bin GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t GIT_MERGE_AUTOEDIT=no && eval "$cmd") >/dev/null 2>&1 &&
    uw && [ "$(cat "$UW/a.txt")" = "a: three" ] && [ -f "$UW/new1.txt" ] && [ "$(cat "$UW/feat.txt")" = mine ]
}
check "undone work: the command it prints gives the branch back with the merged work and its own" uw_cure
uw_reset && uw_stale cut
uw_said() { # the lines it prints for a rollback that is meant, in a commit message
  uw_refused && uw_git commit -q --amend -m "feat: back to the base" -m "$(sed -n 's/^    \(This reverts commit .*\)/\1/p' /tmp/uw.out)" && uw
}
check "undone work: the lines it prints for a rollback that is meant are accepted" uw_said
uw_reset && uw_stale 'main^1'
check "undone work refuses: a main one merge on" uw_refused
uw_reset && uw_git switch -q -c feat cut && uw_put feat.txt mine && uw_put b.txt "b: mine" && uw_commit &&
  uw_git reset --soft main && uw_commit
check "undone work refuses: an old tree whose own work is on a file merged since" uw_refused
uw_reset && uw_git switch -q -c feat cut && uw_git rm -q old.txt && uw_put feat.txt mine && uw_commit &&
  uw_git reset --soft main && uw_commit
check "undone work refuses: an old tree whose own work deletes a file beside those added since" uw_refused
uw_reset && uw_stale cut && uw_put feat2.txt more && uw_commit "feat: more"
check "undone work refuses: the squash under a later commit" uw_refused
uw_reset && uw_stale cut && uw_git switch -q main && uw_merge 4 c.txt four && uw_git switch -q feat && uw_git merge -q --no-edit main
check "undone work refuses: the squash, main merged into the branch since" uw_refused
uw_reset && uw_stale cut && uw_git switch -q main && uw_git merge -q --no-ff -m "Merge pull request #9 from o/feat" feat
uw_from_queue() { local rc=0; (cd "$UW" && PATH=/usr/bin:/bin bash scripts/check-undone-work.sh 'main^1') >/tmp/uw.out 2>&1 || rc=$?; [ "$rc" = 1 ]; }
check "undone work refuses: seen from GitHub's merge commit of the pull request" uw_from_queue
uw_reset && uw_git switch -q -c feat cut && uw_put feat.txt mine && uw_commit && uw_git merge -q -s ours --no-edit main
check "undone work refuses: a merge of main that kept the branch's side of everything" uw_refused
uw_nobase() { local rc=0; (cd "$UW" && PATH=/usr/bin:/bin bash scripts/check-undone-work.sh nosuch) >/tmp/uw.out 2>&1 || rc=$?; [ "$rc" = 2 ]; }
check "undone work: no merge base is no pass" uw_nobase

# Passed.
uw_pass() { check "undone work passes: $1" uw; }
uw_reset && uw_git switch -q -c feat cut && uw_put feat.txt mine && uw_commit
uw_pass "a branch that is only behind"
uw_git reset -q --soft "$(PATH=/usr/bin:/bin git -C "$UW" merge-base HEAD main)" && uw_commit
uw_pass "a squash onto the merge base"
uw_git merge -q --no-edit main
uw_pass "main merged into the branch"
uw_reset && uw_git switch -q -c feat main && uw_git rm -q old.txt b.txt && uw_put feat.txt mine && uw_commit
uw_pass "a deletion of files beside other work"
uw_reset && uw_git switch -q -c feat main && uw_git rm -q new1.txt && uw_put feat.txt mine && uw_commit
uw_pass "a deletion of what an earlier pull request added, beside other work"
uw_reset && uw_git switch -q -c feat main && uw_git rm -q new3.txt && uw_put feat.txt mine && uw_commit
uw_pass "a deletion of one of the files the newest pull request added, beside other work"
uw_reset && uw_git switch -q main && uw_merge 4 only.txt four && uw_git switch -q -c feat main && uw_git rm -q only.txt && uw_commit "docs: drop it"
uw_pass "a deletion of all the newest pull request added, and nothing else"
uw_put feat.txt mine && uw_commit
uw_pass "that deletion in a commit of its own, then other work"
uw_reset && uw_git switch -q -c feat main && uw_git rm -q -r a.txt b.txt old.txt new1.txt new3.txt && uw_put feat.txt mine && uw_commit
uw_pass "a rewrite that deletes every file"
uw_lib_gone() { # a directory whose newest file came with the newest merge, deleted beside other work
  uw_reset && uw_git switch -q main && uw_merge 4 lib/sub/y.txt y &&
    uw_git switch -q -c feat main && uw_git rm -q -r lib && uw_put feat.txt mine && uw_commit
}
uw_lib_gone
uw_pass "a deletion of the directory the newest pull request added a file to, beside other work"
uw_renamed() { # all the newest merge added, renamed and edited beside other work
  uw_reset && uw_git switch -q main && uw_merge 4 only.txt "$(seq 30)" &&
    uw_git switch -q -c feat main && uw_git mv only.txt moved.txt && uw_put moved.txt "$(seq 31)" && uw_put feat.txt mine && uw_commit
}
uw_renamed
uw_pass "a rename of the file the newest pull request added, beside other work"
uw_reset && uw_git switch -q -c feat main && uw_git revert --no-edit -m 1 HEAD
uw_pass "git revert of the newest merge"
uw_put feat.txt mine && uw_git add -A && uw_git commit -q --amend --no-edit
uw_pass "that revert with other work amended into it, its message kept"
uw_git commit -q --amend -m "feat: back" -m "$(PATH=/usr/bin:/bin git -C "$UW" log -1 --format=%B | sed 's/^/    /')"
uw_pass "that revert, its message kept indented"
uw_rename_undone() { # the newest merge renamed a file; the commit takes that back, its message its own
  uw_reset && uw_git switch -q -c pr-4 main && uw_git mv old.txt moved.txt && uw_git commit -qm "pr 4: work" && uw_git switch -q main &&
    uw_git merge -q --no-ff -m "Merge pull request #4 from o/pr-4" pr-4 &&
    uw_git switch -q -c feat main && uw_git revert --no-edit -m 1 HEAD && uw_git commit -q --amend -m "drop it"
}
uw_rename_undone
uw_pass "an undoing of a merge that renamed a file, and nothing else"
uw_reset && uw_git switch -q -c feat main && uw_git revert --no-edit -m 1 'HEAD^1'
uw_pass "git revert of an earlier merge"
uw_reset && uw_stale cut && uw_git checkout main -- a.txt b.txt new1.txt new3.txt && uw_commit "fix: put main's files back"
uw_pass "an old tree whose files a later commit put back"

# Without each rule, its case turns: a rule that does nothing is found here.
uw_mutant() { # NAME SED refused|passes: what the case turns into
  sed "$2" "$REPO/scripts/check-undone-work.sh" >"$UW/scripts/m.sh"
  cmp -s "$REPO/scripts/check-undone-work.sh" "$UW/scripts/m.sh" && { bad "undone work mutant $1: nothing changed"; return; }
  if [ "$3" = passes ]; then
    check "undone work: refused with its rule ($1)" uw_refused
    check "undone work: passes without it ($1)" eval 'UW_SCRIPT=scripts/m.sh uw'
  else
    check "undone work: passes with its rule ($1)" uw
    check "undone work: refused without it ($1)" eval 'UW_SCRIPT=scripts/m.sh uw_refused'
  fi
}
uw_reset && uw_stale cut
uw_mutant "the verdict" 's/^  fail=1$/  :/' passes
uw_reset && uw_git switch -q -c feat main && uw_git rm -q new3.txt && uw_put feat.txt mine && uw_commit
uw_mutant "a file kept" "s/^    if grep -q '^kept' .*/    :/" refused
uw_lib_gone
uw_mutant "a file gone with its directory" 's/ || with_its_directory(f)//' refused
uw_renamed
uw_mutant "a file renamed" 's/moved_on(f) || //' refused
uw_rename_undone
uw_mutant "a rename taken back" 's/ && !(renamed\[f\] in was.*) }$/ }/' refused
uw_reset && uw_git switch -q -c feat main && uw_git revert --no-edit -m 1 HEAD && uw_git commit -q --amend -m "drop it"
uw_mutant "the undoing alone" "/^  grep -q '^own' /d" refused
uw_reset && uw_git switch -q -c feat main && uw_git revert --no-edit -m 1 HEAD && uw_put feat.txt mine && uw_git add -A && uw_git commit -q --amend --no-edit
uw_git commit -q --amend -m "feat: back" -m "$(PATH=/usr/bin:/bin git -C "$UW" log -1 --format=%B | sed 's/^/    /')"
uw_mutant "a revert named, indented" 's/\^\[\[:space:\]\]\*This/^This/' refused
uw_mutant "a revert named" 's/^    \[ "\$r" != "\$1" \] || return 0$/    :/; s/^    if git merge-base --is-ancestor "\$r" "\$1".*/    :/' refused

# In the gate's cheap job, on a pull request and in the queue, and locally.
uw_wired() { # gate.yml
  local job
  job="$(sed -n '/^  license-headers:$/,/^  [a-z]/p' "$1")"
  grep -qxF '          fetch-depth: 0' <<<"$job" &&
    [ "$(grep -xF -B1 '        run: ./scripts/check-undone-work.sh' <<<"$job" | head -1)" = '      - name: No merged work undone unsaid (scripts/check-undone-work.sh)' ]
}
check "undone work: wired into gate.yml's license-headers job, on every event" uw_wired .github/workflows/gate.yml
sed '/run: .\/scripts\/check-undone-work.sh/d' .github/workflows/gate.yml >/tmp/uw-gate.yml
uw_unwired() { ! uw_wired "$1"; }
check "undone work wiring guard: a gate.yml without it fails" uw_unwired /tmp/uw-gate.yml
check "undone work: gate.sh runs it too" grep -q '^  scripts/check-undone-work.sh >>' scripts/gate.sh
