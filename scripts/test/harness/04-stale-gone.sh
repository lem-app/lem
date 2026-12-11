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
# ---------------------------------------------------------------------------
# Harness tests, section 4: stale-gone.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 4. --stale picks only checkouts shown to be gone -----------------------
fake_reset
cat >"$FAKE/images" <<EOF
sha256:a1|$G/parent/wt|lem-e2e/control:dev-a1
sha256:a2|$G/nogit|lem-e2e/control:dev-a2
sha256:a3|$G/withgit|lem-e2e/control:dev-a3
sha256:a4|$G/locked/wt|lem-e2e/control:dev-a4
sha256:a5|$G/no-such-parent/wt|lem-e2e/control:dev-a5
EOF
printf 'sha256:a1\nsha256:a2\nsha256:a3\nsha256:a4\nsha256:a5\n' >"$FAKE/image_ids"
out="$(clean --stale --dry-run)"
tags="$(sed -n '/^image tags/,/^untagged/p' <<<"$out")"
if grep -q 'dev-a1' <<<"$tags" && grep -q 'dev-a2' <<<"$tags" && ! grep -q 'dev-a[345]' <<<"$tags" &&
  grep -A3 'cannot tell' <<<"$out" | grep -q "$G/locked/wt" && grep -A3 'cannot tell' <<<"$out" | grep -q "$G/no-such-parent/wt"; then
  ok "stale: picks the gone checkouts only, and lists those it cannot tell about"
else
  bad "stale: picks the gone checkouts only, and lists those it cannot tell about"
  echo "$out" >&2
fi
chmod 700 "$G/locked" "$G/pathlocked"

