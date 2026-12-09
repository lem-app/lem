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
# Removes each control in web/tests-runtime/fakecp/mutations.json in turn and
# runs the spec that guards it (Chromium, or the entry's "project"): every run must FAIL, on a
# [secure] assertion (or the entry's "marker", e.g. [regression]). Prints one line per mutation and exits non-zero if any
# mutation survived, or was not applied (BROKEN: an edit no longer matches).
#
#   scripts/runtime-mutations.sh                 # all
#   scripts/runtime-mutations.sh O-08-name ...   # the named mutations only
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
FILE=web/tests-runtime/fakecp/mutations.json
# Each mutation's output goes under web/tests-runtime/out/, made here as an
# output directory of its own (marked) so a later runtime-e2e.sh run may
# empty it; an older unmarked one is moved aside (lem_fresh_out).
lem_fresh_out "$REPO_ROOT/web/tests-runtime/out" "$REPO_ROOT/web/tests-runtime/out" >/dev/null || exit 1

names=("$@")
if [ "${#names[@]}" -eq 0 ]; then
  mapfile -t names < <(grep -oE '^  "[a-z0-9-]+": \{' "$FILE" | sed -E 's/^  "([^"]+)".*/\1/')
fi

survived=0
# Entries killed on another marker than [secure]: listed at the end, for the
# reviewer (README: a security control's entry never names a marker).
others=()
for name in "${names[@]}"; do
  spec="$(grep -A2 "^  \"$name\": {" "$FILE" | sed -nE 's/^    "spec": "(.*)",$/\1/p')"
  # An entry may name the engine whose layer it guards ("project"); else Chromium.
  block="$(awk -v n="  \"$name\": {" '$0 == n {f=1; next} f && /^  "/ {exit} f' "$FILE")"
  project="$(sed -nE 's/^    "project": "([a-z]+)",?$/\1/p' <<<"$block")"
  project="${project:-chromium}"
  # The assertion the run must fail on: [secure], or the entry's "marker"
  # for a control that is not a security one ([regression]: an app's first
  # load, the field report of 2026-12-08).
  marker="$(sed -nE 's/^    "marker": "\[([a-z]+)\]",?$/\1/p' <<<"$block")"
  marker="${marker:-secure}"
  [ "$marker" != secure ] && others+=("$name [$marker]")
  out="$(mktemp)"
  env_engines=()
  [ "$project" != chromium ] && env_engines=(RT_ALL_ENGINES=1)
  dir="$REPO_ROOT/web/tests-runtime/out/mutation-$name"
  env "${env_engines[@]}" RT_MUTATE="$name" RT_OUT="$dir" \
    scripts/runtime-e2e.sh --project="$project" -g "$spec" >"$out" 2>&1
  rc=$?
  # The fake CP says it applied the mutation only once every edit of every
  # entry matched what it serves as often as the entry says (server.mjs): no
  # line, no mutation, whatever the suite did.
  if ! grep -qF "MUTATION ACTIVE: $name (" "$dir/compose.log" 2>/dev/null; then
    echo "BROKEN   $name  (the fake CP did not apply it; see $dir/compose.log) rc=$rc"
    survived=1
  elif [ "$rc" -ne 0 ] && grep -qE "Error: \\[$marker\\]" "$out"; then
    echo "killed   $name  ($spec)"
  else
    echo "SURVIVED $name  ($spec) rc=$rc"
    survived=1
  fi
  rm -f "$out"
done
echo "not [secure] (${#others[@]}): ${others[*]:-none}"
exit "$survived"
