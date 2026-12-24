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
# test, or one past its date, and while SHA's has an entry that has left main's
# since with any other cause: SHA still has what was mended. Main's word
# on a test is the newer, so a tag refused here passes once main says that the
# cause is the test. It fetches origin's main first and reads git alone; any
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

# release_quarantine_last ID: the cause main last gave a test that has left the
# list. By first parent, so that it is what main said and not what a branch did.
release_quarantine_last() {
  local commits c list cause
  commits="$(git log --first-parent --format=%H "$RELEASE_MAIN" -- :/quarantine.json)" || return 1
  for c in $commits; do
    list="$(release_quarantine_list "$c")" || return 1
    cause="$(jq -r --arg id "$1" '.[] | select(.id == $id) | .cause // "unknown"' <<<"${list:-[]}")" || return 1
    [ -z "$cause" ] || { echo "$cause"; return 0; }
  done
  echo unknown
}

release_quarantine_check() {
  local tag="$1" sha="$2" today here main left id cause bad=""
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
  left="$(jq -r --argjson main "$main" '.[].id | select(. as $id | $main | any(.id == $id) | not)' <<<"${here:-[]}")" || return 1
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    cause="$(release_quarantine_last "$id")" || { echo "quarantine: cannot read what main last said of $id: refusing" >&2; return 1; }
    [ "$cause" = test ] ||
      bad+="${bad:+$'\n'}$id: quarantined at $sha, and off main's list since with the cause $cause. What was mended is not in $sha: publish and test a candidate of a later commit of main"
  done <<<"$left"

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
