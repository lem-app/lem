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
# Which checks a change needs: one place for CI's plan jobs (gate.yml and
# the full tier's workflows) and for scripts/gate.sh.
#
#   scripts/ci-paths.sh                 # this checkout vs origin/main: committed,
#                                       # staged, unstaged and untracked changes
#   scripts/ci-paths.sh <base> <head>   # git diff --name-only <base> <head>
#   scripts/ci-paths.sh --files <file>  # the paths listed in <file>, one a line
#   CI_FULL=1 scripts/ci-paths.sh ...   # everything (a push to main, the
#                                       # schedule, the full-ci label)
#
# Prints name=true|false lines (GitHub's $GITHUB_OUTPUT format):
#
# The gate (every pull request; scripts/gate.sh locally):
#   go         the Go module: build, vet, unit tests without -race (go-test.sh)
#   dashboard  the dashboard check (tsc -b, eslint, prettier, vitest, build)
#   runtime    the browser runtime suite on Chromium, sharded
#   e2e        the end-to-end smoke lane (enroll, Chromium smoke set, egress)
#
# The full tier (push to main, nightly, the full-ci label, and a pull request
# whose paths need it):
#   risky      paths where the engines differ (the frame runtime: service
#              worker, clipboard, keys, touch; the dashboard's frame hosting,
#              focus guard, own-tab shell, panes and viewport; the label
#              hosts' headers: CSP, frame-ancestors) or the engine changes
#              (the engine, its wire protocol, its installer, Go's
#              dependencies, and CI itself). Browser paths bring the full
#              runtime and e2e tiers; engine paths every suite they reach.
#   runtime_full  WebKit and Firefox runtime shards
#   e2e_full      every e2e lane
#   go_full       go -race and the tmux 3.2a / 3.8 jobs
#   bundle, installer, macos, macos_installer   those workflows
#
# Each full-tier suite also runs on a pull request that touches only the
# files it alone tests (its harness, its workflow), risky or not.
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [ "${CI_FULL:-}" = 1 ]; then
  for k in go dashboard runtime e2e risky runtime_full e2e_full go_full bundle installer macos macos_installer; do
    echo "$k=true"
  done
  exit 0
fi

files=""
if [ "${1:-}" = --files ]; then
  files="$(cat "$2")"
elif [ $# -ge 2 ]; then
  files="$(git diff --name-only "$1" "$2")"
else
  base="$(git merge-base origin/main HEAD)"
  files="$(
    git diff --name-only "$base"
    git ls-files --others --exclude-standard
  )"
fi
files="$(sort -u <<<"$files" | sed '/^$/d')"

# match <extended regex>: any changed path matches it. Markdown is never
# code, except what the Go tests read (README.md, docs/protocol/).
# (No pipeline into grep -q: its early exit would fail the pipeline.)
match() { [ -n "$(grep -E -- "$1" <<<"$files" | grep -Ev '\.md$' || true)" ]; }
match_md() { [ -n "$(grep -E -- "$1" <<<"$files" || true)" ]; }

# The paths each suite reads (as the workflows' filters had them).
GO='^(go\.(mod|sum)|cmd/|internal/|protocol/|install\.sh$|lem-release\.pub$|scripts/|deploy/bin/|docker/(go|harness-test)\.Dockerfile)'
DASH='^(web/dashboard/|internal/control/web/|internal/protocol/wire/schema\.json$|protocol/)'
RUNTIME='^(go\.(mod|sum)$|internal/|web/dashboard/|web/tests-runtime/|scripts/runtime-e2e\.sh$|scripts/lib/)'
E2E='^(go\.(mod|sum)$|cmd/|internal/|protocol/|web/dashboard/|e2e/|deploy/coturn/|deploy/pins\.env$|scripts/e2e[^/]*\.sh$|scripts/lib/)'
BUNDLE='^(go\.(mod|sum)$|cmd/|internal/|protocol/|web/dashboard/|deploy/|e2e/(images|probe|userd|testapp|config)/|scripts/bundle-test\.sh$|scripts/lib/|scripts/release/|install\.sh$|LICENSE$|THIRD_PARTY_NOTICES\.md$)'
INSTALLER='^(go\.(mod|sum)$|cmd/|internal/|install\.sh$|lem-release\.pub$|LICENSE$|scripts/|docker/|e2e/installer/|THIRD_PARTY_NOTICES\.md$)'
MACOS='(_darwin(_test)?\.go$|^cmd/lem/|^internal/engine/resources/|^internal/engine/streamtype/|^internal/install/|^internal/release/|^go\.(mod|sum)$)'
MACOS_INSTALLER='^(install\.sh$|cmd/lem/|internal/install/|internal/release/|internal/engine/resources/internal/tmux/|scripts/release/|e2e/macos/|e2e/installer/fixture/|docker/macos-test-release\.Dockerfile|go\.(mod|sum)$)'

# Where the engines differ, or the engine changes. ENGINE: the engine, its
# wire, its installer, Go's dependencies (and CI itself); BROWSER: what the
# engines run differently (the frame runtime, the dashboard's frame hosting,
# focus guard, own-tab shell, panes and viewport, the label hosts' headers).
ENGINE='^(\.github/workflows/|go\.(mod|sum)$|cmd/lem/|internal/engine/|internal/protocol/|protocol/|install\.sh$|internal/install/|internal/release/)'
BROWSER='^(internal/control/web/|internal/cp/serve/|web/dashboard/src/(runtime|tab|components/(own-tab|workspace|shell))/|web/dashboard/src/lib/(viewport|own-tab)\.ts$|web/dashboard/src/(index|theme)\.css$)'

# What only a full-tier suite tests: it runs whenever these change.
OWN_RUNTIME='^(web/tests-runtime/|scripts/runtime-e2e\.sh$|\.github/workflows/runtime-e2e\.yml$)'
OWN_E2E='^(e2e/|scripts/e2e[^/]*\.sh$|deploy/coturn/|deploy/pins\.env$|\.github/workflows/e2e\.yml$)'
OWN_GO='^(\.github/workflows/go\.yml$|docker/go\.Dockerfile|internal/engine/resources/internal/tmux/)'
OWN_BUNDLE='^(deploy/|scripts/bundle-test\.sh$|scripts/release/|\.github/workflows/bundle\.yml$)'
OWN_INSTALLER='^(install\.sh$|e2e/installer/|scripts/installer-test\.sh$|docker/installer|\.github/workflows/installer\.yml$)'
OWN_MACOS='(_darwin(_test)?\.go$|^\.github/workflows/macos\.yml$)'
OWN_MACOS_INSTALLER='^(e2e/macos/|docker/macos-test-release\.Dockerfile|\.github/workflows/(macos-installer|release-verify)\.yml$)'

b() { if "$@"; then echo true; else echo false; fi; }

engine="$(b match "$ENGINE")"
risky="$( { [ "$engine" = true ] || match "$BROWSER"; } && echo true || echo false)"
full_if() { # <risky flag> <suite paths> <own paths>
  if { [ "$1" = true ] && match "$2"; } || match "$3"; then echo true; else echo false; fi
}
echo "go=$( { match "$GO" || match_md '^(README\.md|docs/protocol/)'; } && echo true || echo false)"
echo "dashboard=$(b match "$DASH")"
echo "runtime=$(b match "$RUNTIME")"
echo "e2e=$(b match "$E2E")"
echo "risky=$risky"
# Browser paths: the runtime and e2e tiers; engine paths: all they reach.
echo "runtime_full=$(full_if "$risky" "$RUNTIME" "$OWN_RUNTIME")"
echo "e2e_full=$(full_if "$risky" "$E2E" "$OWN_E2E")"
echo "go_full=$(full_if "$engine" "$GO" "$OWN_GO")"
echo "bundle=$(full_if "$engine" "$BUNDLE" "$OWN_BUNDLE")"
echo "installer=$(full_if "$engine" "$INSTALLER" "$OWN_INSTALLER")"
echo "macos=$(full_if "$engine" "$MACOS" "$OWN_MACOS")"
echo "macos_installer=$(full_if "$engine" "$MACOS_INSTALLER" "$OWN_MACOS_INSTALLER")"
