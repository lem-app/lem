#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Land several reviewed pull requests as one: a branch from main with one
# merge of each, unchanged, as a pull request of its own. Its Gate and its
# queue run each happen once for all of them; the merge queue alone would
# build every entry (merging them together saves no build).
#
#   scripts/rollup.sh N@COMMIT [N@COMMIT...]  # build it, open it, queue it, and see each member merged
#   scripts/rollup.sh --add N@COMMIT [--add N@COMMIT...] BATCH
#                                             # the same from a batch and more members, or a member at a newer commit
#   scripts/rollup.sh --drop N [--drop N...] BATCH
#                                             # the same from the rest of a batch
#   scripts/rollup.sh --ready                 # each open pull request: does it merge, with which others not, does it change CI
#   scripts/rollup.sh --blame BATCH           # the failed jobs of a batch, and whose they likely are
#   scripts/rollup.sh --settle BATCH          # after it merged: each member merged, or closed with a pointer
#   scripts/rollup.sh --check BATCH COMMIT    # its members are as they were merged (queue.sh asks)
#   scripts/rollup.sh --is-batch COMMIT       # exit 0 for a commit this script would build, 1 for another (gate.yml's plan asks)
#   --with-ci-paths                           # changes to CI and others in one batch
#   --compete-with-open-batch                 # open one while another is open: both are slower for it
#
# One batch at a time: each has a Gate and a queue run of its own, on the same
# runners, so a second one delays both. While one is open a new one is refused.
# --add and --drop put one in its place: the old one is closed, and its Gate and
# queue runs are cancelled.
#
# COMMIT is the one the review read, all 40 digits: fewer could be made to
# match another. That a pull request was reviewed is for whoever runs this to
# know. Refused: a member that is not open, is a draft, or has another head
# than COMMIT; and changes to CI beside others, as in scripts/queue.sh.
# A stack is named from the bottom up, each at its own commit. Refused: one that
# stands on a branch no earlier member brings, or that does not hold the very
# commit given for that member, which was then changed after it was built on.
# Merges are made without a checkout; every member that conflicts is named, with
# what it conflicts with and the files, and stops it.
# A run that ended while its batch was still in the queue is finished by --settle.
# Once the batch is open, the members' own Gates of those commits are cancelled.
#
# The branch is the record of its members: each commit on it is the merge of
# one, `Merge #N: title`, with the member's commit as second parent. Its name
# is the record of the commit this script built, land/rollup-COMMIT: a batch
# with any other head, however well formed, holds what nobody vouched for, and
# is neither queued nor built again. So is one put together by hand.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT
POLL="${LEM_QUEUE_POLL:-60}"
QUEUE_SH="${LEM_ROLLUP_QUEUE:-$REPO_ROOT/scripts/queue.sh}"

usage() { sed -n 's/^#   scripts/usage: scripts/p' "$0" >&2; exit 2; }
die() { echo "rollup: $*" >&2; exit 1; }

# Read from the commit itself: a runner's checkout has no history behind it. A
# commit that only looks like one is tested more, not less.
if [ "${1:-}" = --is-batch ]; then
  [ $# = 2 ] || usage
  raw="$(git cat-file commit "$2")" || { echo "rollup: $2 could not be read" >&2; exit 2; }
  [ "$(sed '/^$/q' <<<"$raw" | grep -c '^parent ')" = 2 ] || exit 1
  grep -qE '^Merge #[0-9]+: ' <<<"$(sed '1,/^$/d' <<<"$raw" | head -n 1)" || exit 1
  exit 0
fi

mode=build with_ci="" compete=""
add=() drop=() gone=() args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --add) [ $# -gt 1 ] || usage; mode=rebuild; add+=("$2"); shift ;;
    --drop) [[ "${2:-}" =~ ^[0-9]+$ ]] || usage; mode=rebuild; drop+=("$2"); shift ;;
    --ready) mode=ready ;;
    --blame) mode=blame ;;
    --check) mode=check ;;
    --settle) mode=settle ;;
    --with-ci-paths) with_ci=--with-ci-paths ;;
    --compete-with-open-batch) compete=1 ;;
    -*) usage ;;
    *) args+=("$1") ;;
  esac
  shift
done
whole() { # N@COMMIT...
  local a
  for a in "$@"; do
    [[ "$a" =~ ^#?[0-9]+(@[0-9a-f]*)?$ ]] || usage
    [[ "$a" =~ ^[0-9]+@[0-9a-f]{40}$ ]] || { echo "rollup: $a names no whole commit: N@COMMIT, with the 40 digits the review read" >&2; exit 2; }
  done
}
whole "${add[@]}"
case "$mode" in
  build) [ "${#args[@]}" -gt 0 ] || usage; whole "${args[@]}" ;;
  ready) [ "${#args[@]}" = 0 ] || usage ;;
  check) [ "${#args[@]}" = 2 ] && [[ "${args[0]}" =~ ^[0-9]+$ && "${args[1]}" =~ ^[0-9a-f]{40}$ ]] || usage ;;
  *) [ "${#args[@]}" = 1 ] && [[ "${args[0]}" =~ ^[0-9]+$ ]] || usage ;;
esac

# pr N: state, draft, whether it is a fork's, base branch, head branch, head commit and title into P_*.
pr() {
  local out
  out="$(gh pr view "$1" --json state,isDraft,isCrossRepository,baseRefName,headRefName,headRefOid,title \
    -q '[.state, (.isDraft | tostring), (.isCrossRepository | tostring), .baseRefName, .headRefName, .headRefOid, .title] | @tsv')" || die "#$1 could not be read"
  IFS=$'\t' read -r P_STATE P_DRAFT P_FORK P_BASE P_BRANCH P_HEAD P_TITLE <<<"$out"
  [[ "$P_HEAD" =~ ^[0-9a-f]{40}$ ]] || die "#$1 could not be read"
}

fetch() { git fetch -q origin "+refs/heads/main:refs/remotes/origin/main" "$@" || die "could not fetch from origin"; }
MAIN=refs/remotes/origin/main

# members COMMIT [MAIN]: `N COMMIT-OF-N` for each member of the batch that ends in
# COMMIT, in order, MAIN being main without it. Fails when anything but the unchanged merge of one is on it.
members() {
  local c p1 p2 more subject n tree list
  list="$(git rev-list --first-parent --reverse "${2:-$MAIN}..$1")" || return 1
  [ -n "$list" ] || { echo "rollup: nothing on it that main has not" >&2; return 1; }
  for c in $list; do
    read -r _ p1 p2 more <<<"$(git rev-list --parents -n 1 "$c")"
    subject="$(git log -1 --format=%s "$c")"
    n="$(sed -nE 's/^Merge #([0-9]+): .*$/\1/p' <<<"$subject")"
    [ -n "$n" ] && [ -n "${p2:-}" ] && [ -z "${more:-}" ] || { echo "rollup: ${c:0:8} ($subject) is not the merge of a member" >&2; return 1; }
    tree="$(git merge-tree --write-tree "$p1" "$p2" 2>/dev/null)" && [ "$tree" = "$(git rev-parse "$c^{tree}")" ] ||
      { echo "rollup: ${c:0:8} holds more than the merge of #$n" >&2; return 1; }
    echo "$n $p2"
  done
}

# as_built BATCH: P_* are the batch's, its branch is in this repository, where
# this script pushes, and its head is the commit that branch was named for.
as_built() {
  [[ "$P_BRANCH" == land/rollup-* ]] || die "#$1 is no batch (its branch is $P_BRANCH)"
  [ "$P_FORK" = false ] || die "#$1 is no batch: its branch is in a fork, where anyone can give one a batch's name and shape. Build a batch from the members, each at the commit its review read"
  [ "$P_BRANCH" = "land/rollup-$P_HEAD" ] ||
    die "#$1's head ${P_HEAD:0:8} is not the commit scripts/rollup.sh built for $P_BRANCH: pushed to since, or made by hand. Build a batch from the members, each at the commit its review read"
}

# One a line, and as they are: git would put a name with a quote, a backslash or
# a letter beyond ASCII in quotes, and no path rule knows that. A line break in
# a name would make two of it.
changed() { git diff -z --name-only --no-renames "$1" "$2" | tr '\n\0' '?\n'; } # COMMIT COMMIT

# What COMMIT changes. From one of several merge bases the difference also holds
# what main itself brought: there it is what a merge into main would change.
files_of() { # COMMIT
  local bases b tree
  bases="$(git merge-base --all "$MAIN" "$1")" || die "${1:0:8} has no commit in common with main"
  if [ "$(wc -l <<<"$bases")" -gt 1 ] && tree="$(git merge-tree --write-tree "$MAIN" "$1" 2>/dev/null)"; then
    changed "$MAIN" "$tree"
  else
    for b in $bases; do changed "$b" "$1" || die "$b and $1 could not be compared"; done | sort -u
  fi
}
changes_ci() { # COMMIT; the paths into $SCRATCH/ci
  local k
  files_of "$1" >"$SCRATCH/f" || die "what ${1:0:8} changes could not be read"
  k="$(bash "$REPO_ROOT/scripts/ci-paths.sh" --classify "$SCRATCH/f")" || die "scripts/ci-paths.sh --classify failed"
  sed -n 's/^ci //p' <<<"$k" >"$SCRATCH/ci"
  [ -s "$SCRATCH/ci" ]
}
# Says so when COMMIT has several merge bases with main.
bases_of() { # COMMIT
  local n
  n="$(git merge-base --all "$MAIN" "$1" | wc -l)"
  [ "$n" -le 1 ] || echo "it has $n merge bases with main: merge origin/main into it"
}
# The files in which two commits conflict, on one line: nothing when they merge.
clash() { # COMMIT COMMIT
  local rc=0
  git merge-tree --write-tree --name-only --no-messages "$1" "$2" >"$SCRATCH/tree" 2>"$SCRATCH/err" || rc=$?
  [ "$rc" -le 1 ] || die "${2:0:8} could not be merged: $(cat "$SCRATCH/err")"
  [ "$rc" = 1 ] || return 0
  sed 1d "$SCRATCH/tree" | sort -u | paste -sd' ' | grep . || echo "(git names no file)"
}

check_batch() { # BATCH COMMIT
  local n c bad=0 list
  pr "$1"
  [ "$P_HEAD" = "$2" ] || die "#$1's head is ${P_HEAD:0:8}, not ${2:0:8}"
  as_built "$1"
  fetch "refs/pull/$1/head"
  list="$(members "$2")" || die "#$1 is refused: rebuild it from its members"
  while read -r n c; do
    pr "$n"
    if [ "$P_STATE" != OPEN ]; then
      echo "rollup: #$n is $P_STATE since #$1 was built" >&2; bad=1
    elif [ "$P_DRAFT" = true ]; then
      echo "rollup: #$n is a draft since #$1 was built" >&2; bad=1
    elif [ "$P_HEAD" != "$c" ]; then
      echo "rollup: #$n was pushed to since #$1 was built: its head is ${P_HEAD:0:8}, and the batch holds ${c:0:8}" >&2; bad=1
    fi
  done <<<"$list"
  [ "$bad" = 0 ] || die "#$1 is not queued: scripts/rollup.sh --drop N $1 rebuilds it without a member, or build it again with the commit a review has read"
}

# The failed jobs of the newest finished Gate run of a batch, the queue's or
# its own, and beside each the members that likely broke it: those whose own
# files the failure names, else those whose paths make the job run.
blame() { # BATCH
  local batch="$1" head list run id url tier jobs job n c below own reach known key
  pr "$batch"
  head="$P_HEAD"
  fetch "refs/pull/$batch/head"
  list="$(members "$head")" || die "#$batch's members could not be read"
  run="$(gh run list --workflow gate.yml --limit 100 --json databaseId,headBranch,headSha,event,status,conclusion,url \
    -q "[.[] | select(.status == \"completed\" and .conclusion != \"cancelled\")
      | select((.event == \"merge_group\" and (.headBranch | startswith(\"gh-readonly-queue/main/pr-$batch-\")))
        or (.event == \"pull_request\" and .headSha == \"$head\"))][0] // empty | \"\\(.databaseId) \\(.event) \\(.url)\"")" ||
    die "the Gate runs could not be read"
  [ -n "$run" ] || { echo "rollup: #$batch has no finished Gate run"; return; }
  read -r id tier url <<<"$run"
  [ "$tier" = merge_group ] && tier=queue || tier=fast
  echo "rollup: #$batch, run $url"
  jobs="$(gh run view "$id" --json jobs -q '.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled") | .name')" ||
    die "run $id's jobs could not be read"
  jobs="$(grep -vx gate <<<"$jobs" || true)"
  [ -n "$jobs" ] || { echo "  no failed job"; return; }
  gh run view "$id" --log-failed >"$SCRATCH/log" 2>/dev/null || : >"$SCRATCH/log"
  while read -r n c; do
    files_of "$c" >"$SCRATCH/files.$n"
    # In a stack, what a member adds to the one below it.
    while read -r _ below; do
      [ "$below" != "$c" ] || break
      ! git merge-base --is-ancestor "$below" "$c" || changed "$below" "$c" >"$SCRATCH/files.$n"
    done <<<"$list"
    CI_TIER="$tier" bash "$REPO_ROOT/scripts/ci-paths.sh" --files "$SCRATCH/files.$n" >"$SCRATCH/plan.$n" 2>/dev/null || : >"$SCRATCH/plan.$n"
  done <<<"$list"
  while IFS= read -r job; do
    # The paths a failing test line names: a spec's, or a Go package's.
    awk -F'\t' -v j="$job" '$1 == j {sub(/^[^\t]*\t[^\t]*\t/, ""); print}' "$SCRATCH/log" |
      grep -E -e '--- FAIL: |FAIL[[:space:]]|✘|[0-9]+\) \[[a-z]+\] › ' | grep -oE '[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)+' | sort -u >"$SCRATCH/named" || true
    key="$(sed -E 's/[ (/].*//; s/-/_/g; s/^e2e$/e2e(_cp)?/' <<<"$job")"
    own="" reach="" known=""
    while read -r n _; do
      if names_own "$SCRATCH/files.$n"; then own+=" #$n"; fi
      ! grep -qE "^$key=" "$SCRATCH/plan.$n" || known=1
      ! grep -qxE "$key=true" "$SCRATCH/plan.$n" || reach+=" #$n"
    done <<<"$list"
    if [ -n "$own" ]; then echo "  $job: likely$own (the failure names its files)"
    elif [ -n "$reach" ]; then echo "  $job: of$reach (whose paths make it run)"
    elif [ -z "$known" ]; then echo "  $job: cannot tell whose (the plan does not decide it)"
    else echo "  $job: no member's paths make it run: a flake, or main itself"
    fi
  done <<<"$jobs"
  echo "  without one of them: scripts/rollup.sh --drop N $batch"
}
names_own() { # FILES: one of $SCRATCH/named is a file of them, or the package of one
  local t f
  while IFS= read -r t; do
    while IFS= read -r f; do
      [[ "$f" != *"$t" && "$t" != *"/$(dirname "$f")" && "$t" != "$(dirname "$f")" ]] || return 0
    done <"$1"
  done <"$SCRATCH/named"
  return 1
}

# Members in MN (numbers), MC (commits), MT (titles), MB (branches): validated,
# then merged. What is refused is said and counted in bad, so that one run says all of it.
MN=() MC=() MT=() MB=()
bad=0
say() { echo "rollup: $*" >&2; bad=1; }
validate() { # N@COMMIT...; sets CI, the members that change CI
  local a n c i on refs=() other=""
  CI=""
  for a in "$@"; do refs+=("refs/pull/${a%%@*}/head"); done
  fetch "${refs[@]}"
  for a in "$@"; do
    n="${a%%@*}" c="${a#*@}"
    [[ " ${MN[*]-} " != *" $n "* ]] || { say "#$n is named twice"; continue; }
    pr "$n"
    on=""
    for i in "${!MN[@]}"; do [ "${MB[$i]}" != "$P_BASE" ] || on="$i"; done
    if [ "$P_STATE" != OPEN ]; then say "#$n is $P_STATE"
    elif [ "$P_DRAFT" = true ]; then say "#$n is a draft"
    elif [ "$P_HEAD" != "$c" ]; then say "#$n's head is $P_HEAD, not the $c given for it"
    elif [ "$P_BASE" != main ] && [ -z "$on" ]; then say "#$n stands on $P_BASE, not on main: name that branch's pull request before it"
    elif ! git cat-file -e "$P_HEAD^{commit}" 2>/dev/null; then say "#$n's commit ${P_HEAD:0:8} could not be fetched"
    elif git merge-base --is-ancestor "$P_HEAD" "$MAIN"; then say "#$n is on main already"
    # What the lower one took back would come in again with the one above it.
    elif [ "$P_BASE" != main ] && ! git merge-base --is-ancestor "${MC[$on]}" "$P_HEAD"; then
      say "#$n stands on #${MN[$on]} and does not hold its ${MC[$on]:0:8}: #${MN[$on]} was changed since. Bring #$n up to it, and have that read"
    # Its title is a commit's message here too, where [skip ci] starts no Gate.
    elif ! bash "$REPO_ROOT/scripts/check-pr-title.sh" "$P_TITLE" >/dev/null; then bad=1
    else
      for i in "${!MN[@]}"; do
        ! git merge-base --is-ancestor "$P_HEAD" "${MC[$i]}" || say "#$n is part of #${MN[$i]}: name it before that one"
      done
      if changes_ci "$P_HEAD"; then CI+=" #$n"; else other+=" #$n"; fi
      MN+=("$n") MC+=("$P_HEAD") MT+=("$P_TITLE") MB+=("$P_BRANCH")
    fi
  done
  if [ -n "$CI" ] && [ -n "$other" ] && [ -z "$with_ci" ]; then
    say "$(sed 's/^ //' <<<"$CI") change CI (.github/ or scripts/) and$other do not: together main runs everything again and a release candidate waits for it. Two batches, or --with-ci-paths"
  fi
}

merge_all() { # sets TIP, to a batch without those that conflict
  local i j with files note
  TIP="$(git rev-parse "$MAIN")"
  for i in "${!MN[@]}"; do
    files="$(clash "$TIP" "${MC[$i]}")"
    if [ -n "$files" ]; then
      with=""
      [ -z "$(clash "$MAIN" "${MC[$i]}")" ] || with=main
      for ((j = 0; j < i; j++)); do
        [ -z "$(clash "${MC[$j]}" "${MC[$i]}")" ] || with+="${with:+, }#${MN[$j]}"
      done
      note="$(bases_of "${MC[$i]}")"
      say "#${MN[$i]} conflicts with ${with:-the members before it together} in: $files${note:+ ($note)}"
      continue
    fi
    TIP="$(git commit-tree "$(head -1 "$SCRATCH/tree")" -p "$TIP" -p "${MC[$i]}" -m "Merge #${MN[$i]}: ${MT[$i]}")"
  done
}

# Each was judged against main, and is merged onto those before it: what one
# takes back of another's, or main has moved into a CI path, shows only here.
ci_together() {
  [ -z "$CI$with_ci" ] && [ "${#MN[@]}" -gt 1 ] && changes_ci "$TIP" || return 0
  say "together these change CI (.github/ or scripts/), though none does alone: $(paste -sd' ' "$SCRATCH/ci" | tr -d '[:cntrl:]'). Leave out the one that brings it, or --with-ci-paths"
}

whole_batch() {
  local i
  for i in "${!MN[@]}"; do
    git merge-base --is-ancestor "${MC[$i]}" "$TIP" || die "#${MN[$i]}'s ${MC[$i]} is not in the batch"
  done
  members "$TIP" >"$SCRATCH/members" || die "the batch does not read back as its members"
}

# A member built on a dropped one brings its commits back, whatever branch it
# names as its base. Those the dropped one has from a member still here are
# that member's, and those of a member given at a newer commit are its own while
# that commit holds them.
none_of_dropped() { # N@COMMIT of each one dropped, or given anew
  local d c i kept
  for d in "$@"; do
    c="${d#*@}" kept=()
    for i in "${!MN[@]}"; do
      if [ "${MN[$i]}" = "${d%%@*}" ] || git merge-base --is-ancestor "${MC[$i]}" "$c"; then kept+=("^${MC[$i]}"); fi
    done
    for i in "${!MN[@]}"; do
      [ "$(git rev-list --count "$c" "^$MAIN" "${kept[@]}")" = "$(git rev-list --count "$c" "^$MAIN" "${kept[@]}" "^${MC[$i]}")" ] ||
        die "#${MN[$i]} carries commits of #${d%%@*}, which this batch is to be without: drop it too, or have it rebuilt without them"
    done
  done
}

# Where batch N stands, for a person.
state_of() { # N HEAD BRANCH
  local entry run
  entry="$(gh api graphql -F owner='{owner}' -F name='{repo}' -F n="$1" \
    -f query='query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){mergeQueueEntry{state}}}}' \
    -q '.data.repository.pullRequest.mergeQueueEntry.state // "none"')" || { echo "its state could not be read"; return; }
  [ "$entry" = none ] || { echo "in the merge queue ($entry)"; return; }
  run="$(gh run list --workflow gate.yml --event pull_request --commit "$2" --limit 100 --json headBranch,status,conclusion \
    -q "[.[] | select(.headBranch == \"$3\")][0] // empty | if .status == \"completed\" then .conclusion else \"running\" end")" ||
    { echo "its Gate could not be read"; return; }
  case "$run" in
    "") echo "its Gate has not started" ;;
    running) echo "its Gate is running" ;;
    success) echo "its Gate has passed, and it is not in the queue" ;;
    *) echo "its Gate ended as $run: scripts/rollup.sh --blame $1 says whose it likely is" ;;
  esac
}

# A fork can name a branch as it likes, and would stop every batch.
one_batch() { # N@COMMIT...
  local n head branch list a new
  gh pr list --state open --limit 1000 --json number,headRefName,headRefOid,isCrossRepository \
    -q '.[] | select((.isCrossRepository | not) and (.headRefName | startswith("land/rollup-"))) | [.number, .headRefOid, .headRefName] | @tsv' >"$SCRATCH/open" ||
    die "the open pull requests could not be read"
  while IFS=$'\t' read -r n head branch; do
    say "batch #$n is open: $(state_of "$n" "$head" "$branch"). A second one would compete with it for the same runners, and both would land later"
    if ! list="$(pr "$n"; as_built "$n"; fetch "refs/pull/$n/head"; members "$P_HEAD")"; then
      echo "  it cannot be built again as it is: wait for it, or close it" >&2
      continue
    fi
    new=""
    for a in "$@"; do grep -qxF "${a/@/ }" <<<"$list" || new+=" --add $a"; done
    echo "  it holds: $(tr ' \n' '@ ' <<<"$list")" >&2
    if [ -z "$new" ]; then
      echo "  all of these are in it: wait for it" >&2
    else
      echo "  wait for it, or build it again with these too:" >&2
      echo "  scripts/rollup.sh$new${with_ci:+ $with_ci} $n" >&2
    fi
  done <"$SCRATCH/open"
}

open_batch() { # sets BATCH
  local i branch url numbers
  branch="land/rollup-$TIP"
  numbers="$(printf '#%s, ' "${MN[@]}")"
  {
    echo "Reviewed pull requests, each merged in unchanged at the commit its review read, so that Gate and the merge queue run once for all of them."
    echo
    echo "| Pull request | Commit | What |"
    echo "|---|---|---|"
    # A title is someone's text: nothing in it may end the cell or call a person.
    for i in "${!MN[@]}"; do echo "| #${MN[$i]} | ${MC[$i]} | \`$(tr -d '`|' <<<"${MT[$i]}")\` |"; done
    echo
    echo "If a check fails, \`scripts/rollup.sh --blame\` says whose it likely is, and \`scripts/rollup.sh --drop\` builds the batch again without that member. One more goes in with \`--add\`, not in a second batch."
  } >"$SCRATCH/body"
  git push -q origin "$TIP:refs/heads/$branch" || die "could not push $branch"
  url="$(gh pr create --base main --head "$branch" --title "Land ${#MN[@]} reviewed changes together: ${numbers%, }" --body-file "$SCRATCH/body")" ||
    die "$branch is pushed, but its pull request could not be opened"
  BATCH="${url##*/}"
  [[ "$BATCH" =~ ^[0-9]+$ ]] || die "no pull request number in: $url"
  echo "rollup: #$BATCH carries ${numbers%, }"
}

cancel_runs() { # what they are of, what to say of it, EVENT, a condition on the run, [gh run list's arguments]
  local id
  gh run list --workflow gate.yml --event "$3" "${@:5}" --limit 100 --json databaseId,event,headBranch,headSha,status \
    -q ".[] | select(.event == \"$3\" and .status != \"completed\" and ($4)) | .databaseId" >"$SCRATCH/gates" ||
    { echo "rollup: the Gate runs of $1 could not be read: none cancelled" >&2; return 0; }
  while read -r id; do
    if gh run cancel "$id" >/dev/null; then
      echo "rollup: cancelled Gate run $id of $1$2"
    else
      echo "rollup: Gate run $id of $1 could not be cancelled" >&2
    fi
  done <"$SCRATCH/gates"
}

# The batch's Gate tests what a member's own would: one still going on the very
# commit the batch carries is cancelled. Never a queue run, nor another commit's,
# nor another pull request's of the same commit.
cancel_gates() {
  local i
  for i in "${!MN[@]}"; do
    cancel_runs "#${MN[$i]}" " at ${MC[$i]:0:8}, which #$BATCH carries (to land it alone after all: scripts/rollup.sh ${MN[$i]}@${MC[$i]})" \
      pull_request ".headSha == \"${MC[$i]}\" and .headBranch == \"${MB[$i]}\"" --commit "${MC[$i]}"
  done
}

# GitHub marks a pull request merged once its head is on its base branch,
# within moments. One that stands on another member's branch it leaves open.
settle() {
  local i try left=0
  for i in "${!MN[@]}"; do
    for try in 1 2 3 4 5; do
      pr "${MN[$i]}"
      [ "$P_STATE" = OPEN ] && [ "$P_HEAD" = "${MC[$i]}" ] && [ "$P_BASE" = main ] && [ "$try" != 5 ] || break
      sleep "$((POLL < 10 ? POLL : 10))"
    done
    if [ "$P_STATE" = MERGED ]; then
      echo "rollup: #${MN[$i]} merged"
    elif [ "$P_STATE" = OPEN ] && [ "$P_HEAD" = "${MC[$i]}" ]; then
      gh pr close "${MN[$i]}" --comment "On main as ${MC[$i]}, carried by #$BATCH." >/dev/null || { left=1; continue; }
      echo "rollup: #${MN[$i]} is on main and GitHub had left it open: closed"
    elif [ "$P_STATE" = CLOSED ] && [ "$P_HEAD" = "${MC[$i]}" ]; then
      echo "rollup: #${MN[$i]} is on main, and closed already"
    else
      echo "rollup: #${MN[$i]} is $P_STATE with the head ${P_HEAD:0:8}; ${MC[$i]:0:8} of it is on main: look at what is left" >&2
      left=1
    fi
  done
  return "$left"
}

land() { # N@COMMIT...
  validate "$@"
  merge_all
  ci_together
  [ "$mode" != build ] || [ -n "$compete" ] || one_batch "$@"
  [ "$bad" = 0 ] || exit 1
  whole_batch
  none_of_dropped "${gone[@]}"
  open_batch
  cancel_gates
}
follow() {
  if ! bash "$QUEUE_SH" --wait $with_ci "$BATCH"; then
    blame "$BATCH"
    echo "  should it merge after all: scripts/rollup.sh --settle $BATCH"
    exit 1
  fi
  fetch
  git merge-base --is-ancestor "$TIP" "$MAIN" || die "#$BATCH left the queue, but main does not hold it"
  settle
}

# For a batch that merged with nobody watching: its members are read from the
# commit its branch is named for, and only what main holds is settled.
settle_batch() { # BATCH
  local merge n c list
  BATCH="$1"
  pr "$BATCH"
  as_built "$BATCH"
  TIP="$P_HEAD"
  fetch "refs/pull/$BATCH/head"
  git merge-base --is-ancestor "$TIP" "$MAIN" || die "main does not hold #$BATCH, which is $P_STATE: nothing to settle"
  # The merge that brought it, whose first parent is main as it was before.
  merge="$(git rev-list --first-parent --ancestry-path "$TIP..$MAIN" | tail -1)"
  [ -n "$merge" ] || die "the merge of #$BATCH on main was not found"
  list="$(members "$TIP" "$merge^1")" || die "#$BATCH's members could not be read"
  while read -r n c; do MN+=("$n") MC+=("$c"); done <<<"$list"
  settle
}

# A batch built again without some of its members, with more, or with one at a
# newer commit, which keeps its place: another may stand on it.
rebuild() { # BATCH
  local old="$1" head branch list rest=() a d n c new what=""
  pr "$old"
  [ "$P_STATE" = OPEN ] || die "#$old is $P_STATE"
  as_built "$old"
  head="$P_HEAD" branch="$P_BRANCH"
  fetch "refs/pull/$old/head"
  list="$(members "$head")" || die "#$old's members could not be read"
  for d in "${drop[@]}"; do
    grep -q "^$d " <<<"$list" || die "#$d is not in #$old"
    [[ " ${add[*]-}" != *" $d@"* ]] || die "#$d is both dropped and added: --add alone puts it in at its new commit"
    what+=" without #$d"
  done
  for a in "${add[@]}"; do
    ! grep -qxF "${a/@/ }" <<<"$list" || die "#${a%%@*} is in #$old at that commit already"
    what+=" with #${a%%@*}"
  done
  while read -r n c; do
    new=""
    for a in "${add[@]}"; do [ "${a%%@*}" != "$n" ] || new="$a"; done
    if [[ " ${drop[*]-} " == *" $n "* ]]; then gone+=("$n@$c")
    elif [ -n "$new" ]; then gone+=("$n@$c") rest+=("$new")
    else rest+=("$n@$c")
    fi
  done <<<"$list"
  for a in "${add[@]}"; do grep -q "^${a%%@*} " <<<"$list" || rest+=("$a"); done
  [ "${#rest[@]}" -gt 0 ] || die "nothing is left of #$old"
  land "${rest[@]}"
  if gh pr close "$old" --comment "Built again as #$BATCH$what." >/dev/null; then
    cancel_runs "#$old" ", which #$BATCH replaces" pull_request ".headSha == \"$head\" and .headBranch == \"$branch\"" --commit "$head"
    cancel_runs "#$old" " in the queue, which #$BATCH replaces" merge_group ".headBranch | startswith(\"gh-readonly-queue/main/pr-$old-\")"
  else
    echo "rollup: close #$old by hand, and cancel its runs" >&2
  fi
  follow
}

# What git can say of every open pull request that is no batch. Whether it was
# reviewed it cannot.
ready() {
  local n head base branch draft i j on files note refs=()
  local -a N=() C=() B=() H=() D=() ON_MAIN=() WITH_MAIN=() WITH=()
  gh pr list --state open --limit 1000 --json number,headRefOid,baseRefName,headRefName,isDraft,isCrossRepository \
    -q '.[] | select(.isCrossRepository or (.headRefName | startswith("land/rollup-") | not)) | [.number, .headRefOid, .baseRefName, .headRefName, .isDraft] | @tsv' >"$SCRATCH/open" ||
    die "the open pull requests could not be read"
  while IFS=$'\t' read -r n head base branch draft; do
    N+=("$n") C+=("$head") B+=("$base") H+=("$branch") D+=("$draft") refs+=("refs/pull/$n/head")
  done <"$SCRATCH/open"
  [ "${#N[@]}" -gt 0 ] || { echo "rollup: no pull request is open"; return; }
  fetch "${refs[@]}"
  for i in "${!N[@]}"; do
    git cat-file -e "${C[$i]}^{commit}" 2>/dev/null || die "#${N[$i]} was pushed to just now: run it again"
    WITH_MAIN[i]="$(clash "$MAIN" "${C[$i]}")" WITH[i]=""
    [ -n "${WITH_MAIN[$i]}" ] || ON_MAIN[i]="$(git commit-tree "$(head -1 "$SCRATCH/tree")" -p "$MAIN" -p "${C[$i]}" -m merged)"
  done
  # As a batch would merge them. One that conflicts with main goes in none, and
  # would be shown to conflict with every other for what main changed.
  for i in "${!ON_MAIN[@]}"; do
    for j in "${!ON_MAIN[@]}"; do
      [ "$j" -lt "$i" ] || break
      files="$(clash "${ON_MAIN[$j]}" "${C[$i]}")"
      [ -n "$files" ] || continue
      WITH[i]+="  conflicts with #${N[$j]} in: $files"$'\n'
      WITH[j]+="  conflicts with #${N[$i]} in: $files"$'\n'
    done
  done
  for i in "${!N[@]}"; do
    echo "${N[$i]}@${C[$i]} ${H[$i]}$([ "${D[$i]}" = false ] || echo " (draft)")"
    if [ "${B[$i]}" != main ]; then
      on=""
      for j in "${!N[@]}"; do [ "${H[$j]}" != "${B[$i]}" ] || on="$j"; done
      if [ -z "$on" ]; then echo "  stands on ${B[$i]}, which no open pull request brings"
      elif git merge-base --is-ancestor "${C[$on]}" "${C[$i]}"; then echo "  stands on #${N[$on]}"
      else echo "  stands on #${N[$on]}, and does not hold its ${C[$on]:0:8}"
      fi
    fi
    if [ -n "${WITH_MAIN[$i]}" ]; then
      echo "  conflicts with main in: ${WITH_MAIN[$i]}"
    else
      echo "  merges with main"
      printf %s "${WITH[$i]:-"  merges with each other one that merges with main"$'\n'}"
    fi
    if changes_ci "${C[$i]}"; then echo "  changes CI"; else echo "  does not change CI"; fi
    note="$(bases_of "${C[$i]}")"
    [ -z "$note" ] || echo "  $note"
  done
}

case "$mode" in
  settle) settle_batch "${args[0]}" ;;
  check) check_batch "${args[@]}" ;;
  blame) blame "${args[0]}" ;;
  ready) ready ;;
  build) land "${args[@]}"; follow ;;
  rebuild) rebuild "${args[0]}" ;;
esac
