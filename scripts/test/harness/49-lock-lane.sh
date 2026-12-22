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

# Its control plane is the other lanes' with the one switch that shows Lock,
# and no other lane has that.
ll_config() { # config dir
  [ "$(jq -S 'del(.staging)' "$1/control-lock.json")" = "$(jq -S . "$1/control.json")" ] && jq -e '.staging == {}' "$1/control-lock.json" >/dev/null &&
    [ "$(grep -l '"staging"' "$1"/*.json)" = "$1/control-lock.json" ]
}
check "lock lane: its control plane is configured as the others, but as staging" ll_config "$LL_SRC/config"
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
check "lock lane: lem unlock asked for there runs in that machine's engine container" ll_says ok lock "unlock b"
check "... as lem's own command" grep -qx 'exec -T b-engine lock-cli.sh unlock' "$LL/ran"
check "lock lane: asked for in another lane, it is refused" ll_says failed chromium "unlock b"
check "... and nothing ran" test ! -e "$LL/ran"
check "lock lane: a machine there is not is refused" ll_says "refused: not on the list" lock "unlock d"
