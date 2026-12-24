#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Which checks a change needs, for gate.yml's plan job and scripts/gate.sh.
# Fails closed: a path no suite claims, or any change to CI itself, runs
# everything. In the queue tier a change to what gets an independent review
# runs everything too (QUEUE_FULL below): the full tier runs once, there.
#
#   scripts/ci-paths.sh                 # this checkout vs origin/main, untracked included
#   scripts/ci-paths.sh <base> <head>
#   scripts/ci-paths.sh --files <file>  # one path a line
#   CI_TIER=fast|queue CI_FULL=1 scripts/ci-paths.sh ...
#   scripts/ci-paths.sh --classify <file>  # "<class> <path>" for each path, one a line
#
# --classify sorts paths by what a failure there costs, for queue.sh:
# docs, tests, code, reviewed (an independent review's areas, QUEUE_FULL below),
# ci (.github/ or scripts/: ci-reuse.sh's test, which makes main run everything).
#
# Prints name=true|false lines for $GITHUB_OUTPUT and plan_ok=true last; the
# gate refuses a plan without it. The fast tier is a pull request's and never
# runs a full-tier suite. The queue tier, the default so a caller that names none
# gets more, adds the full-tier suites the paths reach.

set -euo pipefail
shopt -s inherit_errexit
# In UTF-8 no pattern's `.` takes a byte that is not of it.
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

KEYS="go go_race_cp harness dashboard lock_net runtime e2e e2e_cp risky runtime_full e2e_full go_full bundle installer macos macos_installer full"

TIER="${CI_TIER:-queue}"
case "$TIER" in fast | queue) ;; *) echo "ci-paths: CI_TIER is '$TIER', not fast or queue" >&2; exit 2 ;; esac
FULL_KEYS="runtime_full e2e_full go_full bundle installer macos macos_installer"

# In the queue e2e_cp holds the smoke lane and go_full holds go, the harness
# tests and the race pass, so those keys are false there.
everything() {
  local k
  for k in $KEYS; do
    if [ "$k" = lock_net ]; then
      echo "$k=$lock_net"
    elif { [ "$TIER" = queue ] && [[ " e2e harness go go_race_cp " == *" $k "* ]]; } ||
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

# What Lock does in the page, and what holds it there: scripts/faults.sh and scripts/lock-same.sh.
# Of the paths alone, also where everything else runs: no other change can turn them red.
LOCK_NET='^(web/dashboard/(src/(lock|components/lock)/|src/test-(lock[^/]*|still)\.tsx?$|src/machine/(link(\.test)?|operate)\.ts$|src/api/operations\.ts$|faults/|scripts/faults\.mjs$)|web/tests-runtime/tests/specs/lock-store\.spec\.ts$|protocol/vectors/lock-|internal/control/web/lem-protocol\.js$|scripts/(faults|lock-same)\.sh$)'
lock_net=false
lock_net_from() { # the paths, one a line
  if grep -E "$LOCK_NET" <<<"$1" >/dev/null; then lock_net=true; fi
}

# Keep in step with scripts/burn-in.sh.
BURN_IN_SPEC='^web/tests-runtime/tests/specs/.+\.spec\.ts$'
burn_in=false
burn_in_from() { # the paths, one a line
  local f
  [ "$TIER" = fast ] || [ "${CI_FULL:-}" = 1 ] || return 0
  while IFS= read -r f; do
    if [[ $f =~ $BURN_IN_SPEC ]] && [ -f "$f" ]; then burn_in=true; fi
  done <<<"$1"
}

# One a line, and as they are, where git would put some names in quotes: no
# pattern knows those. A line break in a name would make two of it.
changed() { git diff -z --name-only --no-renames "$@" | tr '\n\0' '?\n'; } # <base> [<head>]

classify=0
if [ "${1:-}" = --classify ]; then
  [ $# = 2 ] || { echo "usage: scripts/ci-paths.sh --classify <file>" >&2; exit 2; }
  classify=1
  files="$(cat "$2")"
elif [ "${CI_FULL:-}" = 1 ]; then
  # An assignment, so a failed listing fails the plan (inherit_errexit).
  case "${1:-}" in
    --files) files="$(cat "$2")" ;;
    "") files="" ;;
    *) files="$(changed "$1" "$2")" ;;
  esac
  burn_in_from "$files"
  lock_net_from "$files"
  everything
  exit 0
fi

if [ "$classify" = 1 ]; then
  :
elif [ "${1:-}" = --files ]; then
  files="$(cat "$2")"
elif [ $# -ge 2 ]; then
  files="$(changed "$1" "$2")"
else
  base="$(git merge-base origin/main HEAD)"
  files="$(
    changed "$base"
    git ls-files -z --others --exclude-standard | tr '\n\0' '?\n'
  )"
fi
[ "$classify" = 1 ] || { burn_in_from "$files"; lock_net_from "$files"; }

CI_SELF='^(\.github/|scripts/|docker/harness-test\.Dockerfile)'
SCRIPTS_CLAIMED='^scripts/((release-build|release-publish|installer-plant)\.sh$|release/)'
HARNESS_ONLY='^(scripts/check-[^/]+\.sh$|scripts/hooks/|\.claude/)'
# What carries LEM_RETRIED_PASS into the browser suites and reads it there;
# section 28 of the harness tests checks these files.
RETRY_SWITCH='^(web/tests-runtime/compose\.yaml|e2e/compose\.yaml|(web/tests-runtime|e2e)/tests/(lib/retry-reporter|playwright\.config)\.ts|web/tests-runtime/tests/meta/)'
# Markdown is inert but where the loop below names it.
INERT='(^|/)\.gitignore$|^docs/assets/'
# A flaky test comes out of the blocking pass by this list alone, and with no
# suite to wait for: scripts/check-quarantine.sh, which every change runs, is
# what holds it.
QUARANTINE='^quarantine\.json$'

# The dashboard's tests reach no build: check-rules.mjs (testonly) refuses an
# import of one from any other file. Keep in step with its TEST_ONLY.
DASH_TEST_ONLY='^web/dashboard/src/(([^/]+/)*[^/]+\.test\.tsx?|test-[^/]+\.tsx?)$'

GO='^(e2e|web/tests-runtime)/.*\.go$|^(go\.(mod|sum)$|cmd/|internal/|protocol/|install\.sh$|lem-release\.pub$|scripts/|deploy/bin/|docker/go\.Dockerfile)'
# The runtime and e2e suites' code too: only the dashboard check runs
# check-rules, which refuses their import of a dashboard test.
DASH='^(web/dashboard/|internal/control/web/|internal/protocol/wire/schema\.json$|protocol/|(web/tests-runtime|e2e)/.*\.(ts|tsx|js|jsx|mjs|cjs)$)'
RUNTIME='^(go\.(mod|sum)$|internal/|web/dashboard/|web/tests-runtime/)'
E2E='^(go\.(mod|sum)$|cmd/|internal/|protocol/|web/dashboard/|e2e/|deploy/coturn/|deploy/pins\.env$)'
BUNDLE='^(go\.(mod|sum)$|cmd/|internal/|protocol/|web/dashboard/|deploy/|e2e/(images|probe|userd|testapp|termload|config)/|scripts/release/|install\.sh$|LICENSE$)'
INSTALLER='^(go\.(mod|sum)$|cmd/|internal/|install\.sh$|lem-release\.pub$|LICENSE$|docker/(installer|release)|e2e/installer/|scripts/((release-build|release-publish|installer-plant)\.sh$|release/))'
MACOS='_darwin(_test)?\.go$|^(cmd/lem/|internal/agentsetup/|internal/engine/resources/|internal/engine/streamtype/|internal/install/|internal/release/|go\.(mod|sum)$)'
MACOS_INSTALLER='^(install\.sh$|cmd/lem/|internal/install/|internal/release/|internal/units/|scripts/release/|e2e/macos/|e2e/installer/fixture/|docker/macos-test-release\.Dockerfile|go\.(mod|sum)$|LICENSE$)'

ENGINE='^(go\.(mod|sum)$|cmd/lem/|internal/agent(plugin|setup)/|internal/engine/|internal/units/|internal/protocol/|protocol/|install\.sh$|internal/install/|internal/release/)'
BROWSER='^(internal/control/web/|internal/cp/serve/|web/dashboard/(package\.json|pnpm-lock\.yaml|[^/]+\.html|vite[^/]*\.config\.ts|term-page\.ts)$|web/dashboard/src/(main|App)\.tsx$|web/dashboard/src/(runtime|tab|session|lock|components/(own-tab|workspace|shell|dialogs|lock))/|web/dashboard/src/components/pages/HomePage\.tsx$|web/dashboard/src/lib/(viewport|own-tab|root-lock|open-resource)\.ts$|web/dashboard/src/(index|theme)\.css$)'
CP='^(internal/cp/|cmd/lem-control/|internal/control/web/|web/dashboard/src/(components/sharing|admin|tab)/|web/dashboard/admin\.html$|web/dashboard/vite\.admin\.config\.ts$)'
CP_GO='^(internal/cp/|cmd/lem-control/)'

OWN_RUNTIME='^web/tests-runtime/'
OWN_E2E='^(e2e/(compose\.yaml|config|fakeoidc|images|probe|testapp|tests|userd)(/|$)|e2e/known-failing\.txt$|deploy/coturn/|deploy/pins\.env$)'
OWN_GO='^docker/go\.Dockerfile$'
OWN_BUNDLE='^(deploy/|scripts/release/|LICENSE$)'
OWN_INSTALLER='^(install\.sh$|lem-release\.pub$|e2e/installer/|docker/(installer|release)|scripts/((release-build|release-publish|installer-plant)\.sh$|release/)|LICENSE$)'
OWN_MACOS='_darwin(_test)?\.go$'
OWN_MACOS_INSTALLER='^(e2e/macos/|docker/macos-test-release\.Dockerfile|scripts/release/|LICENSE$)'

# What gets an independent review, and so the whole full tier in the queue:
#   the wire format   internal/protocol/, protocol/ (and ENGINE)
#   permits, sign-in  the control plane whole: internal/cp/, cmd/lem-control/, and what
#                     deploys it (deploy/control/, deploy/nginx/, deploy/bin/), so that a
#                     new package there is covered; only its admin pages, test helpers
#                     and test identity provider (QUEUE_FULL_EXCEPT) keep the path rules
#   frame isolation   BROWSER
#   the engine        ENGINE
#   CI                CI_SELF (everything on every tier)
#   releases          install.sh, lem-release.pub, internal/release/, internal/install/,
#                     internal/units/, scripts/release/, the release scripts,
#                     docker/installer* and docker/release*, e2e/installer/, e2e/macos/
# Layout, copy and documents keep the path rules.
QUEUE_FULL='^(internal/protocol/|protocol/|internal/cp/|cmd/lem-control/|deploy/(control|nginx|bin)/|install\.sh$|lem-release\.pub$|internal/(release|install|units)/|scripts/release/|scripts/(release-build|release-publish|installer-plant)\.sh$|docker/(installer|release|macos-test-release)|e2e/(installer|macos)/)'

SUITES="GO DASH RUNTIME E2E BUNDLE INSTALLER MACOS MACOS_INSTALLER"
QUEUE_FULL_EXCEPT='^internal/cp/(adminweb|cptest|oidctest)/'
CLASSES="ENGINE BROWSER CP CP_GO OWN_RUNTIME OWN_E2E OWN_GO OWN_BUNDLE OWN_INSTALLER OWN_MACOS OWN_MACOS_INSTALLER"

for v in CI_SELF SCRIPTS_CLAIMED HARNESS_ONLY RETRY_SWITCH INERT QUARANTINE DASH_TEST_ONLY LOCK_NET QUEUE_FULL QUEUE_FULL_EXCEPT $SUITES $CLASSES; do
  rc=0
  [[ "" =~ ${!v} ]] || rc=$?
  [ "$rc" -le 1 ] || { echo "ci-paths: $v is not a valid regex" >&2; exit 2; }
done

# Keep CI_PUSH in step with ci-reuse.sh's check:not-ci.
CI_PUSH='^(\.github|scripts)/'
TESTS='_test\.go$|^(web/tests-runtime/tests|e2e/tests)/'
if [ "$classify" = 1 ]; then
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if [[ $f =~ $CI_PUSH ]]; then c=ci
    elif [[ $f =~ $CI_SELF || $f =~ $HARNESS_ONLY || $f =~ $ENGINE || $f =~ $BROWSER ]] ||
      { [[ $f =~ $QUEUE_FULL ]] && ! [[ $f =~ $QUEUE_FULL_EXCEPT ]]; }; then c=reviewed
    elif [[ $f == *.md || $f =~ $INERT ]]; then c=docs
    elif [[ $f =~ $TESTS || $f =~ $DASH_TEST_ONLY || $f =~ $QUARANTINE ]]; then c=tests
    else c=code
    fi
    printf '%s %s\n' "$c" "$f"
  done <<<"$files"
  exit 0
fi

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
  if [[ $f =~ $INERT || $f =~ $QUARANTINE ]]; then continue; fi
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
  if [[ $f =~ $QUEUE_FULL ]] && ! [[ $f =~ $QUEUE_FULL_EXCEPT ]]; then hit[QUEUE_FULL]=1; fi
  # The harness tests compare its test-only pattern with DASH_TEST_ONLY.
  if [ "$f" = web/dashboard/scripts/check-rules.mjs ]; then hit[HARNESS]=1; fi
  # The harness tests hold what E2E_FULL enlarges to e2e.yml's full-size job,
  # and installer-plant.sh's plants to the code they change.
  if [[ $f =~ ^e2e/(tests/specs/|tests/lib/|installer/(cases|entry)\.sh$|.*\.go$) ]]; then hit[HARNESS]=1; fi
  # The harness tests read these for a limit on core files.
  if [[ $f =~ ^deploy/test/(world|peers)\.yaml$ ]]; then hit[HARNESS]=1; fi
  if [ "$claimed" = 0 ]; then all=1; fi
done <<<"$files"

if [ "$all" = 1 ]; then
  everything
  exit 0
fi
if [ "$TIER" = queue ] && { [ -n "${hit[QUEUE_FULL]:-}" ] || [ -n "${hit[ENGINE]:-}" ] || [ -n "${hit[BROWSER]:-}" ]; }; then
  everything
  exit 0
fi

h() { [ -n "${hit[$1]:-}" ]; }
tf() { if "$@"; then echo true; else echo false; fi; }
risky() { h ENGINE || h BROWSER; }
full_if_paths() { # <class: ENGINE or risky> <suite> <own paths>
  if [ "$1" = risky ]; then risky && h "$2" || h "$3"; else h "$1" && h "$2" || h "$3"; fi
}
full_if() { [ "$TIER" = queue ] && full_if_paths "$@"; }
go_full="$(tf full_if ENGINE GO OWN_GO)"
e2e_full="$(tf full_if risky E2E OWN_E2E)"
e2e_cp="$(tf h CP)"
if [ "$e2e_full" = true ]; then e2e_cp=true; fi
smoke=false
if h E2E && { [ "$e2e_cp" = false ] || [ "$TIER" = fast ]; }; then smoke=true; fi
race_cp=false
if [ "$TIER" = queue ] && [ "$go_full" = false ] && h CP_GO; then race_cp=true; fi
# go_full's job runs the gate's Go job with -race added: both would test twice.
gate_go=false
if [ "$go_full" = false ] && h GO; then gate_go=true; fi
harness=false
if [ "$go_full" = false ] && { h GO || h HARNESS; }; then harness=true; fi

echo "go=$gate_go"
echo "go_race_cp=$race_cp"
echo "harness=$harness"
echo "dashboard=$(tf h DASH)"
echo "lock_net=$lock_net"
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
