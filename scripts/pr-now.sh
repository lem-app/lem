#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A pull request as it is now, for gate.yml's plan: its title checked
# (scripts/check-pr-title.sh), its base, and whether it is a draft, printed as
# draft=true or draft=false. An edit starts no Gate run, so the event's copy can
# be stale: "Re-run all jobs" keeps the first event but runs the plan again, and
# this reads GitHub then.
#
#   GH_TOKEN=... REPO=<owner/name> PR=<number> EVENT_BASE=<the event's base branch> scripts/pr-now.sh
#
# A base changed since the event fails the run: its merge commit is on the
# old base. GitHub can create a run after a retarget with the old base still
# in its event, and the merge queue (scripts/queue-entries.sh) would take that
# run as newer than the change; red here, it cannot be queued. Fails when
# GitHub cannot be read, after three tries (scripts/lib/gh-retry.sh).

set -euo pipefail

[[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "pr-now: REPO is '${REPO:-}'" >&2; exit 2; }
[[ "${PR:-}" =~ ^[0-9]+$ ]] || { echo "pr-now: PR is '${PR:-}'" >&2; exit 2; }
[ -n "${EVENT_BASE:-}" ] || { echo "pr-now: no EVENT_BASE" >&2; exit 2; }

# shellcheck source=lib/gh-retry.sh
. "$(dirname "$0")/lib/gh-retry.sh"
out="$(gh_retry gh api "repos/$REPO/pulls/$PR" --jq '.base.ref, .title, .draft')" ||
  { echo "pr-now: pull request $PR could not be read" >&2; exit 1; }
mapfile -t now <<<"$out"
[ "${#now[@]}" = 3 ] && [[ "${now[2]}" =~ ^(true|false)$ ]] || { echo "pr-now: an answer of another shape" >&2; exit 1; }
base="${now[0]}" title="${now[1]}"
"$(dirname "$0")/check-pr-title.sh" "$title" >&2
if [ "$base" != "$EVENT_BASE" ]; then
  echo "pr-now: the base changed since this run began: it tests the merge into $EVENT_BASE, and the base is now $base. Push, or close and reopen the pull request, for a run on $base." >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=The base changed since this run began::it tests the merge into $EVENT_BASE; push, or close and reopen the pull request, for a run on $base" >&2
  exit 1
fi
echo "draft=${now[2]}"
