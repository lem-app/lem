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
if bash scripts/test/staging-test.sh; then ok "staging and promotion scripts"; else bad "staging and promotion scripts"; fi
