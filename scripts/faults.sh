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
# LEM_FAULTS_SINCE=<commit> is only the faults a change since then reaches: the
# fault itself, its source file or the file of its test differs. All of them,
# where what plants them does.
# LEM_FAULTS_PART=K/N is one part of N of those, for jobs side by side; the
# browser's are the last part's.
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

PART="${LEM_FAULTS_PART:-1/1}" SINCE="${LEM_FAULTS_SINCE:-}"
[[ "$PART" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] && [ "${PART%/*}" -le "${PART#*/}" ] ||
  { echo "faults: LEM_FAULTS_PART is K/N, such as 1/3, not $PART" >&2; exit 2; }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
if [ "$PART" != 1/1 ] || [ -n "$SINCE" ]; then
  [ "$#" = 0 ] || { echo "faults: name faults, or ask for a part or for those since a commit" >&2; exit 2; }
  LISTS=(web/dashboard/faults/*.json web/dashboard/faults/browser/*.json)
  for f in "${LISTS[@]}"; do
    # Each fault with the files it is about.
    jq -c '.spec as $spec | .faults[] | . + {browser: ($spec != null), files: ["web/dashboard/src/" + .file,
      if $spec then "web/tests-runtime/tests/specs/\($spec).spec.ts" else .test.file // empty | "web/dashboard/src/" + . end]}' "$f"
  done >"$WORK/all"
  if [ -n "$SINCE" ]; then
    git diff -z --name-only --no-renames "$SINCE" >"$WORK/z"
    tr '\n\0' '?\n' <"$WORK/z" >"$WORK/changed"
    if ! grep -qE '^(scripts/((faults|rt-box)\.sh$|lib/)|\.github/workflows/lock-net\.yml$|web/dashboard/(scripts/faults\.mjs$|[^/]+$)|web/[^/]+$)' "$WORK/changed"; then
      for f in "${LISTS[@]}"; do
        if git cat-file -e "$SINCE:$f" 2>/dev/null; then git show "$SINCE:$f" | jq -c '.faults[]'; fi
      done >"$WORK/was"
      jq -c --rawfile changed "$WORK/changed" --slurpfile was "$WORK/was" '($changed | split("\n")) as $c | del(.files, .browser) as $now
        | select(any(.files[]; . as $f | any($c[]; . == $f)) or all($was[]; . != $now))' "$WORK/all" >"$WORK/some"
      mv "$WORK/some" "$WORK/all"
    fi
  fi
  jq -r 'select(.browser | not) | .id' "$WORK/all" | awk -v k="${PART%/*}" -v n="${PART#*/}" '(NR - 1) % n == k - 1' >"$WORK/mine"
  [ "${PART%/*}" != "${PART#*/}" ] || jq -r 'select(.browser) | .id' "$WORK/all" >>"$WORK/mine"
  mapfile -t mine <"$WORK/mine"
  echo "==> faults: part $PART of $(wc -l <"$WORK/all")${SINCE:+ that the change since $SINCE reaches}: ${#mine[@]}"
  [ "${#mine[@]}" -gt 0 ] || exit 0
  set -- "${mine[@]}"
fi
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
