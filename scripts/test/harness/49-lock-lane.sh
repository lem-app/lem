#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A machine under Lock refuses the browsers of every other spec, so the lock
# specs run in the lock lane alone and no other spec runs there. The
# projects' patterns are mostly unanchored: a lock-sharing.spec.ts would run
# in the chromium lane too.
declare -F not >/dev/null || not() { ! "$@"; }
LL=/tmp/lock-lane
LL_SRC=/work/e2e-src
rm -rf "$LL" && mkdir -p "$LL"

ll_projects() { # playwright.config.ts: "<project> <pattern>" for each, one a line; fails on a project it cannot read
  local t
  t="$(tr '\n' ' ' <"$1" | grep -oE "name: '[a-z]+',[^']*testMatch: /[^ ]+\\$/," | sed -E "s#^name: '([a-z]+)',.*testMatch: /(.+)/,\$#\1 \2#; s#\\\\/#/#g")"
  [ -n "$t" ] && [ "$(wc -l <<<"$t")" = "$(grep -c 'testMatch:' "$1")" ] || { echo "a project's testMatch not read" >&2; return 1; }
  printf '%s\n' "$t"
}
ll_apart() { # playwright.config.ts, specs dir
  local ps f p re n=0 lock hit
  ps="$(ll_projects "$1")" || return 1
  for f in "$2"/*.spec.ts; do
    f="${f##*/}" lock=0
    [[ $f != lock* ]] || { lock=1 n=$((n + 1)); }
    while read -r p re; do
      hit=0
      # Playwright matches the whole path.
      ! grep -qP -- "$re" <<<"/e2e/tests/specs/$f" || hit=1
      if [ "$p" = lock ]; then
        [ "$hit" = "$lock" ] || { echo "$f: in the lock lane: $hit" >&2; return 1; }
      elif [ "$lock" = 1 ] && [ "$hit" = 1 ]; then
        echo "$f runs in the $p lane too" >&2
        return 1
      fi
    done <<<"$ps"
  done
  [ "$n" -gt 0 ] && grep -q '^lock ' <<<"$ps"
}
check "lock lane: the lock specs run there alone, and no other spec does" ll_apart "$LL_SRC/tests/playwright.config.ts" "$LL_SRC/tests/specs"
ll_copy() { rm -rf "$LL/c" && mkdir -p "$LL/c" && cp -r "$LL_SRC/tests/specs" "$LL_SRC/tests/playwright.config.ts" "$LL/c/"; }
ll_bad() { ! ll_apart "$LL/c/playwright.config.ts" "$LL/c/specs" 2>/dev/null; }
ll_copy
check "lock lane guard: the copy passes" not ll_bad
: >"$LL/c/specs/lock-sharing.spec.ts"
check "lock lane guard: a lock spec that the chromium lane runs too fails" ll_bad
ll_copy
sed -i "s#lock-\[a-z\]+#(lock-[a-z]+|cut)#" "$LL/c/playwright.config.ts"
check "lock lane guard: another lane's spec in the lock lane fails" bash -c '! cmp -s "$1" "$2"' _ "$LL/c/playwright.config.ts" "$LL_SRC/tests/playwright.config.ts"
check "... refused" ll_bad
ll_copy
: >"$LL/c/specs/locked.spec.ts"
check "lock lane guard: a lock spec that no lane runs fails" ll_bad

# Its control plane is the other lanes' with the switch that offers Lock, and
# no other lane has that.
ll_config() { # config dir
  [ "$(jq -S 'del(.lock)' "$1/control-lock.json")" = "$(jq -S . "$1/control.json")" ] && jq -e '.lock == {"enabled": true}' "$1/control-lock.json" >/dev/null &&
    [ "$(grep -l '"lock"' "$1"/*.json)" = "$1/control-lock.json" ]
}
check "lock lane: its control plane is configured as the others', but offers Lock" ll_config "$LL_SRC/config"
mkdir -p "$LL/cfg" && cp "$LL_SRC"/config/*.json "$LL/cfg/"
sed -i 's/"20GB"/"21GB"/' "$LL/cfg/control.json"
check "lock lane guard: control.json changed without the lock lane's fails" not ll_config "$LL/cfg"

# What a spec may ask of a machine's lock, it may ask in the lock lane alone.
ll_asked() { # e2e.sh, lane, action: what the harness answers, its docker compose a stand-in that writes what it is told
  rm -f "$LL/ran"
  bash -c '
    E2E_LANE="$2" RUNNER=r LL="$4" n=0
    say() { :; }
    docker() { [ -e "$LL/up" ] && echo true || echo false; }
    sleep() { :; }
    timeout() { shift; "$@"; }
    compose() {
      case "$*" in
        *" ls "*|*"ls *.req"*) echo 1.req ;;
        *" cat "*) echo "$ACTION" ;;
        *"/logs/ctl/"*) echo "$8" >"$LL/answer"; rm -f "$LL/up" ;;
        *) echo "$*" >>"$LL/ran" ;;
      esac
    }
    ACTION="$3" COMPOSE=(compose)
    eval "$(sed -n "/^serve_requests() {\$/,/^}\$/p" "$1")"
    : >"$LL/up"
    serve_requests' _ "$1" "$2" "$3" "$LL"
  cat "$LL/answer"
}
ll_says() { local want="$1"; shift; [ "$(ll_asked scripts/e2e.sh "$@")" = "$want" ]; }
check "lock lane: lem lock off asked for there runs in that machine's engine container" ll_says ok lock "lock-off b"
check "... as lem's own command" grep -qx 'exec -T b-engine lock-cli.sh lock-off' "$LL/ran"
check "lock lane: asked for in another lane, it is refused" ll_says failed chromium "lock-off b"
check "... and nothing ran" test ! -e "$LL/ran"
check "lock lane: the machines are handed to another account there" ll_says ok lock "reenrol all"
check "... each emptied, then started again" bash -c '[ "$(grep -c "^exec -T [abc]-engine sh -c rm -rf " "$1")" = 3 ] && [ "$(tail -n 1 "$1")" = "restart a-engine b-engine c-engine" ]' _ "$LL/ran"
check "lock lane: in another lane nobody takes the machines" ll_says failed chromium "reenrol all"
check "... and nothing ran" test ! -e "$LL/ran"
check "lock lane: Lock is no longer offered once a test asks for that" ll_says ok lock "offer-lock false"
check "... by a control plane that read its config anew, and listens" bash -c '[ "$(sed -n 2p "$1")" = "restart control" ] && sed -n 3p "$1" | grep -q "^exec -T control .*/proc/net/tcp /proc/net/tcp6"' _ "$LL/ran"
check "lock lane: in another lane what is offered stays" ll_says failed chromium "offer-lock false"
check "... and nothing ran" test ! -e "$LL/ran"
check "lock lane: a machine there is not is refused" ll_says "refused: not on the list" lock "lock-off d"

# The lane is green only when every one of its tests ran and passed.
eval "$(sed -n '/^LOCK_TESTS=/p; /^lock_lane_ok() {$/,/^}$/p' scripts/e2e.sh)"
ll_results() { # [one journey's status] [one base test's status] [journeys]: Playwright's JSON report
  jq -n --arg s "${1:-passed}" --arg b "${2:-passed}" --argjson n "${3:-$((LOCK_TESTS - 5))}" '
    def t(f; s): {title: "t", file: f, tests: [{projectName: "lock", results: [{status: s}]}]};
    {suites: [
      {specs: [t("lock-base.spec.ts"; $b), (range(4) | t("lock-base.spec.ts"; "passed"))]},
      {specs: [], suites: [{specs: [t("lock-journeys.spec.ts"; $s), (range($n - 1) | t("lock-journeys.spec.ts"; "passed"))]}]}]}' >"$LL/results.json"
}
ll_lane() { rm -f "$LL/sum"; GITHUB_STEP_SUMMARY="$LL/sum" lock_lane_ok "$LL/results.json" "${@:--}" >/dev/null 2>&1; }
say() { :; }
ll_results
check "lock lane: every test passed: green" ll_lane
check "... and the job summary has it in one line" bash -c '[ "$(cat "$1")" = "- lock lane: $2 of $2 tests passed" ]' _ "$LL/sum" "$LOCK_TESTS"
ll_results failed
check "lock lane: a test that failed: red" not ll_lane
ll_results passed passed "$((LOCK_TESTS - 6))"
check "lock lane: a test fewer than there are: red" not ll_lane
rm -f "$LL/results.json"
check "lock lane: no browser tests at all: red" not ll_lane
echo '{"suites": []}' >"$LL/results.json"
check "lock lane: a report of none: red" not ll_lane
ll_results skipped
check "lock lane: a skipped journey: red" not ll_lane
ll_results passed skipped
check "lock lane: a skipped base test: red" not ll_lane
# A shard: its own tests alone, of a list that holds them all.
ll_results
{
  echo 'Listing tests:'
  for n in 1 2 3 4 5; do echo "  [lock] › lock-base.spec.ts:$n:1 › t"; done
  for ((n = 1; n <= LOCK_TESTS - 5; n++)); do echo "  [lock] › lock-journeys.spec.ts:$n:3 › t"; done
} >"$LL/list"
check "lock lane: a shard that ran what it was dealt: green" ll_lane "$LL/list" specs/lock-base.spec.ts specs/lock-journeys.spec.ts
check "lock lane: a shard that ran more or less than it was dealt: red" not ll_lane "$LL/list" specs/lock-base.spec.ts specs/lock-journeys.spec.ts:1
sed -i '$d' "$LL/list"
check "lock lane: a list with a test fewer: red" not ll_lane "$LL/list" specs/lock-base.spec.ts specs/lock-journeys.spec.ts
check "lock lane: its script asks at the end, whatever the phases were" bash -c '
  t="$(sed -n "/^for ph in \$PHASES; do\$/,\$p" "$1" | sed "1,/^done\$/d")"
  grep -qF "lock_lane_ok \"\$OUT/playwright-browsers/results.json\"" <<<"$t"' _ scripts/e2e.sh

# Each journey signs in as an account of its own, and a retry as another.
ll_owners() { # e2e.sh, specs dir, playwright.config.ts
  local own have tries n
  own="$(grep -lE '^ +const who: Person = `owner-' "$2"/lock-*.spec.ts)" && have="$(sed -nE 's/^LOCK_OWNERS=([0-9]+)$/\1/p' "$1")" &&
    tries="$(sed -nE 's/^  retries: process\.env\.CI \? ([0-9]+) : [0-9]+,$/\1/p' "$3")" && [ -n "$have" ] && [ -n "$tries" ] ||
    { echo "LOCK_OWNERS, the retries or the journeys' accounts cannot be read" >&2; return 1; }
  # shellcheck disable=SC2086 # file names
  ! grep -nE '(^|[^.a-zA-Z])test\(`[^`]*\$\{' $own >&2 || { echo "a journey made in a loop cannot be counted: write each out" >&2; return 1; }
  # shellcheck disable=SC2086
  n="$(cat $own | grep -cE '^ *test\(')"
  [ "$n" -gt 0 ] && [ "$have" -ge $((n * (tries + 1))) ] ||
    { echo "$n journeys, each tried up to $((tries + 1)) times, take $((n * (tries + 1))) accounts, and there are $have: raise LOCK_OWNERS in scripts/e2e.sh" >&2; return 1; }
}
check "lock lane: there is an account for every try of every journey" ll_owners scripts/e2e.sh "$LL_SRC/tests/specs" "$LL_SRC/tests/playwright.config.ts"
ll_short() { ! ll_owners scripts/e2e.sh "$LL/c/specs" "$LL/c/playwright.config.ts" 2>"$LL/said" && grep -q "$1" "$LL/said"; }
ll_copy
echo "test('one more', async ({ seat }) => {});" >>"$LL/c/specs/lock-journeys.spec.ts"
check "lock lane guard: a journey added without accounts for it fails, and it says what to raise" ll_short "take 42 accounts, and there are 40: raise LOCK_OWNERS"
ll_copy
sed -i 's/process.env.CI ? 1 : 0/process.env.CI ? 2 : 0/' "$LL/c/playwright.config.ts"
check "lock lane guard: ... so does another try of each" ll_short "take 60 accounts"
ll_copy
echo 'for (const x of [1, 2]) test(`journey ${x}`, async ({ seat }) => {});' >>"$LL/c/specs/lock-journeys.spec.ts"
check "lock lane guard: ... and journeys nobody can count" ll_short "made in a loop"

# Each journey enrolls the machines anew, from the addresses its part has for them.
ll_parts() { # e2e.yml, specs dir, enroll.go
  local parts limit n each
  parts="$(sed -nE 's#^          - "lock:[0-9]+/([0-9]+)"$#\1#p' "$1" | sort -u)"
  limit="$(sed -nE 's/^\tStartsPerNetPerHour += ([0-9]+)$/\1/p' "$3")"
  [[ $parts =~ ^[0-9]+$ && $limit =~ ^[0-9]+$ ]] || { echo "the lock lane's parts or StartsPerNetPerHour cannot be read" >&2; return 1; }
  # shellcheck disable=SC2046 # file names
  n="$(cat $(grep -lE '^ +const who: Person = `owner-' "$2"/lock-*.spec.ts) | grep -cE '^ *test\(')"
  each=$(((n + parts - 1) / parts))
  # The lane's own enrollment first, and two journeys tried again.
  [ "$n" -gt 0 ] && [ $((each + 3)) -le "$limit" ] ||
    { echo "$n journeys in $parts parts are $each a part: with its own enrollment and two more tries, $((each + 3)) of the $limit an hour that the control plane takes from one address: add a part in e2e.yml, ci-reuse.sh and gate.sh" >&2; return 1; }
}
check "lock lane: no part enrolls more often than the control plane lets it" ll_parts .github/workflows/e2e.yml "$LL_SRC/tests/specs" /work/deps/internal/cp/enroll/enroll.go
sed -E '/"lock:3\/3"/d; s#"lock:([12])/3"$#"lock:\1/2"#' .github/workflows/e2e.yml >"$LL/e2e.yml"
ll_two() { ! ll_parts "$LL/e2e.yml" "$LL_SRC/tests/specs" /work/deps/internal/cp/enroll/enroll.go 2>"$LL/said" && grep -q "journeys in 2 parts are" "$LL/said"; }
check "lock lane guard: ... and its journeys in two parts would" ll_two
