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
# The BitBang fork's path mapping, and the checks built on it.
#
# This file is the single source of truth for which upstream file became
# which Lem file. THIRD_PARTY_NOTICES.md and docs/fork/UPSTREAM.md describe
# the mapping in prose; this is the executable form.
#
# Usage:
#   scripts/fork-upstream.sh map            # TSV: repo, upstream path, Lem path
#   scripts/fork-upstream.sh verify <rev>   # every imported file at <rev> is
#                                           # byte-identical to upstream
#   scripts/fork-upstream.sh status [<rev>] # per file: same / modified /
#                                           # absent, against upstream
#   scripts/fork-upstream.sh diff <lem-path> [<rev>]
#                                           # unified diff of one imported file
#
# The upstream checkouts are read with `git cat-file` at the pinned SHAs
# only, so their working trees, branches and later commits are irrelevant.
# Nothing here builds or runs upstream code. Override the checkout location
# with LEM_UPSTREAM_DIR (default: $HOME/dev/lem-upstream).
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

UPSTREAM_DIR="${LEM_UPSTREAM_DIR:-$HOME/dev/lem-upstream}"

# Pinned upstream commits (ADR-0001). Changing either is an upstream sync and
# must be recorded in docs/fork/UPSTREAM.md.
readonly CLI_REPO="$UPSTREAM_DIR/bitbang-cli"
readonly CLI_SHA='4d1610a5d68041298fe20431e04834974aaa0b84'
readonly SERVER_REPO="$UPSTREAM_DIR/bitbang-server"
readonly SERVER_SHA='dbad2a72e5f661e756140c8d33cc77516e17b0e5'

# map_cli <upstream path>: prints the Lem path, or nothing if not imported.
map_cli() {
  case "$1" in
    LICENSE) echo 'third_party/bitbang/LICENSE.bitbang-cli' ;;
    cmd/bitbang/*) echo "cmd/lem/${1#cmd/bitbang/}" ;;
    cmd/bitbangbench/*) echo "$1" ;;
    internal/*) echo "internal/engine/${1#internal/}" ;;
    tests/*) echo "$1" ;;
    # Not imported: repository meta, docs, release tooling, README images,
    # and go.mod/go.sum (merged into the root go.mod/go.sum instead).
    *) ;;
  esac
}

# map_server <upstream path>: prints the Lem path, or nothing if not imported.
map_server() {
  case "$1" in
    LICENSE) echo 'third_party/bitbang/LICENSE.bitbang-server' ;;
    bitbang-server/cmd/signaling/*) echo "cmd/lem-control/${1#bitbang-server/cmd/signaling/}" ;;
    bitbang-server/cmd/*) echo "cmd/${1#bitbang-server/cmd/}" ;;
    bitbang-server/internal/*) echo "internal/control/${1#bitbang-server/internal/}" ;;
    bitbang-server/web/*) echo "internal/control/web/${1#bitbang-server/web/}" ;;
    # Not imported: repository meta, docs, deploy/ (bitba.ng branding and
    # deploy scripts), spikes/, and go.mod/go.sum (merged).
    *) ;;
  esac
}

# Emit "repo<TAB>sha<TAB>upstream path<TAB>Lem path" for every imported file.
emit_map() {
  local path dest
  while IFS= read -r path; do
    dest="$(map_cli "$path")"
    [[ -n "$dest" ]] && printf 'bitbang-cli\t%s\t%s\t%s\n' "$CLI_SHA" "$path" "$dest"
  done < <(git -C "$CLI_REPO" ls-tree -r --name-only "$CLI_SHA")
  while IFS= read -r path; do
    dest="$(map_server "$path")"
    [[ -n "$dest" ]] && printf 'bitbang-server\t%s\t%s\t%s\n' "$SERVER_SHA" "$path" "$dest"
  done < <(git -C "$SERVER_REPO" ls-tree -r --name-only "$SERVER_SHA")
  return 0
}

repo_dir() {
  case "$1" in
    bitbang-cli) echo "$CLI_REPO" ;;
    bitbang-server) echo "$SERVER_REPO" ;;
  esac
}

check_pins() {
  git -C "$CLI_REPO" cat-file -e "${CLI_SHA}^{commit}"
  git -C "$SERVER_REPO" cat-file -e "${SERVER_SHA}^{commit}"
}

# Blob id of <Lem path> at <rev>, or empty if absent.
lem_blob() {
  git rev-parse --verify --quiet "$1:$2" 2>/dev/null || true
}

cmd_verify() {
  local rev="$1" repo sha src dest up_hash lem_hash
  local files=0 mismatches=0
  check_pins
  while IFS=$'\t' read -r repo sha src dest; do
    files=$((files + 1))
    up_hash="$(git -C "$(repo_dir "$repo")" show "$sha:$src" | sha256sum | cut -d' ' -f1)"
    if [[ -z "$(lem_blob "$rev" "$dest")" ]]; then
      printf 'MISSING   %s (from %s:%s)\n' "$dest" "$repo" "$src"
      mismatches=$((mismatches + 1))
      continue
    fi
    lem_hash="$(git show "$rev:$dest" | sha256sum | cut -d' ' -f1)"
    if [[ "$up_hash" != "$lem_hash" ]]; then
      printf 'MISMATCH  %s (from %s:%s)\n' "$dest" "$repo" "$src"
      mismatches=$((mismatches + 1))
    elif [[ "$(git -C "$(repo_dir "$repo")" ls-tree "$sha" -- "$src" | cut -d' ' -f1)" \
         != "$(git ls-tree "$rev" -- "$dest" | cut -d' ' -f1)" ]]; then
      printf 'MODE      %s (from %s:%s)\n' "$dest" "$repo" "$src"
      mismatches=$((mismatches + 1))
    fi
  done < <(emit_map)
  printf 'files: %d  mismatches: %d  (rev %s)\n' "$files" "$mismatches" "$(git rev-parse --short "$rev")"
  [[ "$mismatches" -eq 0 ]]
}

cmd_status() {
  local rev="$1" repo sha src dest up_blob lem
  local same=0 modified=0 absent=0
  check_pins
  while IFS=$'\t' read -r repo sha src dest; do
    up_blob="$(git -C "$(repo_dir "$repo")" rev-parse "$sha:$src")"
    lem="$(lem_blob "$rev" "$dest")"
    if [[ -z "$lem" ]]; then
      printf 'absent    %s\n' "$dest"
      absent=$((absent + 1))
    elif [[ "$lem" != "$up_blob" ]]; then
      printf 'modified  %s\n' "$dest"
      modified=$((modified + 1))
    else
      same=$((same + 1))
    fi
  done < <(emit_map)
  printf 'same: %d  modified: %d  absent: %d  (rev %s)\n' \
    "$same" "$modified" "$absent" "$(git rev-parse --short "$rev")"
}

cmd_diff() {
  local want="$1" rev="$2" repo sha src dest
  check_pins
  while IFS=$'\t' read -r repo sha src dest; do
    if [[ "$dest" == "$want" ]]; then
      diff -u --label "upstream/$repo/$src@${sha:0:7}" --label "lem/$dest@$rev" \
        <(git -C "$(repo_dir "$repo")" show "$sha:$src") \
        <(git show "$rev:$dest" 2>/dev/null || true) || true
      return 0
    fi
  done < <(emit_map)
  echo "not an imported path: $want" >&2
  return 1
}

case "${1:-}" in
  map) check_pins; emit_map ;;
  verify) cmd_verify "${2:?usage: verify <rev>}" ;;
  status) cmd_status "${2:-HEAD}" ;;
  diff) cmd_diff "${2:?usage: diff <lem-path> [<rev>]}" "${3:-HEAD}" ;;
  *)
    sed -n '/^# Usage:/,/^# The upstream/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
    exit 2
    ;;
esac
