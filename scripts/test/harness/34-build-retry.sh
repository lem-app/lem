#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A build that the network or the daemon failed is tried again, a bounded number
# of times, and nothing else is: a dropped connection while images are fetched
# must not cost the run, and a build that is wrong fails at once, with its error.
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
  bash -c 'grep -q "failure 1" "$1" && grep -q "attempt 1 of 3 failed (exit 1): infrastructure, image registry" "$1"' _ "$FAKE/err"

br_fake 9
rec="$(br_build)" && rec="passed:$rec"
check "build retry: a build that always fails fails, after three attempts" test "$rec|$(br_bakes)" = "|3"
check "build retry: the last attempt's error is shown" grep -q "failure 7" "$FAKE/err"

# The default: three attempts on a runner, one everywhere else, where the
# person at the keyboard sees the error at once.
br_tries() { # environment, then the count of failures before a success
  rm -f /tmp/br-n
  env -u LEM_BUILD_ATTEMPTS LEM_RETRIED_PASS=strict "${@:1:$#-1}" LEM_BUILD_BACKOFF=0 BR_FAILS="${!#}" bash -c '. scripts/lib/build.sh
    lem_build_retry bash -c "echo x >>/tmp/br-n; [ \$(wc -l </tmp/br-n) -gt \$BR_FAILS ] || { echo \"\${BR_SAYS:-toomanyrequests: slow down}\" >&2; exit 1; }" 2>/dev/null'
  echo "$? $(wc -l </tmp/br-n | tr -d ' ')"
}
check "build retry: on a runner, three attempts" test "$(br_tries GITHUB_ACTIONS=true 9)" = "1 3"
check "build retry: on a runner, the third attempt may pass" test "$(br_tries GITHUB_ACTIONS=true 2)" = "0 3"
mkdir -p /tmp/br-slow && printf '#!/bin/sh\nsleep 0.3\nexec %s "$@"\n' "$(command -v tee)" >/tmp/br-slow/tee && chmod +x /tmp/br-slow/tee
check "build retry: what it said is read to its end before it is judged" test "$(br_tries GITHUB_ACTIONS=true PATH="/tmp/br-slow:$PATH" 2)" = "0 3"
rm -rf /tmp/br-slow
check "build retry: in a job without the switch, one attempt" test "$(br_tries GITHUB_ACTIONS=true LEM_RETRIED_PASS= 9)" = "1 1"
check "build retry: off a runner, one attempt" test "$(br_tries GITHUB_ACTIONS= 9)" = "1 1"
check "build retry: LEM_BUILD_ATTEMPTS sets the bound" test "$(br_tries GITHUB_ACTIONS= LEM_BUILD_ATTEMPTS=2 9)" = "1 2"
check "build retry: a bound that is no number is one attempt" test "$(br_tries GITHUB_ACTIONS=true LEM_BUILD_ATTEMPTS=x 9)" = "1 1"
check "build retry: the failing command's own status is returned" \
  bash -c '. scripts/lib/build.sh; LEM_BUILD_ATTEMPTS=2 LEM_BUILD_BACKOFF=0 lem_build_retry sh -c "echo toomanyrequests: x >&2; exit 7" 2>/dev/null; [ $? = 7 ]'
check "build retry: the bake is retried" grep -q '^  if ! lem_build_retry docker buildx bake ' scripts/lib/build.sh

# br_bare FILE...: the lines that build or pull with no retry, as a command,
# not in a comment or a message. Two need none: a prebuilt stage that cannot be
# pulled is built, and the clean script's test kills its build on purpose.
br_bare() {
  grep -HnE '^[^#]*docker (buildx (build|bake)|build|pull) ' "$@" |
    grep -vE 'lem_build_retry docker |(echo|say|printf) ' |
    grep -vF -e 'docker pull -q "$LEM_DEPS_REPO@$digest"' \
      -e 'scripts/e2e-clean-test.sh:'"$(grep -n -- '--no-cache' scripts/e2e-clean-test.sh | cut -d: -f1):"
}
# Every script a workflow names, the library they build with and the workflows
# themselves, but for a release's own: those build and verify as they always did.
mapfile -t br_ci < <({
  # A script a message names is not one the workflow runs.
  grep -hvE '^ +echo "' .github/workflows/*.yml | grep -oE 'scripts/[a-z0-9-]+\.sh'
  echo scripts/lib/build.sh
  ls .github/workflows/*.yml
} | sort -u | grep -vE '/release-(build|publish)\.sh$|/release-(check|verify)\.yml$')
check "build retry: the scripts CI runs are found" \
  bash -c 'for s in go harness installer release bundle; do [[ " $* " == *" scripts/$s-test.sh "* ]] || exit 1; done' _ "${br_ci[@]}"
br_found="$(br_bare "${br_ci[@]}")"
[ -z "$br_found" ] || printf '%s\n' "$br_found" >&2
check "build retry: everything CI builds or pulls is retried" test -z "$br_found"
printf '%s\n' '  docker buildx build --load .' 'x="$(docker build -q .)"' 'for i in $l; do docker pull -q "$i"; done' \
  '# docker build .' 'lem_build_retry docker buildx build .' >/tmp/br-plant.sh
check "build retry: a build or pull added without the retry is found" test "$(br_bare /tmp/br-plant.sh | cut -d: -f2 | xargs)" = "1 2 3"
# A test that passes on its second run is not a pass.
check "build retry: nothing but a build, a pull or a push is retried" \
  test -z "$(grep -nE '^[^#]*lem_build_retry' "${br_ci[@]}" | grep -vE 'lem_build_retry (docker (buildx (build|bake)|pull|push) |release_image )|:lem_build_retry\(\) \{$')"

br_harness() { # how many builds fail; prints the status, the builds and the runs
  fake_reset
  echo 'Driver: docker' >"$FAKE/driver"
  echo "$1" >"$FAKE/build_fails"
  env -u LEM_BUILDER -u LEM_BUILD_ATTEMPTS LEM_RETRIED_PASS=strict GITHUB_ACTIONS=true LEM_BUILD_BACKOFF=0 bash scripts/harness-test.sh 12- >/dev/null 2>"$FAKE/err"
  echo "$? $(grep -c '^buildx build ' "$FAKE/calls") $(grep -c '^run ' "$FAKE/calls")"
}
check "build retry: harness-test.sh survives a first build that fails on a runner" test "$(br_harness 1)" = "0 2 1"
check "build retry: harness-test.sh fails after three, and runs nothing" test "$(br_harness 9)" = "1 3 0"
