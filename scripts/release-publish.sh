#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# Step 4 of the release ceremony (ADR-0005 §5.4, docs/release/README.md):
# from the maintainer's own checkout, after signing, publish the release on
# GitHub. Run by the maintainer only; no CI job holds a write token.
#
#   scripts/release-publish.sh vX.Y.Z SHA [--dir DIR] [--notes FILE] [--not-latest]
#
# It refuses, before anything is uploaded, unless:
#   - the checkout is at SHA and the tag vX.Y.Z on origin still names SHA
#     (R-09: a tag moved between build and publish);
#   - the release directory verifies with the production key this commit
#     pins (docker/release-verify.Dockerfile, `lem-release verify -pinned`):
#     the manifest and install.sh signed by that key with the right
#     trusted comments, every listed file with its signed size and hash,
#     install.sh pinning that key. An unsigned or wrongly signed release,
#     or any release before the key ceremony, is refused.
# Then: gh release create --draft, upload exactly the verified files, check
# the remote tag once more, and publish (which makes the release immutable
# and attested). --not-latest is for a patch of an older line
# (make_latest=false, ADR-0005 §4.2). After it, release-verify.yml (R-10)
# checks the release as shipped, and the lem.gg site deploy picks up
# install.sh and the key (docs/release/README.md, "lem.gg").
#
# LEM_RELEASE_VERIFY, if set, is a command run instead of the container
# verification, given the release directory, printing the file list: only
# the harness's tests (scripts/test/release-test.sh) set it.
# ---------------------------------------------------------------------------

set -euo pipefail

usage() {
  echo "usage: $0 vX.Y.Z SHA [--dir DIR] [--notes FILE] [--not-latest]" >&2
  exit 2
}
[ $# -ge 2 ] || usage
TAG="$1"
SHA="$2"
shift 2
DIR=""
NOTES=""
LATEST=true
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || usage; DIR="$2"; shift 2 ;;
    --notes) [ $# -ge 2 ] || usage; NOTES="$2"; shift 2 ;;
    --not-latest) LATEST=false; shift ;;
    *) usage ;;
  esac
done
die() { echo "release-publish: $*" >&2; exit 1; }
[[ "$TAG" =~ ^v((0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(-rc\.[1-9][0-9]{0,8})?)$ ]] ||
  die "not a release tag: $TAG"
VERSION="${BASH_REMATCH[1]}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "SHA must be the full 40-hex commit"

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
DIR="${DIR:-$REPO_ROOT/dist/$TAG}"
[ -d "$DIR" ] || die "no release directory $DIR (scripts/release-build.sh writes it)"
[ -f "$DIR/lem-release.txt.minisig" ] || die "$DIR/lem-release.txt.minisig is missing: sign the manifest first (step 3)"
[ -f "$DIR/install.sh.minisig" ] || die "$DIR/install.sh.minisig is missing: sign install.sh first (step 3)"

head="$(git rev-parse HEAD)" || die "git rev-parse HEAD failed"
[ "$head" = "$SHA" ] || die "HEAD is $head, not $SHA"
remote_tag() {
  local refs
  refs="$(git ls-remote origin "refs/tags/$TAG" "refs/tags/$TAG^{}")" || return 1
  awk -v t="refs/tags/$TAG" '$2 == t "^{}" {p = $1} $2 == t {l = $1} END {print (p != "" ? p : l)}' <<<"$refs"
}
check_tag() {
  local r
  r="$(remote_tag)" || die "git ls-remote origin failed: cannot check the tag"
  [ "$r" = "$SHA" ] || die "the tag $TAG on origin names ${r:-nothing}, not $SHA: refusing to publish (it moved since the build)"
}
check_tag

# ---- the gate: verify with the pinned production key ----------------------------
if [ -n "${LEM_RELEASE_VERIFY:-}" ]; then
  list="$($LEM_RELEASE_VERIFY "$DIR")" || die "the release does not verify: nothing was published"
else
  # shellcheck source=lib/build.sh
  . "$REPO_ROOT/scripts/lib/build.sh"
  CTX="$(mktemp -d)"
  trap 'rm -rf "$CTX"' EXIT
  mkdir "$CTX/src" "$CTX/release" "$CTX/out"
  git archive --format=tar "$SHA" | tar -x -C "$CTX/src"
  cp -- "$DIR"/lem-release.txt "$DIR"/lem-release.txt.minisig "$DIR"/install.sh.minisig "$CTX/release/"
  # The names as listed (the verification then checks the manifest).
  while read -r name; do
    [[ "$name" =~ ^[a-z0-9][a-z0-9._-]{0,127}$ ]] || die "the manifest lists a bad file name"
    cp -- "$DIR/$name" "$CTX/release/"
  done < <(awk '$1 == "file" {print $4}' "$DIR/lem-release.txt")
  lem_builder
  docker buildx build --builder "$LEM_BUILDER" --progress quiet \
    --output "type=local,dest=$CTX/out" --file "$REPO_ROOT/docker/release-verify.Dockerfile" "$CTX" >/dev/null ||
    die "the release does not verify with the production key this commit pins: nothing was published"
  list="$(cat "$CTX/out/publish.list")"
fi
files=()
while read -r n; do
  [ -n "$n" ] || continue
  [ -f "$DIR/$n" ] || die "$n is listed but missing from $DIR"
  files+=("$DIR/$n")
done <<<"$list"
[ "${#files[@]}" -ge 6 ] || die "the verified list is too short (${#files[@]} files)"

# ---- publish ---------------------------------------------------------------------
command -v gh >/dev/null 2>&1 || die "gh (the GitHub CLI) is required"
notes=(--notes "Lem $VERSION. Verify: minisign -Vm lem-release.txt -P <the key in the README and at https://lem.gg/lem-release.pub>")
[ -z "$NOTES" ] || notes=(--notes-file "$NOTES")
echo "==> gh release create $TAG --draft (${#files[@]} files)"
gh release create "$TAG" --draft --verify-tag --title "Lem $VERSION" --latest="$LATEST" "${notes[@]}"
gh release upload "$TAG" "${files[@]}"
check_tag
echo "==> publishing $TAG (immutable from here on)"
gh release edit "$TAG" --draft=false --latest="$LATEST"
echo "==> published. release-verify.yml now checks it on a fresh runner (R-10)."
