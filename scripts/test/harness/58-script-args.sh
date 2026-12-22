#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone (with 12-).

# An argument a script does not read starts no run: every call of docker is
# noted here, and none may be made.
AR=/tmp/ar
mkdir -p "$AR/bin"
cp scripts/lib/args.sh "$AR/"
printf '#!/bin/sh\necho "$*" >>/tmp/ar/docker\nexit 1\n' >"$AR/bin/docker"
chmod +x "$AR/bin/docker"
ar_run() { # script, arguments: how it ends, with its docker calls in $AR/docker
  : >"$AR/docker"
  PATH="$AR/bin:$PATH" timeout 20 bash "$@" >"$AR/out" 2>"$AR/err" </dev/null
}
ar_help() { ar_run "$1" --help && [ ! -s "$AR/docker" ] && grep -q "$1" "$AR/out"; }
ar_help_inside() { (cd scripts && ar_run "./${1#scripts/}" --help) && grep -q "$1" "$AR/out"; }
ar_refused() { ar_run "$@"; [ $? = 2 ] && [ ! -s "$AR/docker" ] && grep -q "does not take" "$AR/err"; }
AR_OURS="$(grep -lE '^lem_args ' scripts/*.sh)"
check "arguments: the scripts that ask lem_args are found" test "$(wc -l <<<"$AR_OURS")" -ge 16
for f in $AR_OURS; do check "arguments: $f --help prints its calls and starts nothing" ar_help "$f"; done
for f in $AR_OURS; do check "arguments: $f --help prints the same from inside scripts/" ar_help_inside "$f"; done
for f in $(grep -lE '^lem_args (none|files|probe) ' scripts/*.sh); do
  check "arguments: $f refuses an option it does not know, and starts nothing" ar_refused "$f" --nope
done
for f in $(grep -lE '^lem_args none ' scripts/*.sh); do check "arguments: $f takes no word either" ar_refused "$f" word; done
check "arguments: e2e.sh refuses a word that belongs to no option" ar_refused scripts/e2e.sh TestTerminals
check "arguments: e2e.sh refuses a word after an option that has its value" ar_refused scripts/e2e.sh -test.run=TestTerminals chromium
ar_taken() { ! ar_run "$@" && ! grep -q "does not take" "$AR/err"; }
check "arguments: e2e.sh takes the probe's options" ar_taken scripts/e2e.sh -test.run TestTerminals -test.v
check "arguments: harness-test.sh refuses a pattern no section has" eval '! ar_run scripts/harness-test.sh no-such-section && [ ! -s "$AR/docker" ] && grep -q "no section" "$AR/err"'
# Every other script that can start a container reads its own. (One removes
# its container on the way out, started or not.)
ar_none() { ar_run "$1" --help; ! grep -vE '^rm -f ' "$AR/docker"; }
for f in $(grep -lE '^\. .*lib/build\.sh"?$' scripts/*.sh); do
  grep -qxF "$f" <<<"$AR_OURS" || check "arguments: $f --help starts nothing" ar_none "$f"
done
sed 's/^lem_args .*//' scripts/e2e.sh >scripts/ar-planted.sh
check "arguments guard: an e2e.sh that does not ask is caught" not ar_refused scripts/ar-planted.sh --nope
sed -i 's|"scripts/${0##\*/}"|"$0"|' scripts/lib/args.sh
check "arguments guard: the usage read from the name as it was typed is caught" not ar_help_inside scripts/go-test.sh
cp "$AR/args.sh" scripts/lib/args.sh
rm -f scripts/ar-planted.sh
