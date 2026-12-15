#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A build that fails is tried again, a bounded number of times, and nothing
# but the build is: a dropped connection while images are fetched must not
# cost the run, and a build that is wrong must still fail with its error.
br_fake() { # how many bakes fail
  fake_reset
  cat >"$FAKE/metadata" <<'EOF2'
{
  "dns": {
    "containerimage.config.digest": "sha256:cfg2",
    "containerimage.digest": "sha256:man2",
    "image.name": "docker.io/lem-e2e/dns:t"
  }
}
EOF2
  printf 'sha256:man2\n' >"$FAKE/digests"
  printf 'lem-e2e/dns:t sha256:man2\n' >"$FAKE/tagmap"
  echo "$1" >"$FAKE/bake_fails"
}
br_bakes() { grep -c '^buildx bake ' "$FAKE/calls" || true; }
br_build() { LEM_BUILD_ATTEMPTS=3 LEM_BUILD_BACKOFF=0 lem_compose_build docker compose -f x 2>"$FAKE/err"; }

br_fake 1
rec="$(br_build)" || rec="failed"
check "build retry: a build that fails once passes on the next attempt" \
  test "$rec|$(br_bakes)" = "lem-e2e/dns:t sha256:man2|2"
check "build retry: the failed attempt is said, with what it printed" \
  bash -c 'grep -q "failed to solve: failure 1" "$1" && grep -q "attempt 1 of 3 failed" "$1"' _ "$FAKE/err"

br_fake 9
rec="$(br_build)" && rec="passed:$rec"
check "build retry: a build that always fails fails, after three attempts" test "$rec|$(br_bakes)" = "|3"
check "build retry: the last attempt's error is shown" grep -q "failed to solve: failure 7" "$FAKE/err"

# The default: three attempts on a runner, one everywhere else, where the
# person at the keyboard sees the error at once.
br_tries() { # environment, then the count of failures before a success
  rm -f /tmp/br-n
  env -u LEM_BUILD_ATTEMPTS "${@:1:$#-1}" LEM_BUILD_BACKOFF=0 BR_FAILS="${!#}" bash -c '. scripts/lib/build.sh
    lem_build_retry bash -c "echo x >>/tmp/br-n; [ \$(wc -l </tmp/br-n) -gt \$BR_FAILS ]" 2>/dev/null'
  echo "$? $(wc -l </tmp/br-n | tr -d ' ')"
}
check "build retry: on a runner, three attempts" test "$(br_tries GITHUB_ACTIONS=true 9)" = "1 3"
check "build retry: on a runner, the third attempt may pass" test "$(br_tries GITHUB_ACTIONS=true 2)" = "0 3"
check "build retry: off a runner, one attempt" test "$(br_tries GITHUB_ACTIONS= 9)" = "1 1"
check "build retry: LEM_BUILD_ATTEMPTS sets the bound" test "$(br_tries GITHUB_ACTIONS= LEM_BUILD_ATTEMPTS=2 9)" = "1 2"
check "build retry: a bound that is no number is one attempt" test "$(br_tries GITHUB_ACTIONS=true LEM_BUILD_ATTEMPTS=x 9)" = "1 1"
check "build retry: the failing command's own status is returned" \
  bash -c '. scripts/lib/build.sh; LEM_BUILD_ATTEMPTS=2 LEM_BUILD_BACKOFF=0 lem_build_retry sh -c "exit 7" 2>/dev/null; [ $? = 7 ]'
# Only the bake is retried: no script wraps anything else, a test run least of all.
check "build retry: nothing but lib/build.sh's bake is retried" \
  test "$(grep -rl 'lem_build_retry' scripts .github/workflows --exclude-dir=test)|$(grep -c '^[^#]*lem_build_retry' scripts/lib/build.sh)" = "scripts/lib/build.sh|2"
check "build retry: the bake is retried" grep -q '^  if ! lem_build_retry docker buildx bake ' scripts/lib/build.sh
