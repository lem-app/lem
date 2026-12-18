# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# release_compare OURS THEIRS fails unless every asset has the same hash in
# both builds and neither lists one the other lacks. The one exception: the
# control-plane tarball carries the dashboard, whose build is not yet proven
# reproducible, so it is only reported, and the manifests may differ in their
# lem-control line alone. Everything an engine installs is compared strictly.
#
# release_record OURS THEIRS records the comparison in OURS/CI-COMPARED,
# without which release-publish.sh refuses a built directory (a promoted one
# has release-promote.sh's PROMOTED record instead).
#
# release_manifests_promoted CANDIDATE STABLE CV V: STABLE is the candidate's
# manifest with the version CV changed to V, on its version line and in its
# file names, and nothing else: every hash, size, format, the commit and the
# date the same.

release_compare() {
  local ours="$1" theirs="$2" bad=0 sum name want n
  for f in "$ours/SHA256SUMS" "$theirs/SHA256SUMS" "$ours/lem-release.txt" "$theirs/lem-release.txt"; do
    [ -s "$f" ] || { echo "release_compare: $f is missing or empty" >&2; return 1; }
  done
  while read -r sum name; do
    want="$(awk -v n="$name" '$2 == n {print $1}' "$theirs/SHA256SUMS")"
    [ "$want" = "$sum" ] && continue
    case "$name" in
      lem-control_*)
        echo "note: $name differs from the other build (informational: the dashboard is not yet proven reproducible)"
        ;;
      lem-release.txt)
        if [ -n "$want" ] && release_manifests_match "$ours/lem-release.txt" "$theirs/lem-release.txt"; then
          echo "note: lem-release.txt differs from the other build only in its lem-control line"
        else
          echo "MISMATCH: lem-release.txt differs from the other build beyond the lem-control line" >&2
          bad=1
        fi
        ;;
      *)
        echo "MISMATCH: $name is $sum here and ${want:-absent} in the other build" >&2
        bad=1
        ;;
    esac
  done <"$ours/SHA256SUMS"
  while read -r _ n; do
    if ! awk -v n="$n" '$2 == n {f = 1} END {exit !f}' "$ours/SHA256SUMS"; then
      echo "MISMATCH: the other build has $n, this one does not" >&2
      bad=1
    fi
  done <"$theirs/SHA256SUMS"
  return "$bad"
}

# release_manifests_match A B: the two manifests are the same but for the
# hash and size on their lem-control line (the one exception above); every
# other line, the lem-control file's name included, must be the same.
release_manifests_match() {
  local mask='s/^file [0-9a-f]{64} [0-9]+ (lem-control_[^ ]*)$/file - - \1/'
  cmp -s <(sed -E "$mask" "$1") <(sed -E "$mask" "$2")
}

# release_manifest_as MANIFEST CV V: MANIFEST (of version CV) as version V.
release_manifest_as() {
  awk -v cv="$2" -v v="$3" '
    NR == 2 { if ($0 != "version " cv) exit 1; print "version " v; next }
    $1 == "file" && NF == 4 {
      n = $4; i = index(n, cv)
      if (i) n = substr(n, 1, i - 1) v substr(n, i + length(cv))
      print $1, $2, $3, n; next
    }
    { print }' "$1"
}

release_manifests_promoted() {
  local out
  out="$(release_manifest_as "$1" "$3" "$4")" || return 1
  [ -n "$out" ] && cmp -s <(printf '%s\n' "$out") "$2"
}

release_record() {
  local ours="$1" theirs="$2"
  release_compare "$ours" "$theirs" || return 1
  {
    echo "compared with another build of the same commit; every engine asset matched"
    echo "ours $(sha256sum <"$ours/SHA256SUMS" | cut -c1-64)"
    echo "theirs $(sha256sum <"$theirs/SHA256SUMS" | cut -c1-64)"
  } >"$ours/CI-COMPARED"
}

# release_recorded DIR [RECORD]: DIR's RECORD (CI-COMPARED by default, or
# PROMOTED) names its SHA256SUMS as it is.
release_recorded() {
  local dir="$1" rec="${2:-CI-COMPARED}"
  [ -f "$dir/$rec" ] && [ -f "$dir/SHA256SUMS" ] &&
    grep -qx "ours $(sha256sum <"$dir/SHA256SUMS" | cut -c1-64)" "$dir/$rec"
}
