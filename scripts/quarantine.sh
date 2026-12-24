#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Takes a flaky test out of the set that blocks: an entry in quarantine.json,
# an open issue that owns it, and the pull request that adds it, which waits for
# no suite. scripts/check-quarantine.sh says what may go in and why not.
#
#   scripts/quarantine.sh add --run <run>/<attempt> [--run <run>/<attempt>] [--issue <n>]
#                             [--cause product|unknown | --cause test --fix <n>] '<id>'
#
# The id is `runtime › <chromium|firefox|webkit> › <file> › <title>`, as the
# run's log has it behind PASSED ONLY ON RETRY. --run is one where it failed and
# passed on a commit main has: a queue run that merged, a run of runtime-e2e.yml
# on main (gh workflow run runtime-e2e.yml --ref main starts one) or the flake
# watch. It is at most 14 days old, and from after the test last left the list. A
# pull request's own run shows nothing. The cause is unknown
# unless given, and unknown or product holds back a stable release. --fix is the
# pull request that mends the test. Without --issue one is opened, once the
# proof holds. Prints the pull request's number; scripts/queue.sh lands it.

set -euo pipefail
shopt -s inherit_errexit

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"

REPO="${GITHUB_REPOSITORY:-lem-app/lem}"

die() { echo "quarantine: $*" >&2; exit 1; }
usage() { echo "quarantine: $*" >&2; lem_usage >&2; exit 2; }

[ "${1:-}" = add ] || usage "the one command is add"
shift
runs=() issue="" cause=unknown fix="" id=""
while [ $# -gt 0 ]; do
  case "$1" in
    --run | --issue | --cause | --fix) [ $# -ge 2 ] || usage "$1 takes a value" ;;&
    --run) [[ "$2" =~ ^[0-9]+/[0-9]+$ ]] || usage "--run is <run>/<attempt>, not $2"; runs+=("$2"); shift 2 ;;
    --issue) [[ "$2" =~ ^[1-9][0-9]*$ ]] || usage "--issue is a number, not $2"; issue="$2"; shift 2 ;;
    --cause) [[ "$2" =~ ^(test|product|unknown)$ ]] || usage "--cause is test, product or unknown, not $2"; cause="$2"; shift 2 ;;
    --fix) [[ "$2" =~ ^[1-9][0-9]*$ ]] || usage "--fix is a pull request's number, not $2"; fix="$2"; shift 2 ;;
    -*) usage "does not take $1" ;;
    *) [ -z "$id" ] || usage "one id at a time"; id="$1"; shift ;;
  esac
done
[ -n "$id" ] || usage "which test?"
[ "${#runs[@]}" -gt 0 ] || usage "--run: a run where it failed. Without one nothing shows that it is flaky"
[ "$cause" != test ] || [ -n "$fix" ] || usage "--cause test needs --fix, the pull request that mends the test. Until there is one the cause is unknown"

TREE="$(mktemp -d)"
leave() { git worktree remove --force "$TREE" >/dev/null 2>&1 || rm -rf -- "$TREE"; }
trap leave EXIT
git fetch --quiet origin main || die "origin/main could not be fetched"
git worktree add --quiet --detach "$TREE" origin/main

holds() { (cd "$TREE" && scripts/check-quarantine.sh "$@"); }
until="$(holds --until "$id")"
put() { # ISSUE
  local evidence
  evidence="$(printf "https://github.com/$REPO/actions/runs/%s\n" "${runs[@]/\//\/attempts\/}")"
  git -C "$TREE" show HEAD:quarantine.json |
    jq -c --arg id "$id" --arg since "$(date -u +%F)" --arg until "$until" --argjson issue "$1" --arg cause "$cause" \
      --arg fix "${fix:+https://github.com/$REPO/pull/$fix}" --arg evidence "$evidence" \
      '. + [{$id, $since, $until, $issue, $cause} + (if $fix == "" then {} else {$fix} end) + {evidence: ($evidence | split("\n"))}] | .[]' |
    awk 'BEGIN {printf "["} {printf "%s\n%s", (NR > 1 ? "," : ""), $0} END {print "\n]"}' >"$TREE/quarantine.json"
}

put "${issue:-1}"
holds --no-issue >&2 || exit 1
if [ -z "$issue" ]; then
  url="$(gh issue create --repo "$REPO" --label testing --title "Flaky: ${id#* › }" --body "$(
    printf '`%s` failed and passed on the same code, and is quarantined: it runs everywhere it ran and stops nobody.\n\n' "$id"
    printf 'Where: %s\n' "$(jq -r --arg id "$id" '.[] | select(.id == $id) | .evidence | join(", ")' "$TREE/quarantine.json")"
    printf 'Cause: %s. While it is product or unknown, no stable release goes out.\nOut by: %s. There is no extension: fix it, or delete the test in a reviewed change.\n' "$cause" "$until"
  )")" || die "the issue could not be opened"
  issue="${url##*/}"
  [[ "$issue" =~ ^[1-9][0-9]*$ ]] || die "the issue has no number: $url"
  put "$issue"
fi
holds >&2 || die "nothing was pushed. Issue #$issue is open"

branch="quarantine/$issue-$(sha256sum <<<"$id" | cut -c1-8)"
git -C "$TREE" switch --quiet --create "$branch"
git -C "$TREE" commit --quiet --message "Quarantine: ${id#* › }" --message "It failed and passed on the same code. #$issue owns it." -- quarantine.json
git -C "$TREE" push --quiet origin "$branch" || die "$branch could not be pushed. Issue #$issue is open"
url="$(gh pr create --repo "$REPO" --base main --head "$branch" --title "Quarantine: ${id#* › }" --body "It failed and passed on the same code, so it no longer blocks. It still runs, and #$issue owns it until it is out.")" ||
  die "$branch is pushed, and its pull request could not be opened"
echo "${url##*/}"
