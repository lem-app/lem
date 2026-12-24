#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Step 2 of the release ceremony: builds every asset of one tagged commit in
# the pinned release-builder container and writes the UNSIGNED manifest. It
# signs nothing and publishes nothing.
#
#   scripts/release-build.sh vX.Y.Z SHA --ci-hashes DIR [--out DIR]
#   scripts/release-build.sh vX.Y.Z SHA --ci          # release-check.yml
#
# It refuses a dirty checkout, a HEAD or origin tag that is not SHA, and any
# build tag: a release never pins test keys.
#
# --ci-hashes DIR, the tag's release-check.yml release-hashes artifact, is
# compared with this build: every engine asset must match (the control-plane
# tarball and its manifest line are only reported, the dashboard's
# reproducibility being unproven). The match, recorded in OUT/CI-COMPARED,
# shows a build input that differs between the maintainer's machine and a
# fresh runner (a tampered toolchain cache, a dirty file); it does not prove
# the pinned images honest.
#
# A stable release (vX.Y.Z, not --ci) is not built: it is its candidate's
# files, promoted (scripts/release-promote.sh). This builds one only when no
# candidate of it was published and the tag says why ("No-candidate:",
# scripts/release/candidate.sh); the reason is kept in OUT/CANDIDATE.
#
# LEM_RELEASE_BUILD replaces the container build (it is called with the
# version and the output directory), honoured only inside the release-test
# image; anywhere else it refuses the build.

set -euo pipefail

usage() {
  echo "usage: $0 vX.Y.Z SHA (--ci-hashes DIR | --ci) [--out DIR]" >&2
  exit 2
}
[ $# -ge 2 ] || usage
TAG="$1"
SHA="$2"
shift 2
OUT=""
CI_HASHES=""
CI=0
while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || usage; OUT="$2"; shift 2 ;;
    --ci-hashes) [ $# -ge 2 ] || usage; CI_HASHES="$2"; shift 2 ;;
    --ci) CI=1; shift ;;
    *) usage ;;
  esac
done

die() { echo "release-build: $*" >&2; exit 1; }

# The comparison is not optional: a release build compares with CI's.
if [ "$CI" = 0 ]; then
  [ -n "$CI_HASHES" ] || die "--ci-hashes DIR is required: the release-hashes-$TAG artifact of the tag's release-check.yml run (docs/release/README.md, step 1)"
  [ -f "$CI_HASHES/SHA256SUMS" ] && [ -f "$CI_HASHES/lem-release.txt" ] ||
    die "--ci-hashes $CI_HASHES: no SHA256SUMS and lem-release.txt there"
elif [ -n "$CI_HASHES" ]; then
  die "--ci and --ci-hashes do not go together"
fi

[[ "$TAG" =~ ^v((0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(-rc\.[1-9][0-9]{0,8})?)$ ]] ||
  die "not a release tag: $TAG (want vX.Y.Z or vX.Y.Z-rc.N)"
VERSION="${BASH_REMATCH[1]}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "SHA must be the full 40-hex commit, not $SHA"
[ "$(id -u)" != 0 ] || die "do not run the release build as root"

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [ -n "${LEM_BUILD_TAGS:-}" ]; then
  die "LEM_BUILD_TAGS=$LEM_BUILD_TAGS: a release is built without build tags (lem_testkeys pins test keys)"
fi
case " ${GOFLAGS:-} " in *-tags*) die "GOFLAGS sets -tags: a release is built without build tags" ;; esac

# The ceremony builds the commit, not the tag.
dirty="$(git status --porcelain --untracked-files=normal)" || die "git status failed"
[ -z "$dirty" ] || die "the checkout is not clean:"$'\n'"$dirty"
head="$(git rev-parse HEAD)" || die "git rev-parse HEAD failed"
[ "$head" = "$SHA" ] || die "HEAD is $head, not $SHA: check out the commit you noted"
remote_tag() { # prints the commit the tag names on origin (peeled), or nothing
  local refs
  refs="$(git ls-remote origin "refs/tags/$TAG" "refs/tags/$TAG^{}")" || return 1
  awk -v t="refs/tags/$TAG" '$2 == t "^{}" {p = $1} $2 == t {l = $1} END {print (p != "" ? p : l)}' <<<"$refs"
}
remote="$(remote_tag)" || die "git ls-remote origin failed: cannot check the tag"
[ -n "$remote" ] || die "the tag $TAG does not exist on origin: push it first (step 1)"
[ "$remote" = "$SHA" ] || die "the tag $TAG on origin names $remote, not $SHA: refusing (has it moved?)"

# A tree that pins no production key (a development tree, or a fork)
# releases nothing (CI's comparison build still runs, to prove the
# pipeline).
if [ "$CI" = 0 ] && grep -qx $'\trelease_key=\x27\x27' install.sh; then
  die "this tree pins no production release key (install.sh, internal/release/keys_production.go): run the key ceremony first (docs/release/README.md)"
fi

if [ "${LEM_RELEASE_GUARDS_ONLY:-}" = 1 ]; then
  echo "release-build: guards passed for $TAG at $SHA (LEM_RELEASE_GUARDS_ONLY: nothing built)"
  exit 0
fi

CANDIDATE_RECORD=""
if [ "$CI" = 0 ] && [[ "$VERSION" != *-* ]]; then
  # shellcheck source=release/candidate.sh
  . "$REPO_ROOT/scripts/release/candidate.sh"
  # shellcheck source=release/quarantine.sh
  . "$REPO_ROOT/scripts/release/quarantine.sh"
  command -v gh >/dev/null 2>&1 || die "gh (the GitHub CLI) is required to find $TAG's candidate"
  release_candidate_check "$TAG" "$SHA" || die "refusing $TAG: a stable release ships what its candidate shipped (docs/release/README.md, step 2)"
  [ -z "$RELEASE_CANDIDATE" ] ||
    die "$TAG has a published candidate, $RELEASE_CANDIDATE, on $SHA: a stable release is that candidate's files, promoted, not built: scripts/release-promote.sh $TAG $SHA"
  release_quarantine_check "$TAG" "$SHA" || die "refusing $TAG: a quarantined test may be telling of the product (docs/release/README.md, step 1)"
  CANDIDATE_RECORD="no candidate: released without one; the tag's reason: $RELEASE_NO_CANDIDATE"
fi

# The same BuildKit on CI as on the maintainer's machine.
LEM_BUILDER_OWN=1
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
CTX="$(mktemp -d)"
trap 'rm -rf "$CTX"' EXIT
if [ -n "${LEM_RELEASE_BUILD:-}" ]; then
  if [ "${LEM_RELEASE_TEST_CONTAINER:-}" != 1 ] || [ ! -f /etc/lem-release-test ]; then
    die "LEM_RELEASE_BUILD is honoured only inside the release-test image (docker/release-test.Dockerfile): unset it"
  fi
else
  git bundle create "$CTX/repo.bundle" HEAD 2>/dev/null || die "git bundle failed"
  lem_builder
fi
OUT="$(lem_fresh_out "${OUT:-$REPO_ROOT/dist/$TAG}")" || exit 1
echo "==> building $TAG ($SHA) in docker/release.Dockerfile"
if [ -n "${LEM_RELEASE_BUILD:-}" ]; then
  $LEM_RELEASE_BUILD "$VERSION" "$OUT" || die "the build of $VERSION failed"
else
  docker buildx build --builder "$LEM_BUILDER" --progress "${LEM_BUILD_PROGRESS:-auto}" \
    --build-arg "LEM_VERSION=$VERSION" --build-arg "LEM_COMMIT=$SHA" \
    --output "type=local,dest=$OUT" --file "$REPO_ROOT/docker/release.Dockerfile" "$CTX"
  lem_after_build
fi
rm -f "$OUT/$LEM_OUT_MARKER"
: >"$OUT/$LEM_OUT_MARKER"

[ -f "$OUT/lem-release.txt" ] && [ -f "$OUT/SHA256SUMS" ] || die "the build left no manifest"
echo "==> built into $OUT:"
cat "$OUT/SHA256SUMS"

if [ "$CI" = 0 ]; then
  # shellcheck source=release/compare.sh
  . "$REPO_ROOT/scripts/release/compare.sh"
  release_record "$OUT" "$CI_HASHES" || die "this build differs from CI's: do not sign it; find out why"
  echo "==> every engine asset matches CI's build, recorded in $OUT/CI-COMPARED"
fi
[ -z "$CANDIDATE_RECORD" ] || echo "$CANDIDATE_RECORD" >"$OUT/CANDIDATE"

if [ "$CI" = 0 ]; then
  # The manifest's trusted comment is its header line and the version, as the installer checks it.
  header="$(head -n 1 "$OUT/lem-release.txt")"
  case "$header" in "lem-release v"[0-9]*) ;; *) die "$OUT/lem-release.txt does not start with a lem-release header" ;; esac
  cat <<EOF

Next (docs/release/README.md, step 3), in a separate signing session:
  minisign -S -s <path to the release key> -m $OUT/lem-release.txt -t '$header $VERSION'
  minisign -S -s <path to the release key> -m $OUT/install.sh -t 'lem install.sh v1 $VERSION'
then (step 4): scripts/release-publish.sh $TAG $SHA --dir $OUT
EOF
fi
