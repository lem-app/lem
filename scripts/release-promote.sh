#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Step 2 of a stable release: promotes the candidate that was tested. Nothing
# is built. It takes the files the latest published vX.Y.Z-rc.N shipped,
# checks them against that candidate's signed manifest, and writes the
# UNSIGNED stable manifest over the same hashes: the same files under the
# stable version's names. It signs nothing and publishes nothing.
#
#   scripts/release-promote.sh vX.Y.Z SHA [--out DIR]
#
# The binaries carry no version (they read it from the signed manifest beside
# them), so the candidate's bytes are the stable release's. It refuses unless
# the checkout is clean at SHA, the tag vX.Y.Z on origin names SHA,
# release-check.yml passed on the tag (the release-promotable-vX.Y.Z
# artifact of its one successful run for the push of the tag), and the
# latest published candidate is on SHA
# (scripts/release/candidate.sh), and no quarantined test holds the release
# back (scripts/release/quarantine.sh). A stable tag released without a candidate
# ("No-candidate:") is built with scripts/release-build.sh instead.
#
# Then (docs/release/README.md, steps 3 and 4): sign the two printed files,
# and scripts/release-publish.sh vX.Y.Z SHA, which checks the promotion
# against the candidate GitHub serves again before it uploads anything.

set -euo pipefail

usage() {
  echo "usage: $0 vX.Y.Z SHA [--out DIR]" >&2
  exit 2
}
[ $# -ge 2 ] || usage
TAG="$1"
SHA="$2"
shift 2
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || usage; OUT="$2"; shift 2 ;;
    *) usage ;;
  esac
done

die() { echo "release-promote: $*" >&2; exit 1; }

[[ "$TAG" =~ ^v((0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8}))$ ]] ||
  die "not a stable release tag: $TAG (want vX.Y.Z; a candidate is built: scripts/release-build.sh)"
VERSION="${BASH_REMATCH[1]}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "SHA must be the full 40-hex commit, not $SHA"
[ "$(id -u)" != 0 ] || die "do not run the release ceremony as root"
for c in gh minisign; do
  command -v "$c" >/dev/null 2>&1 || die "$c is required"
done

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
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
if grep -qx $'\trelease_key=\x27\x27' install.sh; then
  die "this tree pins no production release key (install.sh, internal/release/keys_production.go): run the key ceremony first (docs/release/README.md)"
fi

# shellcheck source=release/promoted.sh
. "$REPO_ROOT/scripts/release/promoted.sh"
# shellcheck source=release/quarantine.sh
. "$REPO_ROOT/scripts/release/quarantine.sh"
release_gh_repo || die "cannot tell origin's GitHub repository"

W="$(mktemp -d)"
OUT_MADE=""
# A promotion that stops half way leaves no directory to sign.
trap 'rm -rf "$W"; [ -z "$OUT_MADE" ] || rm -rf "$OUT"' EXIT
PUB="$W/lem-release.pub"
git show "$SHA:lem-release.pub" >"$PUB" 2>/dev/null || die "$SHA has no lem-release.pub (docs/release/README.md)"

release_candidate_check "$TAG" "$SHA" || die "refusing $TAG (docs/release/README.md, step 2)"
release_quarantine_check "$TAG" "$SHA" || die "refusing $TAG: a quarantined test may be telling of the product (docs/release/README.md, step 1)"
RC="$RELEASE_CANDIDATE"
[ -n "$RC" ] ||
  die "$TAG has no published candidate (its tag says why): a release without one is built, not promoted: scripts/release-build.sh $TAG $SHA --ci-hashes DIR"
# release-check.yml's verdict on the tag: on main, the full tier green, on its candidate's commit.
# Only from its own run for this tag: an artifact name alone is anyone's to
# upload (a fork's pull request runs workflows too), so the run is found by
# its workflow file, the push of the tag, the commit and its success, and the
# artifact is taken from that run's ID alone.
runs="$(gh api --paginate "repos/{owner}/{repo}/actions/workflows/release-check.yml/runs?event=push&head_sha=$SHA&per_page=100" \
  --jq ".workflow_runs[] | select(.path == \".github/workflows/release-check.yml\" and .event == \"push\" and .head_sha == \"$SHA\"
    and .head_branch == \"$TAG\" and .head_repository.full_name == \"$GH_REPO\" and .status == \"completed\" and .conclusion == \"success\") | .id")" ||
  die "cannot list release-check.yml's runs (gh api): refusing"
runs="$(grep -E '^[0-9]+$' <<<"$runs" | sort -u)" || true
case "$(grep -c . <<<"$runs")" in
  1) ;;
  0) die "release-check.yml has not passed on $TAG: no successful run of it for the push of $TAG at $SHA (step 1). Wait for it, or re-run its failed jobs once main's runs of $SHA are green" ;;
  *) die "release-check.yml has more than one successful run for the push of $TAG at $SHA ($(tr '\n' ' ' <<<"$runs")): refusing to choose" ;;
esac
mkdir "$W/ci"
gh run download "$runs" --repo "$GH_REPO" --name "release-promotable-$TAG" --dir "$W/ci" >/dev/null 2>&1 ||
  die "release-check.yml's run $runs for $TAG has no release-promotable-$TAG artifact: refusing"

want="$TAG $SHA $RC"
[ "$(cat "$W/ci/promotable" 2>/dev/null)" = "$want" ] ||
  die "release-check.yml passed on \"$(head -c 200 "$W/ci/promotable" 2>/dev/null)\", not \"$want\": refusing"
CV="${RC#v}"

echo "==> promoting $RC ($SHA) to $TAG: downloading what it published"
mkdir "$W/rc"
gh release download "$RC" --dir "$W/rc" || die "cannot download $RC's assets"
release_candidate_verify "$RC" "$SHA" "$PUB" "$W/rc" || die "$RC's published manifest does not check out (above): do not promote it"
M="$W/rc/lem-release.txt"
names=()
while read -r _ sum size name; do
  [[ "$name" =~ ^[a-z0-9][a-z0-9._-]{0,127}$ ]] || die "$RC's manifest lists a bad file name"
  [ -f "$W/rc/$name" ] && [ ! -L "$W/rc/$name" ] || die "$RC lists $name, which it did not publish"
  [ "$(stat -c %s "$W/rc/$name")" = "$size" ] && [ "$(sha256sum <"$W/rc/$name" | cut -c1-64)" = "$sum" ] ||
    die "$RC's published $name is not the file its signed manifest lists: do not promote it"
  names+=("$name")
done < <(awk '$1 == "file"' "$M")
[ "${#names[@]}" -ge 4 ] || die "$RC's manifest lists too few files (${#names[@]})"

OUT="${OUT:-$REPO_ROOT/dist/$TAG}"
[ ! -e "$OUT" ] || die "$OUT exists: remove it, or give --out another directory"
mkdir -p "$OUT/candidate"
OUT_MADE=1
release_manifest_as "$M" "$CV" "$VERSION" >"$OUT/lem-release.txt" || die "cannot write the manifest of $VERSION"
for n in "${names[@]}"; do
  s="${n/"$CV"/"$VERSION"}"
  grep -qx "file [0-9a-f]\{64\} [0-9]* $s" "$OUT/lem-release.txt" || die "$n has no line as $s in the manifest written"
  cp -- "$W/rc/$n" "$OUT/$s"
done
release_manifests_promoted "$M" "$OUT/lem-release.txt" "$CV" "$VERSION" || die "the manifest written is not $RC's as $VERSION"
cp -- "$M" "$W/rc/lem-release.txt.minisig" "$OUT/candidate/"
(cd "$OUT" && find . -maxdepth 1 -type f ! -name SHA256SUMS -printf '%P\n' | sort | xargs -d '\n' sha256sum -- >"$W/sums") &&
  mv "$W/sums" "$OUT/SHA256SUMS"
{
  echo "promoted from $RC at $SHA: every file it published, byte for byte, under $VERSION's names"
  echo "candidate $(sha256sum <"$M" | cut -c1-64)"
  echo "ours $(sha256sum <"$OUT/SHA256SUMS" | cut -c1-64)"
} >"$OUT/PROMOTED"
OUT_MADE=""

echo "==> $OUT: $RC's files as $TAG"
cat "$OUT/SHA256SUMS"
header="$(head -n 1 "$OUT/lem-release.txt")"
cat <<EOF

Next (docs/release/README.md, step 3), in a separate signing session:
  minisign -S -s <path to the release key> -m $OUT/lem-release.txt -t '$header $VERSION'
  minisign -S -s <path to the release key> -m $OUT/install.sh -t 'lem install.sh v1 $VERSION'
then (step 4): scripts/release-publish.sh $TAG $SHA --dir $OUT
EOF
