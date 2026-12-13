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
# Step 4 of the release ceremony (docs/release/README.md):
# from the maintainer's own checkout, after signing, publish the release on
# GitHub. Run by the maintainer only; no CI job holds a write token.
#
#   scripts/release-publish.sh vX.Y.Z SHA [--dir DIR] [--notes FILE] [--not-latest]
#
# It refuses, before anything is uploaded, unless:
#   - the checkout is at SHA and the tag vX.Y.Z on origin still names SHA
#     (a tag moved between build and publish);
#   - the release directory verifies with the production key this commit
#     pins (docker/release-verify.Dockerfile, `lem-release verify -pinned`):
#     the manifest and install.sh signed by that key with the right
#     trusted comments, every listed file with its signed size and hash,
#     install.sh pinning that key. An unsigned or wrongly signed release,
#     or any release from a tree that pins no key, is refused.
#   - release-build.sh recorded the comparison with CI's build
#     (CI-COMPARED, matching SHA256SUMS), and every file to upload has the
#     hash SHA256SUMS lists;
#   - no release of the tag exists yet (a draft left by an earlier run is
#     named, with the command that removes it).
# The files are copied once into a private directory; the gate verifies that
# copy and only it is uploaded. Then: gh release create --draft, upload,
# check the remote tag once more, and publish (which makes the release
# immutable and attested). A failure after the draft exists removes the
# draft again (while it is still one). --not-latest is for a patch of an
# older line (make_latest=false). After it, release-verify.yml
# checks the release as shipped.
#
# LEM_RELEASE_VERIFY, if set, is a command run instead of the container
# verification, given the release directory, printing the file list. It is
# honoured only inside the release-test image (its marker
# /etc/lem-release-test and LEM_RELEASE_TEST_CONTAINER=1); anywhere else
# its presence refuses the publish.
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

# ---- the release key, for the default release notes: the commit's lem-release.pub
# minisign prints the key ID with %PRIX64, unpadded: one key in 16 has fewer
# than 16 digits (a throwaway test key did, and release-test failed on it);
# the notes show it zero-padded, as lem-release and the README do.
pubfile="$(git show "$SHA:lem-release.pub" 2>/dev/null)" ||
  die "$SHA has no lem-release.pub (docs/release/README.md): refusing to publish"
KEYID="$(sed -n '1s/^untrusted comment: minisign public key \([0-9A-F]\{1,16\}\)$/\1/p' <<<"$pubfile")"
KEYB64="$(sed -n 2p <<<"$pubfile")"
[ "$(wc -l <<<"$pubfile")" = 2 ] && [ -n "$KEYID" ] && [[ "$KEYB64" =~ ^RW[A-Za-z0-9+/]{54}$ ]] ||
  die "lem-release.pub at $SHA is not a minisign public key file (a comment line with the key ID, then the key)"
KEYID="$(printf '%16s' "$KEYID" | tr ' ' 0)" # as lem-release key-id prints it

# ---- the comparison was done (release-build.sh --ci-hashes recorded it) ----------------------
# shellcheck source=release/compare.sh
. "$REPO_ROOT/scripts/release/compare.sh"
release_recorded "$DIR" ||
  die "$DIR has no CI-COMPARED record matching its SHA256SUMS: build it with scripts/release-build.sh $TAG $SHA --ci-hashes DIR (the comparison with CI's build is required)"

# ---- no release of this tag yet (a failed run leaves none) -----------------------
command -v gh >/dev/null 2>&1 || die "gh (the GitHub CLI) is required"
if gh release view "$TAG" >/dev/null 2>&1; then
  if [ "$(gh release view "$TAG" --json isDraft --jq .isDraft 2>/dev/null)" = true ]; then
    die "a draft release $TAG exists (an earlier run?). Nothing is published; remove it with: gh release delete $TAG --yes   then run this again"
  fi
  die "release $TAG is already published (and immutable): nothing to do"
fi

# ---- the verified copy: the gate checks it, and only it is uploaded ----------------
WORK="$(mktemp -d)"
created=0
published=0
on_exit() {
  # A draft this run created and did not publish is removed again, so a
  # re-run starts clean (only while it is still a draft).
  if [ "$created" = 1 ] && [ "$published" = 0 ] &&
    [ "$(gh release view "$TAG" --json isDraft --jq .isDraft 2>/dev/null)" = true ]; then
    echo "release-publish: removing the draft $TAG this run created" >&2
    gh release delete "$TAG" --yes >&2 || echo "release-publish: could not remove it: gh release delete $TAG --yes" >&2
  fi
  rm -rf "$WORK"
}
trap on_exit EXIT
trap 'exit 143' INT TERM HUP
V="$WORK/release"
mkdir -p "$V" "$WORK/src" "$WORK/out"
cp -- "$DIR"/lem-release.txt "$DIR"/lem-release.txt.minisig "$DIR"/install.sh.minisig "$V/"
# The names as listed (the verification then checks the manifest), each
# with the hash the comparison with CI's build saw.
while read -r name; do
  [[ "$name" =~ ^[a-z0-9][a-z0-9._-]{0,127}$ ]] || die "the manifest lists a bad file name"
  cp -- "$DIR/$name" "$V/"
  want="$(awk -v n="$name" '$2 == n {print $1}' "$DIR/SHA256SUMS")"
  [ -n "$want" ] && [ "$(sha256sum <"$V/$name" | cut -c1-64)" = "$want" ] ||
    die "$name is not the file the comparison with CI's build saw"
done < <(awk '$1 == "file" {print $4}' "$DIR/lem-release.txt")

# ---- the gate: verify with the pinned production key ----------------------------
if [ -n "${LEM_RELEASE_VERIFY:-}" ]; then
  # Tests only: the same tool, built in the release-test image.
  if [ "${LEM_RELEASE_TEST_CONTAINER:-}" != 1 ] || [ ! -f /etc/lem-release-test ]; then
    die "LEM_RELEASE_VERIFY is honoured only inside the release-test image (docker/release-test.Dockerfile): unset it"
  fi
  list="$($LEM_RELEASE_VERIFY "$V")" || die "the release does not verify: nothing was published"
else
  # Lem's own builder on CI too (lib/build.sh): the same BuildKit as a local build.
  LEM_BUILDER_OWN=1
  # shellcheck source=lib/build.sh
  . "$REPO_ROOT/scripts/lib/build.sh"
  git archive --format=tar "$SHA" | tar -x -C "$WORK/src"
  lem_builder
  # The build's log is kept: on a refusal, lem-release's own reason (which
  # key signed it, which comment or hash is wrong) is in it.
  if ! docker buildx build --builder "$LEM_BUILDER" --progress plain \
    --output "type=local,dest=$WORK/out" --file "$REPO_ROOT/docker/release-verify.Dockerfile" "$WORK" >"$WORK/gate.log" 2>&1; then
    echo "release-publish: the gate's output (its last 25 lines):" >&2
    tail -n 25 "$WORK/gate.log" | sed 's/^/  | /' >&2
    die "the release does not verify with the production key this commit pins: nothing was published"
  fi
  list="$(cat "$WORK/out/publish.list")"
fi
files=()
while read -r n; do
  [ -n "$n" ] || continue
  [ -f "$V/$n" ] || die "$n is listed but missing from the verified copy"
  files+=("$V/$n")
done <<<"$list"
[ "${#files[@]}" -ge 6 ] || die "the verified list is too short (${#files[@]} files)"

# ---- publish ---------------------------------------------------------------------
notes=(--notes "Lem $VERSION. Signed with the release key $KEYID: $KEYB64 (lem-release.pub in this tag; the same key is in the README and at https://lem.gg/lem-release.pub). Verify: minisign -Vm lem-release.txt -P $KEYB64")
[ -z "$NOTES" ] || notes=(--notes-file "$NOTES")
echo "==> gh release create $TAG --draft (${#files[@]} files)"
gh release create "$TAG" --draft --verify-tag --title "Lem $VERSION" --latest="$LATEST" "${notes[@]}"
created=1
gh release upload "$TAG" "${files[@]}" || die "the upload failed"
check_tag
echo "==> publishing $TAG (immutable from here on)"
gh release edit "$TAG" --draft=false --latest="$LATEST" || die "publishing the draft failed"
published=1
echo "==> published. release-verify.yml now checks it on a fresh runner."
