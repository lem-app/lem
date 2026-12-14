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
# Which checks a change needs: gate.yml's plan job and scripts/gate.sh.
# It fails closed. A path that no suite claims and the inert list does not
# name runs everything, and so does any change to CI itself (.github/, this
# script, scripts/gate.sh, scripts/lib/, the harness scripts and their
# tests). The checks and hooks the harness tests cover (scripts/check-*.sh,
# scripts/hooks/, .claude/) run those tests and the licence headers only.
# A rename counts as both its paths (--no-renames).
#
#   scripts/ci-paths.sh                 # this checkout vs origin/main: committed,
#                                       # staged, unstaged and untracked changes
#   scripts/ci-paths.sh <base> <head>   # git diff --name-only --no-renames <base> <head>
#   scripts/ci-paths.sh --files <file>  # the paths listed in <file>, one a line
#   CI_TIER=fast scripts/ci-paths.sh ...  # a pull request's tier (below)
#   CI_TIER=queue scripts/ci-paths.sh ... # the merge queue's (the default)
#   CI_FULL=1 scripts/ci-paths.sh ...   # everything of the tier (CI_TIER=queue:
#                                       # a push to main, the schedule, the full-ci
#                                       # label; CI_TIER=fast: scripts/gate.sh --all)
#
# Prints name=true|false lines (GitHub's $GITHUB_OUTPUT format), tier=fast
# or tier=queue, and plan_ok=true last; gate.yml's `gate` job refuses a plan
# without it.
#
# Two tiers. The fast tier is a pull request's (scripts/gate.sh locally),
# the quick signal: the gate-tier checks below in their short form, never a
# full-tier suite, and for CI itself or a path no suite claims every
# gate-tier check. The queue tier is the merge
# queue's, on all an entry would bring to main (its head, the commit that
# becomes main, against its merge base with main): the
# gate-tier checks and the full-tier suites the paths reach, everything for
# CI itself or a path no suite claims. The default is the queue's, the
# larger: a caller that names no tier gets more, never less.
#
# The gate-tier checks:
#   go          build, vet, unit tests without -race (where go_full does not
#               run them all with -race added); in the fast tier without the
#               darwin cross-build, which the queue's Go job runs
#   harness     the harness tests, a job of their own: wherever go runs, and
#               where only the checks and hooks they cover changed
#   go_race_cp  go test -race over the control plane and protocol packages
#               (where go_full does not run the whole race pass); the queue
#               tier's only
#   dashboard   tsc -b, eslint, prettier, vitest, build
#   runtime     the browser runtime suite on Chromium, sharded
#   e2e         the end-to-end smoke lane: in the fast tier wherever e2e
#               reads the paths, in the queue where e2e_cp does not run
#   e2e_cp      the control plane's set (the control plane, and the
#               dashboard's sharing, admin and own-tab code, which only e2e
#               tests against a real one): every e2e spec on Chromium,
#               sharded; in the queue tier also the protocol suite, sharded,
#               the allowance, samesite and cut lanes. The bundle's
#               production header and rate-limit tests stay in the full
#               tier: its two parts take 18-23 minutes.
# The full tier (in the queue, inside the gate's verdict; on main, every
# push not proven by the queue's run; some of it nightly too):
#   risky        paths where the engines differ (the frame runtime, the
#                dashboard's frame hosting, focus, dialogs, own-tab shell,
#                panes, viewport, touch, popups, its entries, build and
#                dependencies) or the engine changes (the engine, its wire,
#                its installer, Go's dependencies)
#   runtime_full WebKit and Firefox runtime shards
#   e2e_full     e2e_cp, and the Firefox and WebKit lanes
#   go_full      go's job with -race over every race-clean package, the
#                harness tests, the tmux jobs
#   bundle, installer (with the release pipeline), macos, macos_installer
#   full         everything of the tier (CI_FULL, CI's own paths, or a path
#                no suite claims)
# And burn_in: the runtime specs the change adds or edits, alone, repeated on
# every engine with no retry (scripts/burn-in.sh), so a new or edited test
# that fails one run in ten never reaches the queue. A pull request's: the
# fast tier, and CI_FULL when the paths are given (the full-ci label); never
# the queue's, nor a plan with no change to read (CI_FULL alone). It follows
# the paths whatever else the plan holds, everything included. Only a spec
# that is in the tree counts: a deleted one has nothing to repeat.
# A browser path brings the runtime and e2e tiers, an engine path every
# suite it reaches, and each suite runs whenever what only it tests changes.
# ---------------------------------------------------------------------------

set -euo pipefail
shopt -s inherit_errexit

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

KEYS="go go_race_cp harness dashboard runtime e2e e2e_cp risky runtime_full e2e_full go_full bundle installer macos macos_installer full"

TIER="${CI_TIER:-queue}"
case "$TIER" in fast | queue) ;; *) echo "ci-paths: CI_TIER is '$TIER', not fast or queue" >&2; exit 2 ;; esac
# The full tier's suites: none of them in the fast tier.
FULL_KEYS="runtime_full e2e_full go_full bundle installer macos macos_installer"

# Everything of the tier. In the queue the smoke lane is inside e2e_cp, and
# the gate's Go job, the harness tests and the control plane's race pass
# inside go_full. The fast tier has the smoke lane beside e2e_cp's Chromium
# shards, the harness tests as a job beside go, and no race pass.
everything() {
  local k
  for k in $KEYS; do
    if { [ "$TIER" = queue ] && [[ " e2e harness go go_race_cp " == *" $k "* ]]; } ||
      { [ "$TIER" = fast ] && [[ " go_race_cp $FULL_KEYS " == *" $k "* ]]; }; then
      echo "$k=false"
    else
      echo "$k=true"
    fi
  done
  echo "burn_in=$burn_in"
  echo "tier=$TIER"
  echo "plan_ok=true"
}

# The specs burn_in repeats (scripts/burn-in.sh lists the same).
BURN_IN_SPEC='^web/tests-runtime/tests/specs/.+\.spec\.ts$'
burn_in=false
burn_in_from() { # the paths, one a line
  local f
  [ "$TIER" = fast ] || [ "${CI_FULL:-}" = 1 ] || return 0
  while IFS= read -r f; do
    if [[ $f =~ $BURN_IN_SPEC ]] && [ -f "$f" ]; then burn_in=true; fi
  done <<<"$1"
}

if [ "${CI_FULL:-}" = 1 ]; then
  # An assignment, so a failed listing fails the plan.
  case "${1:-}" in
    --files) files="$(cat "$2")" ;;
    "") files="" ;;
    *) files="$(git diff --name-only --no-renames "$1" "$2")" ;;
  esac
  burn_in_from "$files"
  everything
  exit 0
fi

if [ "${1:-}" = --files ]; then
  files="$(cat "$2")"
elif [ $# -ge 2 ]; then
  files="$(git diff --name-only --no-renames "$1" "$2")"
else
  base="$(git merge-base origin/main HEAD)"
  files="$(
    git diff --name-only --no-renames "$base"
    git ls-files --others --exclude-standard
  )"
fi
burn_in_from "$files"

# CI itself and the harnesses' own code: everything. Every script under
# scripts/ is a harness's or CI's, but those SCRIPTS_CLAIMED names.
CI_SELF='^(\.github/|scripts/|docker/harness-test\.Dockerfile)'
SCRIPTS_CLAIMED='^scripts/((release-build|release-publish|installer-plant)\.sh$|release/)'
# The checks and hooks the harness tests cover (scripts/test/harness-test.sh and its sections
# runs each against planted trees): those tests and the licence headers.
HARNESS_ONLY='^(scripts/check-[^/]+\.sh$|scripts/hooks/|\.claude/)'
# What carries LEM_RETRIED_PASS into the browser suites' runners and what
# reads it there (whether a pass only on retry fails the run): the full
# tier of both browser suites, as the shared reporter is both's, and the
# harness tests (section 28 checks what they hold).
RETRY_SWITCH='^(web/tests-runtime/compose\.yaml|e2e/compose\.yaml|(web/tests-runtime|e2e)/tests/(lib/retry-reporter|playwright\.config)\.ts|web/tests-runtime/tests/meta/)'
# Inert: read by no check. Markdown is inert but where the loop names it.
INERT='(^|/)\.gitignore$|^docs/assets/'

# The dashboard's unit tests and their helpers: read by its check alone
# (tsc, eslint, prettier, vitest). No build imports them: every build
# (the images, the runtime and e2e harnesses) is vite's, from the HTML
# entries, and web/dashboard/scripts/check-rules.mjs (testonly, run in that
# check) refuses an import of one from any other file. Keep in step with
# its TEST_ONLY.
DASH_TEST_ONLY='^web/dashboard/src/(([^/]+/)*[^/]+\.test\.tsx?|test-[^/]+\.tsx?)$'

# The paths each suite reads. A .go file anywhere else is a package no
# suite knows the reach of: it runs everything.
GO='^(e2e|web/tests-runtime)/.*\.go$|^(go\.(mod|sum)$|cmd/|internal/|protocol/|install\.sh$|lem-release\.pub$|scripts/|deploy/bin/|docker/go\.Dockerfile)'
# The runtime and e2e suites' code too: check-rules (testonly) refuses an
# import of a dashboard test from it, which only the dashboard check runs.
DASH='^(web/dashboard/|internal/control/web/|internal/protocol/wire/schema\.json$|protocol/|(web/tests-runtime|e2e)/.*\.(ts|tsx|js|jsx|mjs|cjs)$)'
RUNTIME='^(go\.(mod|sum)$|internal/|web/dashboard/|web/tests-runtime/)'
E2E='^(go\.(mod|sum)$|cmd/|internal/|protocol/|web/dashboard/|e2e/|deploy/coturn/|deploy/pins\.env$)'
BUNDLE='^(go\.(mod|sum)$|cmd/|internal/|protocol/|web/dashboard/|deploy/|e2e/(images|probe|userd|testapp|config)/|scripts/release/|install\.sh$|LICENSE$)'
INSTALLER='^(go\.(mod|sum)$|cmd/|internal/|install\.sh$|lem-release\.pub$|LICENSE$|docker/(installer|release)|e2e/installer/|scripts/((release-build|release-publish|installer-plant)\.sh$|release/))'
MACOS='_darwin(_test)?\.go$|^(cmd/lem/|internal/engine/resources/|internal/engine/streamtype/|internal/install/|internal/release/|go\.(mod|sum)$)'
MACOS_INSTALLER='^(install\.sh$|cmd/lem/|internal/install/|internal/release/|internal/engine/resources/internal/tmux/|scripts/release/|e2e/macos/|e2e/installer/fixture/|docker/macos-test-release\.Dockerfile|go\.(mod|sum)$|LICENSE$)'

# Where the engines differ, or the engine changes; and the control plane.
ENGINE='^(go\.(mod|sum)$|cmd/lem/|internal/engine/|internal/protocol/|protocol/|install\.sh$|internal/install/|internal/release/)'
BROWSER='^(internal/control/web/|internal/cp/serve/|web/dashboard/(package\.json|pnpm-lock\.yaml|[^/]+\.html|vite[^/]*\.config\.ts)$|web/dashboard/src/(main|App)\.tsx$|web/dashboard/src/(runtime|tab|session|components/(own-tab|workspace|shell|dialogs))/|web/dashboard/src/lib/(viewport|own-tab|root-lock|open-resource)\.ts$|web/dashboard/src/(index|theme)\.css$)'
CP='^(internal/cp/|cmd/lem-control/|internal/control/web/|web/dashboard/src/(components/sharing|admin|tab)/|web/dashboard/admin\.html$|web/dashboard/vite\.admin\.config\.ts$)'
# Go packages among them: the race pass is theirs.
CP_GO='^(internal/cp/|cmd/lem-control/)'

# What only a full-tier suite tests: it runs whenever these change.
OWN_RUNTIME='^web/tests-runtime/'
OWN_E2E='^(e2e/(compose\.yaml|config|fakeoidc|images|probe|testapp|tests|userd)(/|$)|e2e/known-failing\.txt$|deploy/coturn/|deploy/pins\.env$)'
OWN_GO='^(docker/go\.Dockerfile|internal/engine/resources/internal/tmux/)'
OWN_BUNDLE='^(deploy/|scripts/release/|LICENSE$)'
OWN_INSTALLER='^(install\.sh$|lem-release\.pub$|e2e/installer/|docker/(installer|release)|scripts/((release-build|release-publish|installer-plant)\.sh$|release/)|LICENSE$)'
OWN_MACOS='_darwin(_test)?\.go$'
OWN_MACOS_INSTALLER='^(e2e/macos/|docker/macos-test-release\.Dockerfile|scripts/release/|LICENSE$)'

SUITES="GO DASH RUNTIME E2E BUNDLE INSTALLER MACOS MACOS_INSTALLER"
CLASSES="ENGINE BROWSER CP CP_GO OWN_RUNTIME OWN_E2E OWN_GO OWN_BUNDLE OWN_INSTALLER OWN_MACOS OWN_MACOS_INSTALLER"

# A regex bash cannot compile would match nothing: refuse it instead.
for v in CI_SELF SCRIPTS_CLAIMED HARNESS_ONLY RETRY_SWITCH INERT DASH_TEST_ONLY $SUITES $CLASSES; do
  rc=0
  [[ "" =~ ${!v} ]] || rc=$?
  [ "$rc" -le 1 ] || { echo "ci-paths: $v is not a valid regex" >&2; exit 2; }
done

declare -A hit=()
all=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [[ $f =~ $HARNESS_ONLY ]]; then
    hit[HARNESS]=1
    continue
  fi
  if [[ $f =~ $CI_SELF ]] && ! [[ $f =~ $SCRIPTS_CLAIMED ]]; then
    all=1
    continue
  fi
  if [[ $f == *.md ]]; then
    case "$f" in
      README.md | docs/protocol/*) hit[GO]=1 ;;
      THIRD_PARTY_NOTICES.md)
        hit[BUNDLE]=1 hit[OWN_BUNDLE]=1 hit[INSTALLER]=1 hit[OWN_INSTALLER]=1
        hit[MACOS_INSTALLER]=1 hit[OWN_MACOS_INSTALLER]=1
        ;;
    esac
    continue
  fi
  if [[ $f =~ $INERT ]]; then continue; fi
  if [[ $f =~ $DASH_TEST_ONLY ]]; then
    hit[DASH]=1
    continue
  fi
  if [[ $f =~ $RETRY_SWITCH ]]; then hit[RUNTIME]=1 hit[OWN_RUNTIME]=1 hit[E2E]=1 hit[OWN_E2E]=1 hit[HARNESS]=1; fi
  claimed=0
  for v in $SUITES; do
    if [[ $f =~ ${!v} ]]; then
      hit[$v]=1
      claimed=1
    fi
  done
  for v in $CLASSES; do
    if [[ $f =~ ${!v} ]]; then hit[$v]=1; fi
  done
  # Its test-only pattern is compared with DASH_TEST_ONLY by the harness tests.
  if [ "$f" = web/dashboard/scripts/check-rules.mjs ]; then hit[HARNESS]=1; fi
  # Read by no suite, and not known to be inert: run everything.
  if [ "$claimed" = 0 ]; then all=1; fi
done <<<"$files"

if [ "$all" = 1 ]; then
  everything
  exit 0
fi

h() { [ -n "${hit[$1]:-}" ]; }
tf() { if "$@"; then echo true; else echo false; fi; }
risky() { h ENGINE || h BROWSER; }
full_if_paths() { # <class: ENGINE or risky> <suite> <own paths>
  if [ "$1" = risky ]; then risky && h "$2" || h "$3"; else h "$1" && h "$2" || h "$3"; fi
}
# The fast tier asks for no full-tier suite: each key below is false there,
# and the gate-tier checks they would fold in come back.
full_if() { [ "$TIER" = queue ] && full_if_paths "$@"; }
go_full="$(tf full_if ENGINE GO OWN_GO)"
e2e_full="$(tf full_if risky E2E OWN_E2E)"
e2e_cp="$(tf h CP)"
if [ "$e2e_full" = true ]; then e2e_cp=true; fi
# The fast tier's e2e_cp is the Chromium shards alone: the smoke lane too.
smoke=false
if h E2E && { [ "$e2e_cp" = false ] || [ "$TIER" = fast ]; }; then smoke=true; fi
# The race pass is the queue's proof; a pull request does without it.
race_cp=false
if [ "$TIER" = queue ] && [ "$go_full" = false ] && h CP_GO; then race_cp=true; fi
# go_full's job runs every step of the gate's Go job (the harness tests
# too) and adds -race: running both builds and tests the module twice.
gate_go=false
if [ "$go_full" = false ] && h GO; then gate_go=true; fi
harness=false
if [ "$go_full" = false ] && { h GO || h HARNESS; }; then harness=true; fi

echo "go=$gate_go"
echo "go_race_cp=$race_cp"
echo "harness=$harness"
echo "dashboard=$(tf h DASH)"
echo "runtime=$(tf h RUNTIME)"
echo "e2e=$smoke"
echo "e2e_cp=$e2e_cp"
echo "risky=$(tf risky)"
echo "runtime_full=$(tf full_if risky RUNTIME OWN_RUNTIME)"
echo "e2e_full=$e2e_full"
echo "go_full=$go_full"
echo "bundle=$(tf full_if ENGINE BUNDLE OWN_BUNDLE)"
echo "installer=$(tf full_if ENGINE INSTALLER OWN_INSTALLER)"
echo "macos=$(tf full_if ENGINE MACOS OWN_MACOS)"
echo "macos_installer=$(tf full_if ENGINE MACOS_INSTALLER OWN_MACOS_INSTALLER)"
echo "full=false"
echo "burn_in=$burn_in"
echo "tier=$TIER"
echo "plan_ok=true"
