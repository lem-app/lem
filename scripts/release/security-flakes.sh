#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# No stable release while a security test that passed only on its retry has its
# issue open: the control it guards may be the part that is not certain.
#
#   REPO=<owner/name> GH_TOKEN=... scripts/release/security-flakes.sh vX.Y.Z    # release-check.yml
#
# A candidate passes: it is what the cause is looked for in. Any open issue
# with the label counts, whoever gave it. What cannot be read refuses.

set -euo pipefail

tag="${1:-}"
[[ "${REPO:-}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "security-flakes: REPO is '${REPO:-}', not owner/name" >&2; exit 2; }
if [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-rc\.[1-9][0-9]*$ ]]; then
  echo "security-flakes: $tag is a release candidate: nothing to check"
  exit 0
fi
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "security-flakes: not a release tag: $tag" >&2; exit 2; }
open="$(gh api --paginate "repos/$REPO/issues?state=open&labels=security-flake&per_page=100" --jq '.[] | "  \(.html_url) \(.title)"')" ||
  { echo "security-flakes: cannot list the open issues labelled security-flake (gh api): refusing" >&2; exit 1; }
[ -n "$open" ] || { echo "security-flakes: no security test has an open flake"; exit 0; }
{
  echo "security-flakes: $tag is refused: these security tests passed only on their retry, and nobody has closed them:"
  echo "$open"
  echo "security-flakes: find each one's cause. In the test: fix it, close the issue saying so, and re-run this job. In the product: fix it and ship the fix in a new candidate."
} >&2
exit 1
