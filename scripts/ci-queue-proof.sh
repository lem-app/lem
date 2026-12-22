#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether the merge queue's gate.yml run of this commit of main proves every
# full-tier suite, by staging's rule (scripts/ci-reuse.sh --staging, for each
# suite ci-full-green.sh names): a release candidate's, and a commit that
# changes CI itself is proven too once every suite ran green on it.
# publish-main.yml runs it; staging deploys a commit it proves without
# waiting for main's own runs (deploy/bin/lem-green, lem_green_queue).
#
#   scripts/ci-queue-proof.sh <sha>   # REPO=<owner/name>, GH_TOKEN for gh
#
# Prints proven=true|false for $GITHUB_OUTPUT, and a reason= line a suite.
# Fails closed: any suite not proven, or any error, is proven=false; it
# exits 0 then too, so that the run's own conclusion never stands for it.

set -uo pipefail

SHA="${1:-}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
HERE="$(dirname "$0")"
REUSE="${REUSE:-$HERE/ci-reuse.sh}"
FULL_GREEN="${FULL_GREEN:-$HERE/ci-full-green.sh}"

if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "usage: REPO=<owner/name> scripts/ci-queue-proof.sh <40-hex sha>" >&2
  exit 2
fi

suites="$(bash "$FULL_GREEN" --candidate-suites | cut -d'|' -f2 | sort -u)" || suites=""
proven=true
[ -n "$suites" ] || { proven=false; echo "reason=ci-full-green.sh did not name every suite"; }
for s in $suites; do
  out="$(REPO="$REPO" bash "$REUSE" --staging "$s" "$SHA" 2>&1)" || out="proven=false"
  echo "reason=$s: $(sed -n 's/^reason=//p' <<<"$out" | head -1)"
  grep -qx 'proven=true' <<<"$out" || proven=false
done
echo "proven=$proven"
