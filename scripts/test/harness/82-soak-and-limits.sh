#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A page that closes under an expired nonce leaves its relay allocation behind,
# which fails its test: the harness's coturn keeps a nonce longer than any
# test may run.
declare -F not >/dev/null || not() { ! "$@"; }
SL=/tmp/soak-limits
SL_SRC=/work/e2e-src
rm -rf "$SL" && mkdir -p "$SL"
sl_longest() { # specs dir: the longest limit a test sets itself, in seconds
  grep -rhoE 'test\.setTimeout\(.*\);' "$1" | grep -oE '[0-9][0-9_]*( \* [0-9][0-9_]*)?' | tr -d '_ ' |
    awk -F'*' '{v = $1 * (NF > 1 ? $2 : 1) / 1000; if (v > m) m = v} END {print m + 0}'
}
sl_nonce_ok() { # coturn.sh
  local nonce longest
  nonce="$(sed -nE 's/^ +-e "s\|\^stale-nonce=\.\*\|stale-nonce=([0-9]+)\|" \\$/\1/p' "$1")"
  longest="$(sl_longest "$SL_SRC/tests/specs")"
  [ "$longest" -ge 1200 ] || { echo "the specs' longest limit was read as $longest s" >&2; return 1; }
  [ "${nonce:-0}" -gt "$longest" ] || { echo "coturn's nonce lasts ${nonce:-as the template says} s, and a test may run $longest s" >&2; return 1; }
}
check "e2e coturn: a nonce outlasts the longest test" sl_nonce_ok "$SL_SRC/config/coturn.sh"
sed '/stale-nonce=\.\*/d' "$SL_SRC/config/coturn.sh" >"$SL/coturn.sh"
check "e2e coturn plant: the template's 600 s, as long as the soak, fails" eval '[ -s "$SL/coturn.sh" ] && ! sl_nonce_ok "$SL/coturn.sh"'

# A job stopped at its own limit uploads no log and names no test, so every
# browser shard stops itself first, with time left for what goes before and after.
sl_limit_ok() { # e2e.sh, lane
  local ms job
  job="$(sed -nE 's/^    timeout-minutes: ([0-9]+)$/\1/p' .github/workflows/e2e.yml | sed -n 1p)"
  grep -qxF '      [ -z "${E2E_SHARD:-}" ] || limit=(--global-timeout="$(shard_limit)")' "$1" || { echo "a browser shard has no limit of its own" >&2; return 1; }
  ms="$(E2E_LANE="$2" bash -c "$(sed -n '/^shard_limit() {/p' "$1"); shard_limit")"
  [ "$ms" -gt 0 ] && [ $((job * 60000 - ms)) -ge 360000 ] || { echo "lane $2: stopped after $ms ms, in a job of $job minutes" >&2; return 1; }
}
for l in chromium firefox webkit samesite lock; do
  check "e2e shard: $l stops itself 6 minutes before its job would" sl_limit_ok scripts/e2e.sh "$l"
done
sed '/limit=(--global-timeout=/d' scripts/e2e.sh >"$SL/e2e.sh"
check "e2e shard plant: no limit fails" not sl_limit_ok "$SL/e2e.sh" firefox
sed 's/echo 1440000/echo 1740000/' scripts/e2e.sh >"$SL/e2e.sh"
check "e2e shard plant: a limit the job's cuts off fails" not sl_limit_ok "$SL/e2e.sh" firefox
rm -rf "$SL"
