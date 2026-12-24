#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A stable release waits for its quarantined tests: a test that fails now and
# then may be telling of the product, until somebody has shown that the test
# itself is at fault.
#
#   scripts/release/quarantine.sh vX.Y.Z SHA    # before tagging, and release-check.yml
#   . scripts/release/quarantine.sh             # release-promote.sh, release-build.sh, release-publish.sh
#
# release_quarantine_check TAG SHA passes a candidate's tag as it is. A stable
# tag it refuses while main's quarantine.json has an entry whose cause is not
# test, or one past its date, and where an entry on SHA's list, or put on main's
# after SHA, has left it with any other cause: SHA still has what was mended.
# Each time a test was on the list counts by itself. A tag refused for a test
# still on it passes once main says that the cause is the test; for one that has
# left, only a newer commit does. It fetches origin's main first and reads git alone; any
# failure to read refuses.

RELEASE_MAIN=refs/remotes/origin/main

# release_quarantine_list REF: quarantine.json there, or nothing where REF has none.
release_quarantine_list() {
  local entry list
  entry="$(git ls-tree --full-tree "$1" -- quarantine.json)" || return 1
  [ -n "$entry" ] || return 0
  list="$(git cat-file blob "$1:quarantine.json")" &&
    jq -ce 'if type == "array" and all(.[]; (.id | type) == "string") then . else error("not a list of entries") end' <<<"$list"
}

release_quarantine_check() {
  local tag="$1" sha="$2" today here main chain since c list left bad=""
  if [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-rc\.[1-9][0-9]*$ ]]; then
    echo "quarantine: $tag is a release candidate: quarantined tests hold back the stable release alone"
    return 0
  fi
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "quarantine: not a release tag: $tag" >&2; return 1; }
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "quarantine: SHA must be the full 40-hex commit, not $sha" >&2; return 1; }
  if [ "$(git rev-parse --is-shallow-repository)" != false ]; then
    echo "quarantine: this clone lacks main's history, where the last word on a mended test is: run git fetch --unshallow origin, then this again" >&2
    return 1
  fi
  git fetch -q origin "+refs/heads/main:$RELEASE_MAIN" || { echo "quarantine: cannot fetch main from origin: refusing" >&2; return 1; }
  today="$(date -u +%F)" || return 1
  here="$(release_quarantine_list "$sha")" || { echo "quarantine: cannot read $sha's quarantine.json: refusing" >&2; return 1; }
  main="$(release_quarantine_list "$RELEASE_MAIN")" && [ -n "$main" ] || { echo "quarantine: cannot read main's quarantine.json: refusing" >&2; return 1; }

  bad="$(jq -r --arg today "$today" '.[]
    | (if .cause != "test" then "its cause is \(.cause // "unknown"). Find it: once it is shown to be the test, main says so (\"cause\": \"test\" and \"fix\"), and this check passes when run again; if it is the product, it is mended on main and goes out in a new candidate" else empty end,
       if (.until // "") < $today then "it is past its date, \(.until). Fix it, or delete it in a reviewed change, on main" else empty end)
      as $why | "\(.id) (#\(.issue)): \($why)"' <<<"$main")" || { echo "quarantine: cannot read main's quarantine.json: refusing" >&2; return 1; }
  # By first parent, so that it is what main said and not what a branch did.
  chain="$(git rev-list --first-parent "$RELEASE_MAIN")" || { echo "quarantine: cannot read main's history: refusing" >&2; return 1; }
  if ! grep -xF "$sha" <<<"$chain" >/dev/null; then here="$(jq -c 'map(.cause = "unknown")' <<<"${here:-[]}")" || return 1; fi
  since="$(git log --first-parent --reverse --format=%H "$sha..$RELEASE_MAIN" -- :/quarantine.json)" || { echo "quarantine: cannot read main's history: refusing" >&2; return 1; }
  for c in $since; do
    list="$(release_quarantine_list "$c")" || { echo "quarantine: cannot read main's quarantine.json at $c: refusing. It stays in main's history: a candidate cut from a later commit of main clears this" >&2; return 1; }
    here+=$'\n'"${list:-[]}"
  done
  left="$(jq -rs --arg sha "$sha" --arg tag "$tag" 'reduce .[] as $list ({on: {}, left: []};
      INDEX($list[]; .id) as $now | .left += [.on[] | select($now[.id] == null)] | .on = $now)
    | [.left[] | select(.cause != "test") | "\(.id) (#\(.issue)): it left main'"'"'s list with the cause \(.cause // "unknown"), and what was mended on main is not in \($sha): cut a new candidate from a later commit of main, and as \($tag) cannot move once it is pushed, a tag that is out already needs the next version"]
    | unique[]' <<<"$here"$'\n'"$main")" || { echo "quarantine: cannot read main's quarantine.json: refusing" >&2; return 1; }
  [ -z "$left" ] || bad+="${bad:+$'\n'}$left"

  if [ -n "$bad" ]; then
    echo "quarantine: $tag waits for its quarantined tests:" >&2
    sed 's/^/quarantine:   /' <<<"$bad" >&2
    if [ "${GITHUB_ACTIONS:-}" = true ]; then sed 's/^/::error title=Quarantined tests hold back a stable release::/' <<<"$bad"; fi
    return 1
  fi
  echo "quarantine: no quarantined test holds back $tag at $sha"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  [ $# = 2 ] || { echo "usage: $0 vX.Y.Z SHA" >&2; exit 2; }
  release_quarantine_check "$1" "$2"
fi
