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
# Harness tests, section 17: gate-yml.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 17. gate.yml: every pull_request event runs the whole gate (review pr-293)
# An edit or a label once ran a short path whose verdict was named apart,
# and the newest run on the head then held no `gate` (#290). Now no event
# has a path of its own: the guard fails on a job condition that is not the
# plan's, the event's action read anywhere, an `if:` on plan, a verdict
# under another name or skippable, a short exit in it, an event type
# dropped, or a concurrency group that is not one per pull request.
GY=.github/workflows/gate.yml
gate_yml_ok() {
  local y="$1" g
  grep -qx '    types: \[opened, synchronize, reopened, edited, labeled, unlabeled, ready_for_review\]' "$y" || return 1
  [ "$(grep -c '^    types:' "$y")" = 1 ] || return 1
  grep -qxF '  group: gate-${{ github.event.pull_request.number || github.ref }}' "$y" || return 1
  [ "$(grep -c '^  group:' "$y")" = 1 ] && grep -qx '  cancel-in-progress: true' "$y" || return 1
  ! grep -qE 'github\.event\.(action|label|changes|sender)|event\.action' "$y" || return 1
  # Every job's condition: the plan's word, or the verdict's always().
  ! grep -E '^    if:' "$y" | grep -vxE "    if: needs\.plan\.outputs\.[a-z0-9_]+ == 'true'|    if: always\(\)" | grep -q . || return 1
  [ "$(grep -cx '    if: always()' "$y")" = 1 ] || return 1
  sed -n '/^  plan:$/,/^    steps:$/p' "$y" | grep -q '^    if:' && return 1
  g="$(sed -n '/^  gate:$/,$p' "$y")"
  [ "$(sed -n 2,3p <<<"$g")" = "$(printf '    name: gate\n    if: always()')" ] || return 1
  ! grep -qE '^ {6,}if:|exit 0' <<<"$g"
}
check "gate.yml: every event runs the whole gate, one verdict named gate, one group per pull request" gate_yml_ok "$GY"
GP=/tmp/gy
mkdir -p "$GP"
plant() { sed "$2" "$GY" >"$GP/$1.yml"; cmp -s "$GY" "$GP/$1.yml" && return 1; ! gate_yml_ok "$GP/$1.yml"; }
check "SECURE: gate.yml guard: a label's short path on plan fails" plant plan_if "/^  plan:\$/a\\    if: github.event.action != 'labeled'"
check "SECURE: gate.yml guard: a job condition read from the event fails" plant job_if "s/^    if: needs.plan.outputs.go == 'true'/    if: needs.plan.outputs.go == 'true' \&\& github.event_name != 'x'/"
check "SECURE: gate.yml guard: the verdict named apart on an edit fails" plant name "s/^    name: gate\$/    name: \${{ github.event.action == 'edited' \&\& 'gate (edit)' || 'gate' }}/"
check "SECURE: gate.yml guard: the verdict renamed fails" plant rename 's/^    name: gate$/    name: verdict/'
check "SECURE: gate.yml guard: a skippable verdict (!cancelled(), a skipped check passes) fails" plant skip 's/^    if: always()$/    if: ${{ !cancelled() }}/'
check "SECURE: gate.yml guard: a verdict step with a condition fails" plant step_if '/^      - name: Every job the plan asked for passed/a\        if: github.event_name == '"'"'push'"'"''
check "SECURE: gate.yml guard: a short exit in the verdict fails" plant exit0 '/^          fail=0$/a\          [ -z "$SKIP" ] || exit 0'
check "SECURE: gate.yml guard: an event type dropped fails" plant types 's/edited, labeled, unlabeled, /labeled, /'
check "SECURE: gate.yml guard: a concurrency group per run fails" plant group 's/^  group: gate-\(.*\)}}$/  group: gate-\1}}-${{ github.run_id }}/'
check "SECURE: gate.yml guard: runs that do not cancel each other fail" plant cancel 's/^  cancel-in-progress: true$/  cancel-in-progress: false/'

