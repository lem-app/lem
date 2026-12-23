#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.
# needs: 13-

# installer-plant.sh is run by hand: that each of its plants still changes the
# code it is for is held here, over the files as they are (/work/plants).
IP="$(mktemp -d)"
cp -r /work/plants "$IP/repo"
ip_git() { PATH=/usr/bin:/bin git -C "$IP/repo" -c user.name=t -c user.email=t@localhost "$@"; }
ip_plant() { (cd "$IP/repo" && PATH=/usr/bin:/bin bash /work/repo/scripts/installer-plant.sh "$1") >"$IP/said" 2>&1; }
ip_git init -q && ip_git add -A && ip_git commit -qm x
ip_plant --list
IP_ALL="$(wc -l <"$IP/said")"
check "installer plants: every one applies to the code as it is" eval 'ip_plant --check || { cat "$IP/said" >&2; false; }'
check "installer plants: ... all that --list names" test "$(grep -c '^ok ' "$IP/said")" = "$IP_ALL"
for f in $(sed -n 's/^ok .* applies to //p' "$IP/said" | sort -u); do
  check "ci-paths: $f, which a plant changes, runs the harness tests" eval 'has harness "$f" || has go_full "$f"'
done
sed -i 's/ResetFailed(s\.ctx/ResetFailed(ctx/' "$IP/repo/internal/install/update.go" && ip_git commit -qam y
check "installer plants guard: code moved from under one fails, naming it" \
  eval '! ip_plant --check && grep -q "reset-failed did not apply to internal/install/update.go" "$IP/said"'
