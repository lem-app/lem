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
# Harness tests, section 18: gate-quick.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 18. scripts/gate.sh --quick: the runtime specs a change reaches -----------
# A planted tree: specs, the libs they import (one through another), and
# dashboard files, in the repository gate.sh runs in.
QS=web/tests-runtime/tests/specs QL=web/tests-runtime/tests/lib
mkdir -p "$QS" "$QL" web/dashboard/src/tab web/dashboard/src/lib web/dashboard/src/components/sharing \
  web/dashboard/src/components/own-tab
printf "import { x } from './rt.ts';\n" >"$QL/tab-shell.ts"
printf "export const x = 1;\n" >"$QL/rt.ts"
printf "export const y = 1;\n" >"$QL/touch.ts"
for s in own-tab-shell-bar own-tab-shell-copy screens-tab-bar; do printf "import { x } from '../lib/tab-shell.ts';\n" >"$QS/$s.spec.ts"; done
for s in keybar guest-phone view own-tab; do printf "import { x } from '../lib/rt.ts';\n" >"$QS/$s.spec.ts"; done
printf "import { y } from '../lib/touch.ts';\n" >>"$QS/keybar.spec.ts"
touch web/dashboard/src/tab/TabApp.tsx web/dashboard/src/tab/TabApp.test.tsx web/dashboard/src/lib/utils.ts \
  web/dashboard/src/components/sharing/Presence.tsx web/dashboard/src/components/own-tab/OwnTab.tsx
QF=/tmp/qf
quick() { # the paths; prints the plan's lines
  printf '%s\n' "$@" >"$QF"
  bash scripts/gate.sh --quick --dry-run --files "$QF"
}
qhas() { # a line, then paths: the plan for them has that line
  local l="$1" out
  shift
  out="$(quick "$@")"
  grep -qxF -- "$l" <<<"$out"
}
OTS="specs/own-tab-shell-bar.spec.ts specs/own-tab-shell-copy.spec.ts"
check "gate --quick: a tab bar change: dev.sh on it" qhas '==> quick: dev.sh on 1 file(s)' web/dashboard/src/tab/TabApp.tsx
check "gate --quick: a tab bar change: rt-box on the own-tab-shell specs alone" \
  qhas "==> quick: rt-box on $OTS" web/dashboard/src/tab/TabApp.tsx
check "gate --quick: an unmapped dashboard path: every spec a box can run" \
  qhas '==> quick: rt-box on every spec a box can run (for web/dashboard/src/lib/utils.ts)' web/dashboard/src/lib/utils.ts
check "gate --quick: an unmapped path wins over a mapped one" \
  qhas '==> quick: rt-box on every spec a box can run (for web/dashboard/src/lib/utils.ts)' web/dashboard/src/tab/TabApp.tsx web/dashboard/src/lib/utils.ts
check "gate --quick: a dashboard path outside src (the build): every spec" \
  qhas '==> quick: rt-box on every spec a box can run (for web/dashboard/vite.config.ts)' web/dashboard/vite.config.ts
check "gate --quick: the frame runtime: every spec" \
  qhas '==> quick: rt-box on every spec a box can run (for internal/control/web/term.js)' internal/control/web/term.js
check "gate --quick: the fakes: every spec" \
  qhas '==> quick: rt-box on every spec a box can run (for web/tests-runtime/fakecp/server.mjs)' web/tests-runtime/fakecp/server.mjs
out="$(quick web/dashboard/src/tab/TabApp.test.tsx)"
check "gate --quick: a dashboard test alone: dev.sh" grep -qx '==> quick: dev.sh on 1 file(s)' <<<"$out"
check "gate --quick: a dashboard test alone: no rt-box" not grep -q rt-box <<<"$out"
check "gate --quick: a spec changed: that spec" qhas '==> quick: rt-box on specs/keybar.spec.ts' "$QS/keybar.spec.ts"
check "gate --quick: a deleted spec: nothing" qhas '==> quick: no dashboard or runtime path changed' "$QS/gone.spec.ts"
check "gate --quick: a lib changed: the specs that import it" qhas '==> quick: rt-box on specs/keybar.spec.ts' "$QL/touch.ts"
check "gate --quick: a lib imported through another lib: its specs too" \
  qhas "==> quick: rt-box on specs/guest-phone.spec.ts specs/keybar.spec.ts specs/own-tab-shell-bar.spec.ts specs/own-tab-shell-copy.spec.ts specs/own-tab.spec.ts specs/screens-tab-bar.spec.ts specs/view.spec.ts" "$QL/rt.ts"
check "gate --quick: tab-shell.ts: its specs and no other" \
  qhas "==> quick: rt-box on $OTS specs/screens-tab-bar.spec.ts" "$QL/tab-shell.ts"
check "gate --quick: the sharing components: their specs" \
  qhas "==> quick: rt-box on specs/guest-phone.spec.ts $OTS specs/view.spec.ts" web/dashboard/src/components/sharing/Presence.tsx
check "gate --quick: Go and docs: left to gate.sh, each named" \
  test "$(quick internal/cp/a.go docs/x.md | grep -c '^==> quick leaves to scripts/gate.sh: ')" = 2
check "gate --quick: a mapped path: its spec" qhas '==> quick: rt-box on specs/own-tab.spec.ts' web/dashboard/src/components/own-tab/OwnTab.tsx
rm "$QS/own-tab.spec.ts"
check "gate --quick: a mapped path whose specs are gone: every spec, not none" \
  qhas '==> quick: rt-box on every spec a box can run (for web/dashboard/src/components/own-tab/OwnTab.tsx)' web/dashboard/src/components/own-tab/OwnTab.tsx
# Run (not dry): the box check gets the specs, the dev check the files.
GQ=/tmp/gq
mkdir -p "$GQ"
cat >"$GQ/check" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$GATE_QUICK_SPECS" >"/tmp/gq/specs-$1"
printf '%s\n' "$GATE_QUICK_DEV" >"/tmp/gq/dev-$1"
EOF
chmod +x "$GQ/check"
printf '%s\n' web/dashboard/src/tab/TabApp.tsx >"$QF"
GATE_TEST_CHECK="$GQ/check" GATE_LOGS="$GQ/logs" bash scripts/gate.sh --quick --files "$QF" >"$GQ/out" 2>&1
check "gate --quick: two checks, dev and box" test -f "$GQ/specs-box" -a -f "$GQ/dev-dev"
check "gate --quick: the box check gets the specs" test "$(paste -sd' ' "$GQ/specs-box" 2>/dev/null)" = "$OTS"
check "gate --quick: the dev check gets the files" grep -qx web/dashboard/src/tab/TabApp.tsx "$GQ/dev-dev"
rm -rf web/tests-runtime web/dashboard

