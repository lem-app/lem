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
# Harness tests, section 20: staging.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 20. staging and promotion: lem-staging-pull, lem-promote, lem-deploy.sh, lem-green
# (Kept last: a section added before it renumbers this line only.)
# Their own fakes, PATH and fixture repository (scripts/test/staging-test.sh).
# lem-green's table is ci-full-green.sh's (release-check), the suite column
# included: a workflow marked - there is never counted skipped by staging.
green_tables_match() { diff <(bash "$1" want) <(bash scripts/ci-full-green.sh --want) >/dev/null; }
check "lem-green: its workflows, suites and jobs are release-check's (scripts/ci-full-green.sh --want)" \
  green_tables_match deploy/bin/lem-green
LG="$(mktemp -d)"
sed 's/^e2e\.yml|-|/e2e.yml|e2e|/' deploy/bin/lem-green >"$LG/suite"
check "lem-green: e2e.yml made reusable in lem-green alone fails the table check" not green_tables_match "$LG/suite"
sed 's/;go (tmux 3\.2a)$//' deploy/bin/lem-green >"$LG/job"
check "lem-green: a job dropped from lem-green alone fails the table check" not green_tables_match "$LG/job"
rm -rf "$LG"
# Every lane of e2e.yml's matrix is a job of the table (e2e (<lanes>)), so a
# lane renamed or dropped there is caught by the per-job check too.
e2e_lanes_listed() {
  local want lanes lane ok=0
  want="$(bash scripts/ci-full-green.sh --want | awk -F'|' '$1 == "e2e.yml" { print $3 }')"
  lanes="$(awk '/^        lanes:$/ { on = 1; next } on && /^ *#/ { next } on && /^          - "/ { sub(/^          - "/, ""); sub(/"$/, ""); print; next } on { exit }' .github/workflows/e2e.yml)"
  # A matrix this cannot read fails, never passes empty.
  [ -n "$lanes" ] && [ -n "$want" ] || { echo "no lanes or no e2e.yml jobs read" >&2; return 1; }
  while IFS= read -r lane; do
    [[ ";$want;" == *";e2e ($lane);"* ]] || { echo "e2e.yml lane $lane is not in the green table" >&2; ok=1; }
  done <<<"$lanes"
  return "$ok"
}
check "lem-green: every lane of e2e.yml's matrix is a job of the green table" e2e_lanes_listed
# lem-green counts a skipped job of a reusable workflow, whatever skipped
# it: so the only thing that may skip one is reuse.yml's verdict. In each
# workflow of lem-green's table, read job by job (the
# job-level `needs:`, `if:` and `uses:`): a reusable one (suite not -) has
# its reuse job (push only, reuse.yml, its own suite) and every other job
# exactly the reuse condition on `needs: reuse`, or, chained, exactly
# success of one such job; a `-` one has no job condition at all. The
# suite's verdict job alone runs always() (its needs: section 29).
REUSE_IF="\${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}"
wf_jobs() { # FILE: id, needs, number of if lines, if, uses (0x1f between: not whitespace, so an empty field stays), a job a line
  awk 'function out() {if (id != "") print id "\037" nd "\037" n "\037" cond "\037" us}
    /^jobs:$/ {j = 1; next}
    j && /^[^ #]/ {out(); id = ""; j = 0}
    j && /^  [A-Za-z0-9_-]+:$/ {out(); id = substr($0, 3, length($0) - 3); nd = ""; n = 0; cond = ""; us = ""; next}
    j && id != "" && /^    needs:/ {nd = substr($0, 12)}
    j && id != "" && /^    if:/ {n++; cond = substr($0, 9)}
    j && id != "" && /^    uses:/ {us = substr($0, 11)}
    END {out()}' "$1"
}
skip_only_by_reuse() { # the workflows directory
  local d="$1" wf suite jobs f id nd n cond us direct
  while IFS='|' read -r wf suite jobs; do
    f="$d/$wf"
    [ -f "$f" ] && [ -n "$(wf_jobs "$f")" ] || return 1
    if [ "$suite" = - ]; then
      while IFS=$'\037' read -r id nd n cond us; do
        [ "$n" = 0 ] || { [ "$id" = verdict ] && [ "$n" = 1 ] && [ "$cond" = "always()" ]; } || return 1
      done < <(wf_jobs "$f")
      continue
    fi
    direct=" "
    while IFS=$'\037' read -r id nd n cond us; do
      [ "$id" != reuse ] && [ "$nd" = reuse ] && [ "$n" = 1 ] && [ "$cond" = "$REUSE_IF" ] && direct="$direct$id "
    done < <(wf_jobs "$f")
    [ "$direct" != " " ] || return 1
    while IFS=$'\037' read -r id nd n cond us; do
      [ "$n" = 1 ] || return 1
      if [ "$id" = verdict ]; then
        [ "$cond" = "always()" ] || return 1
      elif [ "$id" = reuse ]; then
        [ "$cond" = "github.event_name == 'push'" ] && [ "$us" = ./.github/workflows/reuse.yml ] && [ -z "$nd" ] || return 1
        awk '/^  reuse:$/ {p = 1; next} p && /^  [^ ]/ {p = 0} p' "$f" | grep -qx "      suite: $suite" || return 1
      elif [ "$nd" = reuse ]; then
        [ "$cond" = "$REUSE_IF" ] || return 1
      else
        [[ "$direct" == *" $nd "* ]] && [ "$cond" = "\${{ !cancelled() && needs.$nd.result == 'success' }}" ] || return 1
      fi
    done < <(wf_jobs "$f")
  done < <(bash deploy/bin/lem-green want)
}
check "lem-green: in its workflows only reuse.yml's verdict can skip a job" skip_only_by_reuse .github/workflows
SK=/tmp/skip-guard
skip_plant() { # file, sed expression: the guard passes the copy, and fails once it is planted
  rm -rf "$SK" && cp -r .github/workflows "$SK"
  skip_only_by_reuse "$SK" || return 1
  sed -i "$2" "$SK/$1"
  ! cmp -s ".github/workflows/$1" "$SK/$1" && ! skip_only_by_reuse "$SK"
}
check "skip guard: \`if: false\` on macos.yml's job fails" \
  skip_plant macos.yml "s/^    if: \${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}\$/    if: false/"
check "skip guard: an added \`&& vars.X == 'true'\` on installer.yml's job fails" \
  skip_plant installer.yml "0,/^    if: \${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}\$/s//    if: \${{ !cancelled() \&\& needs.reuse.outputs.proven != 'true' \&\& vars.X == 'true' }}/"
check "skip guard: the condition removed from go.yml's \`go (tmux 3.8)\` fails" \
  skip_plant go.yml '/^  go-tmux:$/,/^    if:/{/^    if:/d}'
check "skip guard: a second job condition in bundle.yml fails" \
  skip_plant bundle.yml "/^    if: \${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}\$/a\\    if: false"
check "skip guard: \`if: false\` before the reuse condition of go.yml's \`go (tmux 3.8)\` fails" \
  skip_plant go.yml '/^  go-tmux:$/,/^    if:/{/^    if:/s/^/    if: false\n/}'
check "skip guard: a chained job in macos-installer.yml on an added condition fails" \
  skip_plant macos-installer.yml "0,/needs.release.result == 'success' }}\$/s//needs.release.result == 'success' \&\& vars.X == 'true' }}/"
check "skip guard: a reuse job asking for another suite (go.yml) fails" \
  skip_plant go.yml 's/^      suite: go$/      suite: bundle/'
check "skip guard: a job condition in dashboard.yml (suite -) fails" \
  skip_plant dashboard.yml "/^    name: dashboard\$/a\\    if: github.ref == 'refs/heads/main'"
check "skip guard: \`if: false\` on e2e.yml's job (suite -) fails" \
  skip_plant e2e.yml '/^    name: e2e (/a\    if: false'
check "skip guard: the verdict job in go.yml on another condition fails" \
  skip_plant go.yml 's/^    if: always()$/    if: ${{ !cancelled() }}/'
check "skip guard: the verdict job in e2e.yml (suite -) on another condition fails" \
  skip_plant e2e.yml 's/^    if: always()$/    if: false/'
rm -rf "$SK"
if bash scripts/test/staging-test.sh; then ok "staging and promotion scripts"; else bad "staging and promotion scripts"; fi
