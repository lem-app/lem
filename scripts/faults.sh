#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether the tests of Lock see a fault in the page: each one of
# web/dashboard/faults/ is put in the code, and the test it names has to go
# red. The engine's own, internal/engine/gate/testdata/faults.json, are part of
# its Go tests (scripts/go-test.sh -run TestFaultsAreSeen ./internal/engine/gate).
#
#   scripts/faults.sh          # every fault
#   scripts/faults.sh ID...    # these
#
# LEM_FAULTS_AT_ONCE is how many are put in at once, else half the cores.
#
# Most run in the dashboard image (web/dashboard/scripts/faults.mjs says what a
# fault is). Those of faults/browser/ are in code that only a browser runs, and
# go through scripts/rt-box.sh.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args files "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
image="$(lem_build_retry docker buildx build --load -q --label org.lem.harness=dashboard --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  -f web/dashboard/Dockerfile -t "lem-dashboard:local-$LEM_CHECKOUT_ID" .)"
faults() { docker run --rm --network none "$image" node scripts/faults.mjs "$@"; }
faults --browser >"$WORK/browser"

asked=" $* " page=()
for id in "$@"; do cut -f 1 "$WORK/browser" | grep -xF -- "$id" >/dev/null || page+=("$id"); done
bad=0
if [ "$#" = 0 ] || [ "${#page[@]}" -gt 0 ]; then
  lem_dashboard_run --env LEM_FAULTS_AT_ONCE "$image" node scripts/faults.mjs "${page[@]}" || bad=1
fi

specs=() todo=()
while IFS=$'\t' read -r id spec file test; do
  [ "$#" = 0 ] || [[ "$asked" == *" $id "* ]] || continue
  specs+=("$spec") todo+=("$id"$'\t'"$spec"$'\t'"$file"$'\t'"$test")
done <"$WORK/browser"
if [ "${#todo[@]}" -gt 0 ]; then
  mapfile -t specs < <(printf '%s\n' "${specs[@]}" | sort -u)
  scripts/rt-box.sh "${specs[@]}" >"$WORK/log" 2>&1 ||
    { cat "$WORK/log" >&2; echo "faults: ${specs[*]} is red with no fault in the code" >&2; exit 1; }
  mkdir "$WORK/tree"
  git ls-files -z --cached --others --exclude-standard | tar --null --ignore-failed-read -cf - -T - | tar -xf - -C "$WORK/tree"
  for t in "${todo[@]}"; do
    IFS=$'\t' read -r id spec file test <<<"$t"
    faults --plant "$id" >"$WORK/planted"
    cp "$WORK/planted" "$WORK/tree/web/dashboard/src/$file"
    RT_BOX_CONTEXT="$WORK/tree" scripts/rt-box.sh "$spec" >"$WORK/log" 2>&1 || true
    cp "web/dashboard/src/$file" "$WORK/tree/web/dashboard/src/$file"
    if grep -F "✘" "$WORK/log" | grep -F -- "$test" >/dev/null; then
      echo "red    $id"
    else
      cat "$WORK/log" >&2
      echo "WRONG  $id: \"$test\" of $spec did not go red with it."
      bad=1
    fi
  done
fi
exit "$bad"
