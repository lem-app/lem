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
# A stable release (vX.Y.Z, not --ci) ships what its candidate shipped
# (scripts/release/candidate.sh): the tag must be on the commit of the latest
# published vX.Y.Z-rc.N, and before the stable build this builds that
# candidate again and requires its manifest, which lists every asset's hash,
# to be byte for byte the one the candidate published and signed, but for
# compare.sh's one exception, the lem-control line. The
# result, or the tag's "No-candidate:" reason, is kept in OUT/CANDIDATE.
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

# The same BuildKit on CI as on the maintainer's machine.
LEM_BUILDER_OWN=1
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
CTX="$(mktemp -d)"
RC_WORK=""
trap 'rm -rf "$CTX" ${RC_WORK:+"$RC_WORK"}' EXIT
if [ -n "${LEM_RELEASE_BUILD:-}" ]; then
  if [ "${LEM_RELEASE_TEST_CONTAINER:-}" != 1 ] || [ ! -f /etc/lem-release-test ]; then
    die "LEM_RELEASE_BUILD is honoured only inside the release-test image (docker/release-test.Dockerfile): unset it"
  fi
else
  avail="$(df -Pk / | awk 'NR == 2 {print int($4 / 1048576)}')"
  [ "${avail:-0}" -ge 10 ] || die "only ${avail} GB free on /: the build needs about 10 GB"
  git bundle create "$CTX/repo.bundle" HEAD 2>/dev/null || die "git bundle failed"
  lem_builder
fi
build_into() { # VERSION DEST: every asset of HEAD, built as VERSION
  if [ -n "${LEM_RELEASE_BUILD:-}" ]; then
    $LEM_RELEASE_BUILD "$1" "$2" || die "the build of $1 failed"
    return
  fi
  docker buildx build --builder "$LEM_BUILDER" --progress "${LEM_BUILD_PROGRESS:-auto}" \
    --build-arg "LEM_VERSION=$1" --build-arg "LEM_COMMIT=$SHA" \
    --output "type=local,dest=$2" --file "$REPO_ROOT/docker/release.Dockerfile" "$CTX"
}

CANDIDATE_RECORD=""
if [ "$CI" = 0 ] && [[ "$VERSION" != *-* ]]; then
  # shellcheck source=release/candidate.sh
  . "$REPO_ROOT/scripts/release/candidate.sh"
  command -v gh >/dev/null 2>&1 || die "gh (the GitHub CLI) is required to find $TAG's candidate"
  release_candidate_check "$TAG" "$SHA" || die "refusing $TAG: a stable release ships what its candidate shipped (docs/release/README.md, step 2)"
  if [ -n "$RELEASE_CANDIDATE" ]; then
    command -v minisign >/dev/null 2>&1 || die "minisign is required to check $RELEASE_CANDIDATE's published manifest"
    RC_WORK="$(mktemp -d)"
    mkdir "$RC_WORK/published" "$RC_WORK/build"
    gh release download "$RELEASE_CANDIDATE" --pattern lem-release.txt --pattern lem-release.txt.minisig --dir "$RC_WORK/published" ||
      die "cannot download $RELEASE_CANDIDATE's lem-release.txt and its signature"
    tc="$(minisign -VQm "$RC_WORK/published/lem-release.txt" -p "$REPO_ROOT/lem-release.pub")" ||
      die "$RELEASE_CANDIDATE's published lem-release.txt does not verify with this commit's lem-release.pub"
    # The trusted comment is the manifest's header line and the version, as the installer checks it.
    rc_header="$(head -n 1 "$RC_WORK/published/lem-release.txt")"
    [[ "$rc_header" =~ ^lem-release\ v[0-9]+$ ]] && [ "$tc" = "$rc_header ${RELEASE_CANDIDATE#v}" ] ||
      die "$RELEASE_CANDIDATE's published lem-release.txt is signed with the trusted comment \"$tc\", not \"$rc_header ${RELEASE_CANDIDATE#v}\""
    echo "==> rebuilding the candidate $RELEASE_CANDIDATE ($SHA) first"
    build_into "${RELEASE_CANDIDATE#v}" "$RC_WORK/build"
    # shellcheck source=release/compare.sh
    . "$REPO_ROOT/scripts/release/compare.sh"
    rc_same="byte for byte"
    if ! cmp -s "$RC_WORK/build/lem-release.txt" "$RC_WORK/published/lem-release.txt"; then
      diff "$RC_WORK/published/lem-release.txt" "$RC_WORK/build/lem-release.txt" | sed 's/^/  | /' >&2 || true
      release_manifests_match "$RC_WORK/build/lem-release.txt" "$RC_WORK/published/lem-release.txt" ||
        die "the rebuild of $RELEASE_CANDIDATE differs from the manifest it published (< published, > rebuilt): its build does not reproduce, so $TAG would not ship what was tested. Do not build or sign $TAG; find out why"
      rc_same="byte for byte but for its lem-control line (the dashboard is not yet proven reproducible: scripts/release/compare.sh)"
      echo "note: the rebuild of $RELEASE_CANDIDATE differs from what it published only in its lem-control line"
    fi
    while read -r _ want _ name; do
      [ "$(sha256sum <"$RC_WORK/build/$name" 2>/dev/null | cut -c1-64)" = "$want" ] ||
        die "the rebuild of $RELEASE_CANDIDATE has a $name that is not the one its manifest lists: do not build or sign $TAG"
    done < <(awk '$1 == "file"' "$RC_WORK/build/lem-release.txt")
    CANDIDATE_RECORD="candidate $RELEASE_CANDIDATE at $SHA rebuilt: its published, signed lem-release.txt reproduced $rc_same, sha256 $(sha256sum <"$RC_WORK/published/lem-release.txt" | cut -c1-64)"
    echo "==> $RELEASE_CANDIDATE reproduces: every asset it published, $rc_same"
  else
    CANDIDATE_RECORD="no candidate: released without one; the tag's reason: $RELEASE_NO_CANDIDATE"
  fi
fi

OUT="$(lem_fresh_out "${OUT:-$REPO_ROOT/dist/$TAG}")" || exit 1
echo "==> building $TAG ($SHA) in docker/release.Dockerfile"
build_into "$VERSION" "$OUT"
[ -n "${LEM_RELEASE_BUILD:-}" ] || lem_after_build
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
