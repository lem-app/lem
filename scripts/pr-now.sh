#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A pull request as it is now, for gate.yml's plan: `full_label=true|false`
# for $GITHUB_OUTPUT, and its title checked (scripts/check-pr-title.sh). A
# label or an edit starts no Gate run, so the event's copy can be stale: "Re-run
# all jobs" keeps the first event but runs the plan again, and this reads
# GitHub then. (A re-run of failed jobs keeps a green plan as it was.)
#
# The label asks for the full tier on one commit: it counts in a run started
# again (ATTEMPT above 1), never in a push's own. Left on, it would otherwise
# spend the tier on every push, most of them soon replaced.
#
#   GH_TOKEN=... REPO=<owner/name> PR=<number> EVENT_BASE=<the event's base branch> ATTEMPT=<the run's attempt> scripts/pr-now.sh
#
# A base changed since the event fails the run: its merge commit is on the
# old base. GitHub can create a run after a retarget with the old base still
# in its event, and the merge queue (scripts/queue-entries.sh) would take that
# run as newer than the change; red here, it cannot be queued. Fails when
# GitHub cannot be read, after three tries (scripts/lib/gh-retry.sh). Only the
# output lines go to stdout.

set -euo pipefail

[[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "pr-now: REPO is '${REPO:-}'" >&2; exit 2; }
[[ "${PR:-}" =~ ^[0-9]+$ ]] || { echo "pr-now: PR is '${PR:-}'" >&2; exit 2; }
[[ "${ATTEMPT:-}" =~ ^[1-9][0-9]*$ ]] || { echo "pr-now: ATTEMPT is '${ATTEMPT:-}'" >&2; exit 2; }
[ -n "${EVENT_BASE:-}" ] || { echo "pr-now: no EVENT_BASE" >&2; exit 2; }

# shellcheck source=lib/gh-retry.sh
. "$(dirname "$0")/lib/gh-retry.sh"
out="$(gh_retry gh api "repos/$REPO/pulls/$PR" --jq '.base.ref, ([.labels[].name] | index("full-ci") != null), .title')" ||
  { echo "pr-now: pull request $PR could not be read" >&2; exit 1; }
mapfile -t now <<<"$out"
[ "${#now[@]}" = 3 ] || { echo "pr-now: an answer of another shape" >&2; exit 1; }
base="${now[0]}" full="${now[1]}" title="${now[2]}"
case "$full" in true | false) ;; *) echo "pr-now: an answer of another shape" >&2; exit 1 ;; esac
"$(dirname "$0")/check-pr-title.sh" "$title" >&2
if [ "$base" != "$EVENT_BASE" ]; then
  echo "pr-now: the base changed since this run began: it tests the merge into $EVENT_BASE, and the base is now $base. Push, or close and reopen the pull request, for a run on $base." >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=The base changed since this run began::it tests the merge into $EVENT_BASE; push, or close and reopen the pull request, for a run on $base" >&2
  exit 1
fi
if [ "$full" = true ] && [ "$ATTEMPT" = 1 ]; then
  full=false
  echo "pr-now: full-ci is on: \"Re-run all jobs\" runs the full tier on this commit" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::notice title=full-ci is on::\"Re-run all jobs\" runs the full tier on this commit" >&2
fi
echo "full_label=$full"
