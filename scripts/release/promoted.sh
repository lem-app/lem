#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A stable release is promoted from its candidate: the same files, byte for
# byte, under the stable version's names, with a manifest that differs from
# the candidate's in its version alone.
#
#   scripts/release/promoted.sh vX.Y.Z SHA MANIFEST    # release-verify.yml; GH_TOKEN for gh
#   . scripts/release/promoted.sh                      # release-promote.sh, release-publish.sh
#
# release_promoted_check TAG SHA MANIFEST PUB finds TAG's candidate as
# release_candidate_check does (the latest published vX.Y.Z-rc.N, on SHA),
# downloads the lem-release.txt it published, checks its signature with the
# public key file PUB and its trusted comment, and refuses unless MANIFEST,
# the stable release's, is that manifest with the version changed and nothing
# else (release_manifests_promoted). A candidate's own tag passes as it is; so
# does a stable tag released without a candidate ("No-candidate:"), which is
# built, not promoted. It sets RELEASE_CANDIDATE and, for a promotion,
# RELEASE_CANDIDATE_SUM, the SHA-256 of the candidate's manifest.

_promoted_dir="$(dirname "${BASH_SOURCE[0]}")"
# shellcheck source=candidate.sh
. "$_promoted_dir/candidate.sh"
# shellcheck source=compare.sh
. "$_promoted_dir/compare.sh"

# release_candidate_fetch RC SHA PUB DIR: RC's published lem-release.txt and
# its signature into DIR, checked by release_candidate_verify.
release_candidate_fetch() {
  gh release download "$1" --pattern lem-release.txt --pattern lem-release.txt.minisig --dir "$4" ||
    { echo "promoted: cannot download $1's lem-release.txt and its signature" >&2; return 1; }
  release_candidate_verify "$@"
}

# release_candidate_verify RC SHA PUB DIR: DIR's lem-release.txt is signed
# with PUB under the trusted comment "<its header> <RC's version>", and names
# RC's version and the commit SHA.
release_candidate_verify() {
  local rc="$1" sha="$2" pub="$3" dir="$4" tc header
  tc="$(minisign -VQm "$dir/lem-release.txt" -p "$pub")" ||
    { echo "promoted: $rc's published lem-release.txt does not verify with $pub" >&2; return 1; }
  header="$(head -n 1 "$dir/lem-release.txt")"
  [[ "$header" =~ ^lem-release\ v[0-9]+$ ]] && [ "$tc" = "$header ${rc#v}" ] ||
    { echo "promoted: $rc's published lem-release.txt is signed with the trusted comment \"$tc\", not \"$header ${rc#v}\"" >&2; return 1; }
  [ "$(sed -n 2p "$dir/lem-release.txt")" = "version ${rc#v}" ] && [ "$(sed -n 3p "$dir/lem-release.txt")" = "commit $sha" ] ||
    { echo "promoted: $rc's published lem-release.txt is not of version ${rc#v} at $sha" >&2; return 1; }
}

release_promoted_check() {
  local tag="$1" sha="$2" manifest="$3" pub="$4" work rc=0
  RELEASE_CANDIDATE_SUM=""
  release_candidate_check "$tag" "$sha" || return 1
  if [ -z "$RELEASE_CANDIDATE" ]; then
    return 0 # a candidate's own tag, or a stable release built without one
  fi
  [ -s "$manifest" ] || { echo "promoted: no manifest $manifest" >&2; return 1; }
  work="$(mktemp -d)" || return 1
  if ! release_candidate_fetch "$RELEASE_CANDIDATE" "$sha" "$pub" "$work"; then
    rc=1
  elif ! release_manifests_promoted "$work/lem-release.txt" "$manifest" "${RELEASE_CANDIDATE#v}" "${tag#v}"; then
    echo "promoted: $manifest is not $RELEASE_CANDIDATE's signed manifest with the version ${tag#v} in place of ${RELEASE_CANDIDATE#v}:" >&2
    diff <(release_manifest_as "$work/lem-release.txt" "${RELEASE_CANDIDATE#v}" "${tag#v}") "$manifest" | sed 's/^/  | /' >&2
    echo "promoted: (< what promoting $RELEASE_CANDIDATE gives, > $manifest): a stable release ships its candidate's files, byte for byte" >&2
    rc=1
  else
    RELEASE_CANDIDATE_SUM="$(sha256sum <"$work/lem-release.txt" | cut -c1-64)"
    echo "promoted: $tag is $RELEASE_CANDIDATE's files, byte for byte (its manifest sha256 $RELEASE_CANDIDATE_SUM)"
  fi
  rm -rf "$work"
  return "$rc"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  [ $# = 3 ] || { echo "usage: $0 vX.Y.Z SHA MANIFEST" >&2; exit 2; }
  root="$(git rev-parse --show-toplevel)" || exit 1
  [ -f "$root/lem-release.pub" ] || { echo "promoted: no lem-release.pub in this checkout" >&2; exit 1; }
  release_promoted_check "$1" "$2" "$3" "$root/lem-release.pub"
fi
