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
# Harness tests, section 24: the mutation lists fit the code.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 24. check-mutations.sh: a stale entry fails, an empty list never passes ---------------
M=/tmp/ht/mutations
mut_plant() { # a tree whose every entry fits
  rm -rf "$M"
  mkdir -p "$M/web/dashboard/src" "$M/web/tests-runtime/fakecp" "$M/web/tests-runtime/tests/specs" "$M/internal/control/web"
  printf 'export function gate(ok: boolean) {\n  if (ok) {\n    run();\n  }\n}\n' >"$M/web/dashboard/src/gate.ts"
  printf "it('[secure] the gate holds', () => {});\n" >"$M/web/dashboard/src/gate.test.ts"
  printf "it('the plain one', () => {});\n" >"$M/web/dashboard/src/plain.test.ts"
  cat >"$M/web/dashboard/mutations.json" <<'EOF'
{
  "gate-open": {
    "control": "the gate opens only when ok",
    "file": "src/gate.ts",
    "tests": ["src/gate.test.ts", "src/plain.test.ts"],
    "edits": [
      { "find": "  if (ok) {", "replace": "  if (true) {" },
      { "find": "if (true) {\n    run();", "replace": "if (true) {\n    run(); run();" }
    ]
  }
}
EOF
  printf 'if (event.origin !== ORIGIN) return;\nhandle(event);\nhandle(event);\n' >"$M/internal/control/web/frame.js"
  printf "test('[secure] O-99: a message from another origin isn\\\\'t taken', async () => {\n  expect(n, \`\${SECURE} taken\`).toBe(0);\n});\n" \
    >"$M/web/tests-runtime/tests/specs/frame.spec.ts"
  cat >"$M/web/tests-runtime/fakecp/mutations.json" <<'EOF'
{
  "frame-origin": {
    "control": "the frame takes a message only from its origin",
    "spec": "O-99: a message from another origin isn't taken",
    "target": "runtime:frame.js",
    "edits": [
      { "find": "if (event.origin !== ORIGIN) return;", "replace": "" },
      { "find": "handle(event);", "replace": "", "count": 2 }
    ]
  },
  "frame-built": {
    "control": "the built dashboard's (checked by the fake CP as it starts)",
    "spec": "O-99|another origin",
    "target": "dashboard",
    "edits": [{ "find": "text only the build has", "replace": "" }]
  }
}
EOF
}
mut() { (cd /tmp && PATH=/usr/bin:/bin bash "$REPO/scripts/check-mutations.sh" "$M") 2>&1; }
# The check fails, and its message names $1 (the entry) and $2 (the file or the reason).
mut_fails() {
  local out rc
  out="$(mut)"
  rc=$?
  [ "$rc" != 0 ] && grep -qF "\"$1\"" <<<"$out" && grep -qF -- "$2" <<<"$out"
}
export M REPO
export -f mut mut_fails
mut_set() { # file, then a jq filter to apply to it
  local f="$M/$1" t
  t="$(jq "$2" "$f")" && printf '%s\n' "$t" >"$f"
}

mut_plant
check "mutation lists: every entry fits, passes" mut
check "mutation lists: says how many entries it checked" bash -c 'mut | grep -q "ok, 1 dashboard and 2 runtime entries"'

mut_plant
sed -i 's/  if (ok) {/  if (ok \&\& ready) {/' "$M/web/dashboard/src/gate.ts"
check "SECURE: mutation lists: the dashboard's code changed under an entry (its find gone) fails, naming the entry, the file and the runner" \
  bash -c 'mut_fails gate-open "src/gate.ts" && mut | grep -qF "scripts/dashboard-mutations.sh gate-open"'

mut_plant
printf '  if (ok) {\n' >>"$M/web/dashboard/src/gate.ts"
check "SECURE: mutation lists: a find that now matches twice fails (the runner would remove half)" mut_fails gate-open "occurs 2 times"

mut_plant
sed -i 's/    run();/    go();/' "$M/web/dashboard/src/gate.ts"
check "mutation lists: a later edit checked on the text the earlier ones leave, as the runner applies them" mut_fails gate-open "edit 2's find"

mut_plant
rm "$M/web/dashboard/src/gate.test.ts"
check "mutation lists: a test file gone fails" mut_fails gate-open "src/gate.test.ts is not there"

mut_plant
printf "it('the gate holds', () => {});\n" >"$M/web/dashboard/src/gate.test.ts"
check "SECURE: mutation lists: test files with no [secure] test (never seen killed) fail" mut_fails gate-open "has a [secure] test"

mut_plant
mut_set web/dashboard/mutations.json '."gate-open".file = "src/gone.ts"'
check "mutation lists: a file under mutation gone fails" mut_fails gate-open "src/gone.ts is not there"

mut_plant
sed -i 's/ORIGIN) return;/ORIGIN \&\& !trusted) return;/' "$M/internal/control/web/frame.js"
check "SECURE: mutation lists: the runtime's code changed under an entry fails, naming the entry, the file and the runner" \
  bash -c 'mut_fails frame-origin "internal/control/web/frame.js" && mut | grep -qF "scripts/runtime-mutations.sh frame-origin"'

mut_plant
printf 'handle(event);\n' >>"$M/internal/control/web/frame.js"
check "SECURE: mutation lists: a runtime find matching other than its count fails" mut_fails frame-origin "occurs 3 times in internal/control/web/frame.js, not 2"

mut_plant
sed -i "s/isn\\\\'t taken/is dropped/" "$M/web/tests-runtime/tests/specs/frame.spec.ts"
check "SECURE: mutation lists: a spec title renamed (the entry's -g names no test) fails" mut_fails frame-origin "names no test"

mut_plant
mut_set web/tests-runtime/fakecp/mutations.json '."frame-built".spec = "O-99|a title no spec has"'
check "mutation lists: each |-alternative of a spec must name a test" mut_fails frame-built "a title no spec has"

mut_plant
sed -i 's/\${SECURE} //' "$M/web/tests-runtime/tests/specs/frame.spec.ts"
sed -i 's/\[secure\] //' "$M/web/tests-runtime/tests/specs/frame.spec.ts"
check "mutation lists: a spec in no file with the entry's marker fails" mut_fails frame-origin "no file with a [secure] test"

mut_plant
mut_set web/tests-runtime/fakecp/mutations.json 'del(."frame-built".spec)'
check "SECURE: mutation lists: an entry without a spec (an empty -g runs everything) fails" mut_fails frame-built 'no "spec"'

mut_plant
mut_set web/tests-runtime/fakecp/mutations.json '."frame-built".target = "runtime"'
check "mutation lists: a target the fake CP does not serve fails" mut_fails frame-built "does not serve"

mut_plant
echo '{}' >"$M/web/dashboard/mutations.json"
check "SECURE: mutation lists: an empty list fails, never a pass over nothing" mut_fails '*' "non-empty"

mut_plant
rm "$M/web/tests-runtime/fakecp/mutations.json"
check "SECURE: mutation lists: a list missing fails" mut_fails '*' "missing or unreadable"

mut_plant
chmod 000 "$M/web/dashboard/mutations.json"
check "SECURE: mutation lists: a list unreadable fails" mut_fails '*' "missing or unreadable"
chmod 644 "$M/web/dashboard/mutations.json"

mut_plant
printf '{ "gate-open": ' >"$M/web/dashboard/mutations.json"
check "SECURE: mutation lists: a list that is not JSON fails" mut_fails '*' "non-empty JSON object"

mut_plant
rm "$M/web/tests-runtime/tests/specs/frame.spec.ts"
check "mutation lists: no spec files at all fails" mut_fails '*' "no spec files"
