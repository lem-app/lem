#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether a test, named as a retried-tests record names it, guards a security
# control: its pass on retry then holds back a stable release
# (scripts/flake-issues.sh, scripts/release/security-flakes.sh). A browser
# test says so itself with the tag @security, which its record carries; this
# is for the rest, and for a browser test not tagged.
#
#   scripts/security-test.sh "internal/cp/auth › TestX"    # exits 0 if it does, 1 if not
#   scripts/security-test.sh --packages                    # the Go packages all of whose tests do
#
# Where the name leaves doubt it does: that costs a look at one issue.

set -euo pipefail

PACKAGES="internal/protocol/lock
internal/engine/gate
internal/engine/enroll
internal/engine/tlstrust
internal/engine/resources/internal/hostuser
internal/engine/resources/internal/peer
internal/cp/auth
internal/cp/authz
internal/cp/entitlements
internal/cp/ratelimit
internal/cp/sealed
internal/cp/signing
internal/cp/token
internal/release"
WORDS='(^|[^A-Za-z])[Ll]ock|[a-z0-9]Lock|[Ss]ign-?[Oo]ut|[Ss]igns? out|[Ss]igned out|[Hh]ostile|[Rr]evok|[Gg]uest|[Ss]har(e|ing)|[Ss]ealed|[Ss]omeone else|[Vv]iew[- ]only|[Ff]orge|[Tt]amper|[Ss]ignature|[Uu]nauthori|[Ss]andbox|CSP|CSRF'
NOT='Web Locks|Escape locked|[Ss]croll lock'

[ $# = 1 ] || { echo "usage: $0 <test> | --packages" >&2; exit 2; }
if [ "$1" = --packages ]; then
  echo "$PACKAGES"
  exit 0
fi
grep -qxF -- "${1%% › *}" <<<"$PACKAGES" || sed -E "s/$NOT//g" <<<"$1" | grep -E -- "$WORDS" >/dev/null
