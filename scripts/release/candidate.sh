#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A stable release ships the commit its candidate shipped, so what was tested
# as vX.Y.Z-rc.N is what goes out as vX.Y.Z.
#
#   scripts/release/candidate.sh vX.Y.Z SHA    # release-check.yml; GH_TOKEN for gh, GH_REPO from origin
#   . scripts/release/candidate.sh             # release-build.sh, scripts/release/promoted.sh
#
# release_candidate_check TAG SHA passes a candidate's tag as it is. For a
# stable tag it finds the latest published (not draft) vX.Y.Z-rc.N, by N,
# and refuses unless that tag names SHA; it sets RELEASE_CANDIDATE to it.
# With no published candidate at all it refuses, unless the annotated tag's
# message has a line "No-candidate: <why>"; it then logs that reason and sets
# RELEASE_NO_CANDIDATE to it. The override never applies while a candidate
# exists. Everything comes from GitHub's API through gh, so the check reads
# the same answers on CI and on the maintainer's machine; any failure to read
# them refuses. gh is pointed at origin's repository (GH_REPO), so another
# remote, or a GH_REPO in the environment, cannot answer for it.

# release_gh_repo: exports GH_REPO as origin's GitHub owner/name, or fails.
release_gh_repo() {
  local url
  url="$(git config --get remote.origin.url)" || { echo "candidate: this checkout has no origin" >&2; return 1; }
  if [[ "$url" =~ ^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$ ]]; then
    GH_REPO="${BASH_REMATCH[2]%.git}"
    export GH_REPO
    return 0
  fi
  echo "candidate: origin ($url) is not a GitHub repository" >&2
  return 1
}

# release_tag_commit TAG: the commit the tag names on GitHub, an annotated tag peeled.
release_tag_commit() {
  local ref i
  ref="$(gh api "repos/{owner}/{repo}/git/ref/tags/$1" --jq '.object.type + " " + .object.sha')" || return 1
  for i in 1 2 3 4 5; do
    [ "${ref%% *}" = tag ] || break
    ref="$(gh api "repos/{owner}/{repo}/git/tags/${ref#* }" --jq '.object.type + " " + .object.sha')" || return 1
  done
  [ "${ref%% *}" = commit ] && [[ "${ref#* }" =~ ^[0-9a-f]{40}$ ]] || return 1
  echo "${ref#* }"
}

release_candidate_check() {
  local tag="$1" sha="$2" list t n best=0 commit ref msg reason
  RELEASE_CANDIDATE=""
  RELEASE_NO_CANDIDATE=""
  local num='(0|[1-9][0-9]{0,8})'
  if [[ "$tag" =~ ^v$num\.$num\.$num-rc\.[1-9][0-9]{0,8}$ ]]; then
    echo "candidate: $tag is a release candidate itself: nothing to check"
    return 0
  fi
  [[ "$tag" =~ ^v$num\.$num\.$num$ ]] || { echo "candidate: not a release tag: $tag" >&2; return 1; }
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "candidate: SHA must be the full 40-hex commit, not $sha" >&2; return 1; }
  release_gh_repo || return 1

  list="$(gh api --paginate 'repos/{owner}/{repo}/releases?per_page=100' --jq '.[] | select(.draft == false) | .tag_name')" ||
    { echo "candidate: cannot list the published releases (gh api): refusing" >&2; return 1; }
  while read -r t; do
    [ "${t%-rc.*}" = "$tag" ] && [[ "$t" =~ -rc\.([1-9][0-9]{0,8})$ ]] || continue
    n="${BASH_REMATCH[1]}"
    [ "$n" -gt "$best" ] && best="$n"
  done <<<"$list"

  if [ "$best" -gt 0 ]; then
    RELEASE_CANDIDATE="$tag-rc.$best"
    commit="$(release_tag_commit "$RELEASE_CANDIDATE")" ||
      { echo "candidate: cannot read the commit of $RELEASE_CANDIDATE (gh api): refusing" >&2; return 1; }
    if [ "$commit" != "$sha" ]; then
      echo "candidate: $tag is on $sha, but its latest published candidate $RELEASE_CANDIDATE is on $commit." >&2
      echo "candidate: a stable release ships the commit its candidate shipped: tag $tag on $commit, or publish and test a candidate of $sha first. A v* tag cannot be moved: if this one is pushed, release the next version." >&2
      return 1
    fi
    echo "candidate: $tag is on $sha, the commit of its latest published candidate $RELEASE_CANDIDATE"
    return 0
  fi

  # No candidate: only the annotated tag's own message can say why.
  ref="$(gh api "repos/{owner}/{repo}/git/ref/tags/$tag" --jq '.object.type + " " + .object.sha')" ||
    { echo "candidate: cannot read the tag $tag (gh api): refusing" >&2; return 1; }
  msg=""
  if [ "${ref%% *}" = tag ]; then
    msg="$(gh api "repos/{owner}/{repo}/git/tags/${ref#* }" --jq .message)" ||
      { echo "candidate: cannot read the message of the tag $tag (gh api): refusing" >&2; return 1; }
  fi
  reason="$(sed -n 's/^No-candidate:[[:space:]]*\([^[:space:]].*\)$/\1/p' <<<"$msg" | head -n 1)"
  if [ -z "$reason" ]; then
    echo "candidate: $tag has no published candidate ($tag-rc.N): publish one and test it first." >&2
    echo "candidate: to release without one, say why in the annotated tag's message, on a line \"No-candidate: <why>\"." >&2
    return 1
  fi
  RELEASE_NO_CANDIDATE="$reason"
  echo "candidate: OVERRIDE: $tag at $sha is released without a candidate. The tag's reason: $reason"
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    echo "::warning title=Released without a candidate::$tag at $sha has no published candidate. The tag's reason: $reason"
  fi
  return 0
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  [ $# = 2 ] || { echo "usage: $0 vX.Y.Z SHA" >&2; exit 2; }
  release_candidate_check "$1" "$2" || exit 1
  # release-check.yml: a stable tag with a candidate is promoted, not rebuilt.
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "candidate=$RELEASE_CANDIDATE" >>"$GITHUB_OUTPUT"
  fi
fi
