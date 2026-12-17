#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The title is the merge commit's message on main: one that tells GitHub to
# skip CI starts none of main's runs while the queue's run of it stands.
declare -F not >/dev/null || not() { ! "$@"; }
title_ok() { bash scripts/check-pr-title.sh "$1" >/dev/null 2>&1; }
for t in "ci: a change [skip ci]" "ci: [ci skip] a change" "engine: a change [no ci]" "docs: a change [skip actions]" "docs: a change [actions skip]" "docs: a change [Skip CI]" "docs: a change [SKIP-CI]" "docs: a change [skip  ci]" "docs: a change skip-checks: true" "docs: a change Skip-Checks:true"; do
  check "check-pr-title: \"$t\" (skips main's CI) is refused" not title_ok "$t"
done
check "check-pr-title: \"docs: skip the ci section\" (no directive) passes" title_ok "docs: skip the ci section"
check "check-pr-title: a title of any other wording passes" title_ok "Lem's own terminal renderer, off by default"
