#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Step 4 of the release ceremony: from the maintainer's own checkout, after
# signing, publish the release on GitHub. No CI job holds a write token.
#
#   scripts/release-publish.sh vX.Y.Z[-rc.N] SHA [--dir DIR] [--notes FILE] [--latest | --not-latest]
#
# A release candidate is always a GitHub pre-release and never the latest
# release: the installer and `lem update` take the latest one, and a candidate
# counts as newer than the stable version before it.
#
# Before anything is uploaded it refuses a tag that moved since the build, a
# release that does not verify with the production key this commit pins, a
# directory without release-build.sh's CI-COMPARED record or
# release-promote.sh's PROMOTED one, and an existing release of the tag. A
# promoted directory is checked against its candidate again, as GitHub serves
# it: the same files, byte for byte, the manifest differing in the version
# alone (scripts/release/promoted.sh). The files are copied once into a private directory; the
# gate verifies that copy and only it is uploaded. A failure after the draft
# exists removes the draft again.
#
# LEM_RELEASE_VERIFY replaces the container verification, honoured only inside
# the release-test image; anywhere else it refuses the publish.

set -euo pipefail

usage() {
  echo "usage: $0 vX.Y.Z[-rc.N] SHA [--dir DIR] [--notes FILE] [--latest | --not-latest]" >&2
  exit 2
}
[ $# -ge 2 ] || usage
TAG="$1"
SHA="$2"
shift 2
DIR=""
NOTES=""
LATEST=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || usage; DIR="$2"; shift 2 ;;
    --notes) [ $# -ge 2 ] || usage; NOTES="$2"; shift 2 ;;
    --latest) [ "$LATEST" != false ] || usage; LATEST=true; shift ;;
    --not-latest) [ "$LATEST" != true ] || usage; LATEST=false; shift ;;
    *) usage ;;
  esac
done
die() { echo "release-publish: $*" >&2; exit 1; }
[[ "$TAG" =~ ^v((0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(-rc\.[1-9][0-9]{0,8})?)$ ]] ||
  die "not a release tag: $TAG"
VERSION="${BASH_REMATCH[1]}"
# Decided by the tag alone, so that no flag, and no forgotten flag, makes a
# candidate the release every machine updates to.
kind=()
case "$VERSION" in
  *-*)
    [ "$LATEST" != true ] ||
      die "$TAG is a release candidate: it is published as a pre-release and cannot be the latest release (drop --latest)"
    LATEST=false
    kind=(--prerelease)
    ;;
esac
LATEST="${LATEST:-true}"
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

# minisign prints the key ID unpadded: one key in 16 has fewer than 16
# digits; the notes show it zero-padded, as lem-release does.
pubfile="$(git show "$SHA:lem-release.pub" 2>/dev/null)" ||
  die "$SHA has no lem-release.pub (docs/release/README.md): refusing to publish"
KEYID="$(sed -n '1s/^untrusted comment: minisign public key \([0-9A-F]\{1,16\}\)$/\1/p' <<<"$pubfile")"
KEYB64="$(sed -n 2p <<<"$pubfile")"
[ "$(wc -l <<<"$pubfile")" = 2 ] && [ -n "$KEYID" ] && [[ "$KEYB64" =~ ^RW[A-Za-z0-9+/]{54}$ ]] ||
  die "lem-release.pub at $SHA is not a minisign public key file (a comment line with the key ID, then the key)"
KEYID="$(printf '%16s' "$KEYID" | tr ' ' 0)" # as lem-release key-id prints it

# shellcheck source=release/compare.sh
. "$REPO_ROOT/scripts/release/compare.sh"
command -v gh >/dev/null 2>&1 || die "gh (the GitHub CLI) is required"
PROMOTED_FROM=""
if [ -e "$DIR/PROMOTED" ]; then
  [[ "$VERSION" != *-* ]] || die "$DIR is a promotion, and $TAG is a candidate: candidates are built"
  release_recorded "$DIR" PROMOTED ||
    die "$DIR's PROMOTED record does not match its SHA256SUMS: promote again with scripts/release-promote.sh $TAG $SHA"
  command -v minisign >/dev/null 2>&1 || die "minisign is required to check the promotion against the candidate"
  # shellcheck source=release/promoted.sh
  . "$REPO_ROOT/scripts/release/promoted.sh"
  # shellcheck source=release/quarantine.sh
  . "$REPO_ROOT/scripts/release/quarantine.sh"
  pubtmp="$(mktemp)"
  printf '%s\n' "$pubfile" >"$pubtmp"
  release_promoted_check "$TAG" "$SHA" "$DIR/lem-release.txt" "$pubtmp" || { rm -f "$pubtmp"; die "$DIR is not $TAG's candidate promoted: nothing was published"; }
  rm -f "$pubtmp"
  [ -n "$RELEASE_CANDIDATE_SUM" ] || die "$TAG has no candidate to have been promoted from: nothing was published"
  grep -qx "candidate $RELEASE_CANDIDATE_SUM" "$DIR/PROMOTED" ||
    die "$DIR was promoted from another manifest of $RELEASE_CANDIDATE than the one GitHub serves: nothing was published"
  release_quarantine_check "$TAG" "$SHA" || die "a quarantined test may be telling of the product (docs/release/README.md, step 1): nothing was published"
  PROMOTED_FROM="$RELEASE_CANDIDATE"
else
  release_recorded "$DIR" ||
    die "$DIR has no CI-COMPARED record matching its SHA256SUMS: build it with scripts/release-build.sh $TAG $SHA --ci-hashes DIR (the comparison with CI's build is required), or for a stable release with a candidate, promote it: scripts/release-promote.sh $TAG $SHA"
fi

if gh release view "$TAG" >/dev/null 2>&1; then
  if [ "$(gh release view "$TAG" --json isDraft --jq .isDraft 2>/dev/null)" = true ]; then
    die "a draft release $TAG exists (an earlier run?). Nothing is published; remove it with: gh release delete $TAG --yes   then run this again"
  fi
  die "release $TAG is already published (and immutable): nothing to do"
fi

WORK="$(mktemp -d)"
created=0
published=0
on_exit() {
  # Only while it is still a draft: a published release is immutable.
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
while read -r name; do
  [[ "$name" =~ ^[a-z0-9][a-z0-9._-]{0,127}$ ]] || die "the manifest lists a bad file name"
  cp -- "$DIR/$name" "$V/"
  want="$(awk -v n="$name" '$2 == n {print $1}' "$DIR/SHA256SUMS")"
  [ -n "$want" ] && [ "$(sha256sum <"$V/$name" | cut -c1-64)" = "$want" ] ||
    die "$name is not the file the comparison with CI's build, or the promotion, saw"
done < <(awk '$1 == "file" {print $4}' "$DIR/lem-release.txt")

if [ -n "${LEM_RELEASE_VERIFY:-}" ]; then
  if [ "${LEM_RELEASE_TEST_CONTAINER:-}" != 1 ] || [ ! -f /etc/lem-release-test ]; then
    die "LEM_RELEASE_VERIFY is honoured only inside the release-test image (docker/release-test.Dockerfile): unset it"
  fi
  list="$($LEM_RELEASE_VERIFY "$V")" || die "the release does not verify: nothing was published"
else
  # The same BuildKit on CI as on the maintainer's machine.
  LEM_BUILDER_OWN=1
  # shellcheck source=lib/build.sh
  . "$REPO_ROOT/scripts/lib/build.sh"
  git archive --format=tar "$SHA" | tar -x -C "$WORK/src"
  lem_builder
  # The log keeps lem-release's own reason for a refusal.
  if ! docker buildx build --builder "$LEM_BUILDER" --progress plain \
    --output "type=local,dest=$WORK/out" --file "$REPO_ROOT/docker/release-verify.Dockerfile" "$WORK" >"$WORK/gate.log" 2>&1; then
    echo "release-publish: the gate's output (its last 25 lines):" >&2
    tail -n 25 "$WORK/gate.log" | sed 's/^/  | /' >&2
    die "the release does not verify with the production key this commit pins: nothing was published"
  fi
  list="$(cat "$WORK/out/publish.list")"
fi
# The gate checks the directory against its own manifest. Only this ties it to
# the tag: without it another release's signed files, a candidate's among them,
# would go out under this tag. The manifest's second and third lines are its
# version and commit (internal/release/manifest.go).
m_version="$(sed -n '2s/^version //p' "$V/lem-release.txt")"
m_commit="$(sed -n '3s/^commit //p' "$V/lem-release.txt")"
[ "$m_version" = "$VERSION" ] ||
  die "$DIR holds release ${m_version:-of no version}, not $VERSION, the version of the tag $TAG: nothing was published"
[ "$m_commit" = "$SHA" ] ||
  die "$DIR was built from commit ${m_commit:-unknown}, not $SHA: nothing was published"
files=()
while read -r n; do
  [ -n "$n" ] || continue
  [ -f "$V/$n" ] || die "$n is listed but missing from the verified copy"
  files+=("$V/$n")
done <<<"$list"
[ "${#files[@]}" -ge 6 ] || die "the verified list is too short (${#files[@]} files)"

promoted=""
[ -z "$PROMOTED_FROM" ] || promoted=" The files of $PROMOTED_FROM, byte for byte, as $VERSION."
notes=(--notes "Lem $VERSION.$promoted Upgrading: the control plane first, then the machines (docs/operations/upgrade.md). Signed with the release key $KEYID: $KEYB64 (lem-release.pub in this tag; the same key is in the README and at https://lem.gg/lem-release.pub). Verify: minisign -Vm lem-release.txt -P $KEYB64")
[ -z "$NOTES" ] || notes=(--notes-file "$NOTES")
echo "==> gh release create $TAG --draft (${#files[@]} files)"
gh release create "$TAG" --draft --verify-tag --title "Lem $VERSION" ${kind[@]+"${kind[@]}"} --latest="$LATEST" "${notes[@]}"
created=1
gh release upload "$TAG" "${files[@]}" || die "the upload failed"
check_tag
echo "==> publishing $TAG (immutable from here on)"
gh release edit "$TAG" --draft=false ${kind[@]+"${kind[@]}"} --latest="$LATEST" || die "publishing the draft failed"
published=1
echo "==> published. release-verify.yml now checks it on a fresh runner."
