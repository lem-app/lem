#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The dashboard's and the design system's inner loop, in the dashboard check's image with no network:
# tsc -b, then eslint, prettier and related vitest on the changed files. Not
# the dashboard check: scripts/gate.sh runs that.
#
#   scripts/dev.sh                                  # what this checkout changes against origin/main
#   scripts/dev.sh web/dashboard/src/tab/TabApp.tsx # these files

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args files "$@"

if [ "$#" -gt 0 ]; then
  files=("$@")
else
  base="$(git merge-base HEAD origin/main)"
  mapfile -t files < <({
    git diff --name-only --diff-filter=d "$base" -- web/dashboard web/design-system
    git ls-files --others --exclude-standard -- web/dashboard web/design-system
  } | sort -u)
fi

rel=()
for f in "${files[@]}"; do
  case "$f" in
    web/dashboard/*) [ -e "$f" ] && rel+=("${f#web/dashboard/}") ;;
    web/design-system/*) [ -e "$f" ] && rel+=("../${f#web/}") ;;
    *) echo "dev: $f is not under web/dashboard/ or web/design-system/; skipped" >&2 ;;
  esac
done
if [ "${#rel[@]}" -eq 0 ]; then
  echo "dev: no dashboard or design system files changed; nothing to check"
  exit 0
fi
echo "==> ${#rel[@]} file(s): ${rel[*]}"

# This checkout's tag and label: e2e-clean.sh finds it, and no other
# checkout's build moves it.
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"
id="$(docker build -q --label org.lem.harness=dashboard --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  -f web/dashboard/Dockerfile -t "lem-dashboard:local-$LEM_CHECKOUT_ID" .)"
lem_dashboard_run "$id" sh scripts/check.sh --quick "${rel[@]}"
