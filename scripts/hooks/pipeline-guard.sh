#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# How agents drive the delivery pipeline, as a Claude Code PreToolUse hook on
# Bash beside host-guard.sh, reading command lines the same way (guard-lib.sh).
# It refuses, each time naming what to run instead:
#   gh pr merge, a merge through gh api   scripts/queue.sh
#   git push to main, --force without --force-with-lease, a push of any tag
#     but a release candidate's (vX.Y.Z-rc.N, docs/release/README.md step 1)
#   git stash with no subcommand, git stash pop
#   git worktree add outside the checkout's .worktrees/
#   git add or git commit naming a *.local.md, docs/*.local/ or LEM_Workbench_02.html
#   scripts/gate.sh's whole local run from a worktree under .worktrees/
#     (the full gate is CI's): --quick, --dry-run, --files, GATE_ONLY=..., or --full-local
#   a suite that makes many Docker networks, from a checkout whose scripts do
#     not hold themselves to the machine's limit (scripts/lib/build.sh): merge
#     main. go-test.sh, with its one network, is not such a suite
#
# Agents push with the maintainer's own credentials, so GitHub's rulesets
# cannot tell them apart: this is the only layer that is the agent's alone.
# It catches the honest mistake; it is not a sandbox. A command hidden in a
# variable or a heredoc fed to a shell is not seen; scripts/check-pr-diff.sh
# and the rulesets on main and on v* tags stand behind it.
#
#   scripts/hooks/pipeline-guard.sh                 hook input (JSON) on stdin
#   scripts/hooks/pipeline-guard.sh --command CMD   check one command line (cwd: $PWD)
# Exit 0: allowed. Exit 2: refused, the reason on stderr.

set -uo pipefail

GUARD_NAME=pipeline-guard
# bash scripts/gate.sh is scripts/gate.sh here.
GUARD_SCRIPTS=1
# shellcheck source=guard-lib.sh
. "${BASH_SOURCE[0]%/*}/guard-lib.sh" || {
  echo "${BASH_SOURCE[0]%/*}/guard-lib.sh is missing, so no Bash command can be checked: restore it yourself: ! git -C \"$(cd "${BASH_SOURCE[0]%/*}/../.." && pwd)\" checkout HEAD -- scripts/hooks" >&2
  exit 2
}

RELEASE_TAG='^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'
RC_TAG='^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})-rc\.[1-9][0-9]{0,8}$'

# A path as given (relative to DIR), made absolute.
abs() { local d="$CWD"; CWD="$2"; norm "$1"; CWD="$d"; }

check_gh() { # SEGMENT WORDS... (after "gh")
  local seg="$1"
  shift
  # gh's flags before the command (gh -R o/r pr merge 5).
  while [ $# -gt 0 ]; do
    case "$1" in
      -R | --repo | --hostname) shift 2 || shift ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  case "${1:-} ${2:-}" in
    "pr merge")
      refuse "the merge queue is entered through scripts/queue.sh, which checks the gate and keeps changes to CI apart: scripts/queue.sh --wait N [N...]" "$seg" ;;
  esac
  if [ "${1:-}" = api ]; then
    local w
    for w in "$@"; do
      case "$w" in
        *enqueuePullRequest* | *mergePullRequest* | *enablePullRequestAutoMerge* | */pulls/*/merge | */pulls/*/merge\?*)
          refuse "a merge through the API: the merge queue is entered through scripts/queue.sh --wait N [N...]" "$seg" ;;
      esac
    done
  fi
  return 0
}

local_path() { # a pathspec that names a maintainer-only file
  local p="${1#:(top)}" b
  p="${p#./}"
  b="${p##*/}"
  [[ "$b" == *.local.md || "$b" == LEM_Workbench_02.html ]] && return 0
  [[ "/$p/" == */docs/*.local/* ]]
}

check_push() { # SEGMENT DIR WORDS... (after "push")
  local seg="$1" dir="$2"
  shift 2
  local force=0 lease=0 tagsall=0 delete=0 all=0 w
  local -a pos=()
  while [ $# -gt 0 ]; do
    w="$1"
    shift
    case "$w" in
      --) pos+=("$@"); break ;;
      --force) force=1 ;;
      --force-with-lease | --force-with-lease=*) lease=1 ;;
      --tags | --follow-tags | --mirror) tagsall=1 ;;
      --all | --branches) all=1 ;;
      --delete) delete=1 ;;
      --repo=* | --push-option=* | --receive-pack=* | --exec=* | --signed=* | --recurse-submodules=*) ;;
      --repo) [ $# -gt 0 ] && { pos=("$1" "${pos[@]}"); shift; } ;;
      --push-option | --receive-pack | --exec) shift ;;
      --*) ;;
      -o) shift ;;
      -?*)
        [[ "$w" == *f* ]] && force=1
        [[ "$w" == *d* ]] && delete=1
        [[ "$w" == *o ]] && shift
        ;;
      *) pos+=("$w") ;;
    esac
  done
  [ "$tagsall" = 0 ] || refuse "a push of every tag: only a release candidate's tag is pushed from here, by its name: git push origin vX.Y.Z-rc.N" "$seg"
  [ "$all" = 0 ] || refuse "git push --all pushes main too: push the branch by name: git push -u origin <branch>" "$seg"
  local -a specs=("${pos[@]:1}")
  if [ "${#specs[@]}" = 0 ] || { [ "${#specs[@]}" = 1 ] && [[ "${specs[0]}" == HEAD || "${specs[0]}" == @ ]]; }; then
    local cur
    cur="$(git -C "$dir" symbolic-ref --quiet --short HEAD 2>/dev/null)" || cur=""
    [ "$cur" != main ] || refuse "a push from main goes to main, which takes changes only through the merge queue: commit on a branch and open a pull request (gh pr create)" "$seg"
    specs=()
  fi
  local s src dst name tag=0 ok=0
  [ "${specs[0]:-}" != tag ] || specs=("refs/tags/${specs[1]:-}")
  for s in "${specs[@]}"; do
    [[ "$s" != +* ]] || { force=1; s="${s#+}"; }
    src="${s%%:*}" dst="${s#*:}"
    [ -n "$dst" ] || dst="$src"
    case "$dst" in
      main | refs/heads/main | heads/main)
        refuse "main takes changes only through the merge queue: push your branch and open a pull request (gh pr create), then scripts/queue.sh" "$seg" ;;
    esac
    name="${dst#refs/tags/}"
    # A tag by the ref's form: refs/tags/, the tag keyword, a release tag's
    # shape (vX.Y.Z or vX.Y.Z-rc.N, which may not exist yet where the hook
    # runs: git tag ... && git push ...) unless it is a local branch, or a
    # name that is a local tag and not a local branch. v1.2.3-fix is a branch.
    if [[ "$dst" == refs/tags/* || "$src" == refs/tags/* ]] ||
      { [[ "$name" =~ $RELEASE_TAG || "${src#refs/tags/}" =~ $RELEASE_TAG ]] &&
        ! git -C "$dir" show-ref --verify --quiet "refs/heads/$name" 2>/dev/null; } ||
      { [[ "$dst" != refs/* ]] && git -C "$dir" show-ref --verify --quiet "refs/tags/$dst" 2>/dev/null &&
        ! git -C "$dir" show-ref --verify --quiet "refs/heads/$dst" 2>/dev/null; }; then
      tag=1
      # The one exception: a candidate's tag, pushed alone, by its own name.
      if [ "${#specs[@]}" = 1 ] && [ "$delete" = 0 ] && [[ "$name" =~ $RC_TAG ]] &&
        [[ "${src#refs/tags/}" == "$name" ]]; then ok=1; fi
    fi
  done
  if [ "$tag" = 1 ] && [ "$ok" = 0 ]; then
    refuse "a push of a tag: only a release candidate's tag is pushed from here, alone and by its name (git push origin vX.Y.Z-rc.N, docs/release/README.md step 1); a stable tag is the maintainer's to push" "$seg"
  fi
  if [ "$tag" = 1 ] && { [ "$force" = 1 ] || [ "$lease" = 1 ]; }; then
    refuse "a forced push of a tag: a release tag never moves" "$seg"
  fi
  if [ "$force" = 1 ] && [ "$lease" = 0 ]; then
    refuse "a force push without a lease overwrites what someone else pushed: git push --force-with-lease" "$seg"
  fi
  return 0
}

check_git() { # SEGMENT WORDS... (after "git")
  local seg="$1" dir="$CWD"
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      -C) dir="$(abs "${2:-.}" "$dir")"; shift 2 || shift ;;
      -c | --git-dir | --work-tree | --namespace | --exec-path | --config-env) shift 2 || shift ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || return 0
  local sub="$1" w
  shift
  case "$sub" in
    push) check_push "$seg" "$dir" "$@" ;;
    merge)
      [ "$dir" != "$CWD" ] || dir="${SUITE_DIR:+$(suite_abs .)}"
      [[ " $* " != *" origin/main "* ]] || [ -z "$dir" ] || SUITE_MERGED+=("$dir") ;;
    stash)
      case "${1:-}" in
        '' | -*) refuse "git stash: stash entries are shared by every worktree of the checkout, so another agent's pop can take yours: commit the work on a branch (git switch -c wip/<name> && git commit)" "$seg" ;;
        pop) refuse "git stash pop drops the entry even when another worktree's work is what it applied: commit the work on a branch instead, or git stash apply and look before dropping" "$seg" ;;
      esac
      ;;
    worktree)
      [ "${1:-}" = add ] || return 0
      shift
      local path=""
      while [ $# -gt 0 ]; do
        case "$1" in
          -b | -B | --reason) shift 2 || shift ;;
          --) path="${2:-}"; break ;;
          -*) shift ;;
          *) path="$1"; break ;;
        esac
      done
      [ -n "$path" ] || return 0
      local common root p
      common="$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 0
      root="${common%/.git}"
      p="$(abs "$path" "$dir")"
      [[ "$p" == "$root/.worktrees/"?* ]] ||
        refuse "a worktree goes under the checkout's .worktrees/ (nothing beside the repository): git worktree add $root/.worktrees/<name> -b <branch>" "$seg"
      ;;
    add | commit)
      local skip=0
      for w in "$@"; do
        if [ "$skip" = 1 ]; then skip=0; continue; fi
        case "$w" in
          -m | -F | -C | -c | --author | --date | --file | --message | --reuse-message | --reedit-message | --fixup | --squash | --cleanup | --trailer | --pathspec-from-file | --chmod | -t | --template) skip=1; continue ;;
          -*) continue ;;
          # An exclusion keeps the file out.
          ':!'* | ':^'* | ':('*exclude*')'*) continue ;;
        esac
        ! local_path "$w" ||
          refuse "$w is the maintainer's own file (*.local.md, docs/*.local/, LEM_Workbench_02.html) and never goes into the repository: leave it out of git $sub" "$seg"
      done
      ;;
  esac
  return 0
}

check_gate() { # SEGMENT WORDS... (after scripts/gate.sh)
  local seg="$1" w a
  shift
  [[ "$CWD/" == */.worktrees/?* ]] || return 0
  for w in "$@"; do
    case "$w" in --quick | --dry-run | --full-local | --files | --files=*) return 0 ;; esac
  done
  for a in "${GUARD_ASSIGN[@]}"; do
    [[ "$a" != GATE_ONLY=* ]] || return 0
  done
  # export GATE_ONLY=... earlier on the same command line.
  [[ "$GUARD_LINE" != *GATE_ONLY=* ]] || return 0
  refuse "the whole local gate from an agent's worktree: the full gate is CI's, on the pull request and in the queue. Run what you changed: scripts/gate.sh --quick, GATE_ONLY=\"go\" scripts/gate.sh, scripts/gate.sh --dry-run to see the plan; --full-local when you mean it" "$seg"
}

# The machine is shared with the person whose it is: a checkout older than the
# limit on networks would start every one of its at once and could take the
# machine's own connections down. SUITE_DIR follows a cd earlier on the line,
# and is empty where that leads somewhere the line does not say; SUITE_OLD is
# the one before it. SUITE_MERGED: where the line itself merges main first.
SUITE_DIR=.
SUITE_OLD=
SUITE_DIRS=()
SUITE_PUSHED=()
SUITE_MERGED=()
guard_scope() {
  if [ "$1" = open ]; then SUITE_DIRS+=("$SUITE_OLD" "$SUITE_DIR")
  elif [ ${#SUITE_DIRS[@]} -gt 0 ]; then SUITE_DIR="${SUITE_DIRS[-1]}" SUITE_OLD="${SUITE_DIRS[-2]}"; unset 'SUITE_DIRS[-1]' 'SUITE_DIRS[-1]'
  fi
}
guard_chdir() { suite_cd "$1"; }
# A path in REPLY with ~, the checkout's root as git tells it, and the
# variables set on the line, or in this hook's environment, put in; fails for
# one that holds more than that.
suite_path() {
  local re='^(.*)\$(\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(.*)$' top='$(git rev-parse --show-toplevel)' n v a i
  REPLY="$1"
  case "$REPLY" in "~" | "~/"*) REPLY="$HOME_DIR${REPLY#\~}" ;; esac
  for ((i = 0; i < 9; i++)); do
    [[ "$REPLY" =~ $re ]] || break
    n="${BASH_REMATCH[3]}${BASH_REMATCH[4]}" v=""
    case "$n" in
      # The line's own: this hook's are of another place.
      PWD) [ -z "$SUITE_DIR" ] || v="$(suite_abs .)" ;;
      OLDPWD) v="$SUITE_OLD" ;;
      [A-Z]*) v="${!n-}" ;;
    esac
    for a in "${GUARD_VARS[@]}"; do [[ "$a" != "$n="* ]] || v="${a#*=}"; done
    [ -n "$v" ] || return 1
    REPLY="${BASH_REMATCH[1]}$v${BASH_REMATCH[5]}"
  done
  if [[ "$REPLY" == "$top"* ]] && [ -n "$SUITE_DIR" ]; then
    v="$(suite_abs .)"
    while [ -n "$v" ] && [ ! -e "$v/.git" ]; do v="${v%/*}"; done
    [ -n "$v" ] || return 1
    REPLY="$v${REPLY#"$top"}"
  fi
  [[ "$REPLY" != *[\$\`]* ]]
}
suite_abs() { if [ "$SUITE_DIR" = . ]; then norm "$1"; else abs "$1" "$SUITE_DIR"; fi; }
suite_cd() {
  local from="$SUITE_DIR"
  [ -z "$from" ] || from="$(suite_abs .)"
  if [ "$1" = - ]; then SUITE_DIR="$SUITE_OLD"
  elif ! suite_path "$1"; then SUITE_DIR=
  elif [[ "$REPLY" == /* ]]; then SUITE_DIR="$(abs "$REPLY" /)"
  elif [ -n "$SUITE_DIR" ]; then SUITE_DIR="$(suite_abs "$REPLY")"
  fi
  SUITE_OLD="$from"
}
check_suite() { # SEGMENT SCRIPT-AS-TYPED ARGS...
  local seg="$1" script="$2" root lib merged
  shift 2
  # Those that only print something: the word where the script reads it.
  case "${script##*/} ${1:-}" in
    "burn-in.sh --plan" | "burn-in.sh --code-changed" | "rt-box.sh -h" | "rt-box.sh --help") return 0 ;;
    "gate.sh "*) case " $* " in *" --dry-run "*) return 0 ;; esac ;;
  esac
  suite_path "$script" || return 0
  [[ "$REPLY" == /* ]] || [ -n "$SUITE_DIR" ] || return 0
  root="$(suite_abs "$REPLY")"
  root="${root%/scripts/*}"
  lib="$root/scripts/lib/build.sh"
  [ -f "$lib" ] || return 0
  for merged in "${SUITE_MERGED[@]}"; do
    # The checkout it is in, not one around that.
    while [ -n "$merged" ] && [ ! -e "$merged/.git" ]; do merged="${merged%/*}"; done
    [ "$merged" != "$root" ] || return 0
  done
  ! grep -q '^lem_host_enter() {' "$lib" 2>/dev/null || return 0
  refuse "the scripts of $root are older than the limit on Docker networks that keeps this machine usable: merge main there first (git fetch origin && git merge origin/main), then run it again. A copy that cannot take main, such as a review of someone's branch: read what CI found (gh pr checks <number>), or run scripts/go-test.sh, which makes one network and is not refused" "$seg"
}

guard_check() { # DEPTH SEGMENT PROGRAM ARGS...
  local seg="$2" word="$3" prog="${3##*/}"
  shift 3
  case "$prog" in
    gh) check_gh "$seg" "$@" ;;
    git) check_git "$seg" "$@" ;;
    export | declare | readonly) GUARD_VARS+=("$@") ;;
    cd | pushd)
      [ "${1:-}" != -- ] || shift
      [ "$prog" = cd ] || SUITE_PUSHED+=("$SUITE_DIR")
      [ $# = 0 ] || [[ "$1" == -?* ]] || suite_cd "$1" ;;
    popd)
      if [ ${#SUITE_PUSHED[@]} -gt 0 ]; then SUITE_DIR="${SUITE_PUSHED[-1]}"; unset 'SUITE_PUSHED[-1]'; fi ;;
    gate.sh | runtime-e2e.sh | e2e.sh | rt-box.sh | burn-in.sh | bundle-test.sh | preview.sh | term-bench.sh)
      check_suite "$seg" "$GUARD_WORD" "$@" ;;
  esac
  case "$prog" in
    gate.sh) [[ "$word" == gate.sh || "$word" == */scripts/gate.sh || "$word" == scripts/gate.sh ]] && check_gate "$seg" "$@" ;;
  esac
  return 0
}

guard_main "$@"
