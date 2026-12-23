#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# lem-staging-pull, lem-promote and lem-deploy.sh have their own fakes and
# fixture in scripts/test/staging-test.sh.
# lem-green's table is ci-full-green.sh's, the suite column included: a
# workflow marked - there is never counted skipped by staging.
green_tables_match() { diff <(bash "$1" want) <(bash scripts/ci-full-green.sh --want) >/dev/null; }
check "lem-green: its workflows, suites and jobs are release-check's (scripts/ci-full-green.sh --want)" \
  green_tables_match deploy/bin/lem-green
LG="$(mktemp -d)"
sed 's/^e2e\.yml|e2e|/e2e.yml|-|/' deploy/bin/lem-green >"$LG/suite"
check "lem-green: e2e.yml made never-reused in lem-green alone fails the table check" not green_tables_match "$LG/suite"
sed 's/^go\.yml|go|go verdict$/go.yml|go|go/' deploy/bin/lem-green >"$LG/job"
check "lem-green: a job changed in lem-green alone fails the table check" not green_tables_match "$LG/job"
rm -rf "$LG"
# lem-green counts a skipped job of a reusable workflow, whatever skipped
# it: so the only thing that may skip one is reuse.yml's verdict. In each
# workflow of lem-green's table, read job by job (the
# job-level `needs:`, `if:` and `uses:`): a reusable one (suite not -) has
# its reuse job (push only, reuse.yml, its own suite) and every other job
# exactly the reuse condition on `needs: reuse`, or, chained, exactly
# success of one such job; a `-` one has no job condition at all. The
# suite's verdict job alone runs whatever its needs did (section 29). e2e.yml's
# full-size job is skipped only outside main's own runs.
VERDICT_IF="\${{ !cancelled() && !inputs.called }}"
E2E_FULL_IF="\${{ !cancelled() && github.event_name != 'pull_request' && github.event_name != 'merge_group' }}"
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
        [ "$n" = 0 ] || { [ "$id" = verdict ] && [ "$n" = 1 ] && [ "$cond" = "$VERDICT_IF" ]; } || return 1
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
        [ "$cond" = "$VERDICT_IF" ] || return 1
      elif [ "$wf" = e2e.yml ] && [ "$id" = e2e-full ]; then
        [ "$nd" = reuse ] && [ "$cond" = "$E2E_FULL_IF" ] || return 1
      elif [ "$id" = reuse ]; then
        [ "$cond" = "github.event_name == 'push'" ] && [ "$us" = ./.github/workflows/reuse.yml ] && [ -z "$nd" ] || return 1
        awk '/^  reuse:$/ {p = 1; next} p && /^  [^ ]/ {p = 0} p' "$f" | grep -x "      suite: $suite" >/dev/null || return 1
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
check "skip guard: the condition removed from go.yml's \`go (harness tests)\` fails" \
  skip_plant go.yml '/^  go-harness:$/,/^    if:/{/^    if:/d}'
check "skip guard: a second job condition in bundle.yml fails" \
  skip_plant bundle.yml "/^    if: \${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}\$/a\\    if: false"
check "skip guard: \`if: false\` before the reuse condition of go.yml's \`go (harness tests)\` fails" \
  skip_plant go.yml '/^  go-harness:$/,/^    if:/{/^    if:/s/^/    if: false\n/}'
check "skip guard: a chained job in macos-installer.yml on an added condition fails" \
  skip_plant macos-installer.yml "0,/needs.release.result == 'success' }}\$/s//needs.release.result == 'success' \&\& vars.X == 'true' }}/"
check "skip guard: a reuse job asking for another suite (go.yml) fails" \
  skip_plant go.yml 's/^      suite: go$/      suite: bundle/'
check "skip guard: a job condition in dashboard.yml (suite -) fails" \
  skip_plant dashboard.yml "/^    name: dashboard\$/a\\    if: github.ref == 'refs/heads/main'"
check "skip guard: \`if: false\` on dashboard.yml's job (suite -) fails" \
  skip_plant dashboard.yml '/^    name: dashboard$/a\    if: false'
check "skip guard: the verdict job in go.yml on another condition fails" \
  skip_plant go.yml 's/^    if: ${{ !cancelled() && !inputs.called }}$/    if: ${{ success() }}/'
check "skip guard: the verdict job in e2e.yml on another condition fails" \
  skip_plant e2e.yml 's/^    if: ${{ !cancelled() && !inputs.called }}$/    if: false/'
check "skip guard: e2e.yml's full-size job skipped on main's push too fails" \
  skip_plant e2e.yml "s/^    if: \${{ !cancelled() \&\& github.event_name != 'pull_request' \&\& github.event_name != 'merge_group' }}\$/    if: \${{ !cancelled() \&\& github.event_name != 'push' }}/"
check "skip guard: \`if: false\` on e2e.yml's lanes (reused) fails" \
  skip_plant e2e.yml "s/^    if: \${{ !cancelled() \&\& needs.reuse.outputs.proven != 'true' }}\$/    if: false/"
rm -rf "$SK"
if bash scripts/test/staging-test.sh; then ok "staging and promotion scripts"; else bad "staging and promotion scripts"; fi
