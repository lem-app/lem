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
# Step 2 of the release ceremony (ADR-0005 §5.4, docs/release/README.md):
# builds every asset of one tagged commit in the pinned release-builder
# container (docker/release.Dockerfile) and writes the UNSIGNED manifest.
# It signs nothing and publishes nothing.
#
#   scripts/release-build.sh vX.Y.Z SHA --ci-hashes DIR [--out DIR]
#   scripts/release-build.sh vX.Y.Z SHA --ci          # release-check.yml
#
# It refuses (R-09) unless the checkout is clean, HEAD is SHA, and the tag
# vX.Y.Z on origin (git ls-remote) names SHA; and (R-11) if any build tag
# is asked for (LEM_BUILD_TAGS, or -tags in GOFLAGS): a release never pins
# test keys. Without --ci it also refuses a tree that pins no production
# key (one from before the key ceremony of 2026-11-29, or a fork).
#
# --ci-hashes DIR is required without --ci: the release-hashes artifact of
# the tag's release-check.yml run (its SHA256SUMS and lem-release.txt). The
# build is compared with it (R-08, scripts/release/compare.sh): every engine
# asset must match, the darwin tarball too, also while the darwin gate keeps
# it out of the release (unreleased/ in SHA256SUMS); the control-plane tarball (it carries the dashboard,
# whose reproducibility is not yet proven, ADR-0005 §13) and the manifest's
# lem-control line only are reported. The result is recorded in
# OUT/R-08-COMPARED, without which release-publish.sh refuses. What this
# proves: the maintainer's machine and a fresh CI runner, from the same
# commit and the same pinned images, produced the same engine bytes, so a
# build input that differs between them (a tampered local toolchain cache,
# a dirty file) shows. It does not prove the pinned images themselves are
# honest, nor anything about the dashboard.
#
# Output: --out DIR (default dist/vX.Y.Z in this checkout, gitignored), made
# with the harness's output-directory guard (scripts/lib/build.sh). Only
# Docker is used; nothing of the repository runs on the host.
# ---------------------------------------------------------------------------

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

# R-08 is not optional: a release build compares with CI's.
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

# ---- R-11: no build tags, ever -----------------------------------------------------
if [ -n "${LEM_BUILD_TAGS:-}" ]; then
  die "LEM_BUILD_TAGS=$LEM_BUILD_TAGS: a release is built without build tags (lem_testkeys pins test keys, R-11)"
fi
case " ${GOFLAGS:-} " in *-tags*) die "GOFLAGS sets -tags: a release is built without build tags (R-11)" ;; esac

# ---- R-09: the ceremony builds the commit, not the tag -------------------------------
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

# A tree that pins no production key (one from before the key ceremony of
# 2026-11-29, or a fork) releases nothing (CI's comparison build still
# runs, to prove the pipeline).
if [ "$CI" = 0 ] && grep -qx $'\trelease_key=\x27\x27' install.sh; then
  die "this tree pins no production release key (install.sh, internal/release/keys_production.go): run the key ceremony first (docs/release/README.md)"
fi

if [ "${LEM_RELEASE_GUARDS_ONLY:-}" = 1 ]; then
  echo "release-build: guards passed for $TAG at $SHA (LEM_RELEASE_GUARDS_ONLY: nothing built)"
  exit 0
fi

# ---- the build ---------------------------------------------------------------------
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
avail="$(df -Pk / | awk 'NR == 2 {print int($4 / 1048576)}')"
[ "${avail:-0}" -ge 10 ] || die "only ${avail} GB free on /: the build needs about 10 GB"
OUT="$(lem_fresh_out "${OUT:-$REPO_ROOT/dist/$TAG}")" || exit 1
CTX="$(mktemp -d)"
trap 'rm -rf "$CTX"' EXIT
git bundle create "$CTX/repo.bundle" HEAD 2>/dev/null || die "git bundle failed"
lem_builder
echo "==> building $TAG ($SHA) in docker/release.Dockerfile"
docker buildx build --builder "$LEM_BUILDER" --progress "${LEM_BUILD_PROGRESS:-auto}" \
  --build-arg "LEM_VERSION=$VERSION" --build-arg "LEM_COMMIT=$SHA" \
  --output "type=local,dest=$OUT" --file "$REPO_ROOT/docker/release.Dockerfile" "$CTX"
lem_after_build
rm -f "$OUT/$LEM_OUT_MARKER"
: >"$OUT/$LEM_OUT_MARKER"

[ -f "$OUT/lem-release.txt" ] && [ -f "$OUT/SHA256SUMS" ] || die "the build left no manifest"
echo "==> built into $OUT:"
cat "$OUT/SHA256SUMS"

# ---- R-08: compare with CI's build, and record it --------------------------------------
if [ "$CI" = 0 ]; then
  # shellcheck source=release/compare.sh
  . "$REPO_ROOT/scripts/release/compare.sh"
  release_record "$OUT" "$CI_HASHES" || die "this build differs from CI's (R-08): do not sign it; find out why"
  echo "==> every engine asset matches CI's build (R-08), recorded in $OUT/R-08-COMPARED"
fi

if [ "$CI" = 0 ]; then
  cat <<EOF

Next (docs/release/README.md, step 3), in a separate signing session:
  minisign -S -s <path to the release key> -m $OUT/lem-release.txt -t 'lem-release v1 $VERSION'
  minisign -S -s <path to the release key> -m $OUT/install.sh -t 'lem install.sh v1 $VERSION'
then (step 4): scripts/release-publish.sh $TAG $SHA --dir $OUT
EOF
fi
