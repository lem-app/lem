#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# The move from before v0.1.4 on macOS (internal/install/legacy.go; delete
# with it after v0.2), on a GitHub-hosted macOS VM ONLY
# (.github/workflows/macos-installer.yml, after install-test.sh): a Mac
# installed by v0.1.3 (the release legacy-0.0.3, built from v0.1.3's
# published source by e2e/macos/make-releases.sh), its engine the job whose
# label is the old one, upgraded by this tree's install.sh (v0.2.0): the old
# job booted out and its plist removed, gg.lem.engine bootstrapped from the
# new plist, one engine, the terminal server and its session untouched, a
# terminal server restart pending said once (and not again on a second
# install of 0.2.0), the enrollment kept, no rollback to 0.0.3; uninstall.
# The same guard as install-test.sh: never run it on a developer's Mac.
#
#   legacy-test.sh RELEASES_DIR
#
# Plain bash 3.2 (macOS /bin/bash): no bash 4 features.
# ---------------------------------------------------------------------------

set -u

marker=/etc/lem-installer-test
refuse() { echo "legacy-test: refusing: $*" >&2; exit 2; }
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "${GITHUB_ACTIONS:-}" = true ] ||
  refuse "not a GitHub-hosted runner (RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-}, GITHUB_ACTIONS=${GITHUB_ACTIONS:-})"
[ "$(uname -s)" = Darwin ] && sw_vers -productVersion >/dev/null 2>&1 || refuse "not macOS"
[ -f "$marker" ] && [ ! -L "$marker" ] && [ "$(stat -f %u "$marker")" = 0 ] || refuse "no root-owned $marker (the job's first step writes it)"
boot="$(sysctl -n kern.bootsessionuuid)"
[ "$(sed -n 1p "$marker")" = "boot $boot" ] && [ "$(sed -n 2p "$marker")" = "run ${GITHUB_RUN_ID:-}" ] ||
  refuse "$marker is not this boot's and this run's"
[ $# = 1 ] && [ -d "$1" ] || refuse "usage: legacy-test.sh RELEASES_DIR"
REL="$(cd "$1" && pwd)"
[ -d "$REL/legacy-0.0.3" ] || refuse "no legacy-0.0.3 in $REL (e2e/macos/make-releases.sh builds it)"
[ -x "${LEM_FIXTURE:-}" ] || refuse "LEM_FIXTURE is not the installer fixture"

uid="$(id -u)"
LIB="$HOME/.local/lib/lem"
LA="$HOME/Library/LaunchAgents"
SOCK="$LIB/run/tmux.sock"
SD="$HOME/.local/state/lem"
OUTD="${LEM_MACOS_OUT:-$PWD/macos-out}/legacy"
mkdir -p "$OUTD"
URL=https://127.0.0.1:8443
old=gg.lem.agent # the engine's label before v0.1.4
fails=0
n=0
ok() { n=$((n + 1)); echo "ok   $1"; }
bad() { n=$((n + 1)); fails=$((fails + 1)); echo "FAIL $1" >&2; }
check() { # name, command...
  local name="$1"
  shift
  if "$@"; then ok "$name"; else bad "$name"; fi
}
print_rc() { launchctl print "gui/$uid/$1" >/dev/null 2>&1; echo $?; }
pid_of() { launchctl list | awk -F '\t' -v l="$1" '$3 == l {print $1}'; }
engines() { pgrep -u "$uid" -f "$LIB/.*/lem (agent|engine) run\$" | wc -l | tr -d ' '; }

echo "==> legacy: macOS $(sw_vers -productVersion), uid $uid"
[ "$(print_rc gg.lem.tmux)" = 113 ] && [ "$(print_rc gg.lem.engine)" = 113 ] && [ "$(print_rc "$old")" = 113 ] && [ ! -e "$LIB" ] ||
  refuse "Lem is installed or loaded here already (install-test.sh ends with an uninstall)"
rm -rf "$SD"
check "the enrollment fixture wrote an enrollment" "$LEM_FIXTURE" enroll
keys0="$(cd "$SD" && shasum -a 256 enrollment.json identity.key 2>&1)"

echo "==> v0.1.3's install.sh (the release legacy-0.0.3)"
LEM_VERIFIER=minisign LEM_DOWNLOAD_URL="$URL/legacy-0.0.3" /bin/sh "$REL/legacy-0.0.3/install.sh" </dev/null >"$OUTD/install-old.log" 2>&1
rc=$?
sed 's/^/    | /' "$OUTD/install-old.log"
check "v0.1.3's install.sh installed 0.0.3 (exit 0)" test "$rc" = 0
check "the engine's job is $old, loaded and running 0.0.3/lem with the old command word" bash -c '
  [ "$(launchctl print "gui/$1/$2" >/dev/null 2>&1; echo $?)" = 0 ] && p="$(launchctl list | awk -F "\t" -v l="$2" "\$3 == l {print \$1}")" &&
  [ "$p" != - ] && ps -o args= -p "$p" | grep -q "^$3/0.0.3/lem agent run\$"' _ "$uid" "$old" "$LIB"
check "its plist is $old.plist; there is no gg.lem.engine.plist" bash -c '[ -f "$1/$2.plist" ] && [ ! -e "$1/gg.lem.engine.plist" ]' _ "$LA" "$old"
tpid="$(pid_of gg.lem.tmux)"
check "the terminal server runs (gg.lem.tmux PID ${tpid:-none})" bash -c '[ "$1" -gt 0 ] 2>/dev/null' _ "$tpid"
tmux -N -S "$SOCK" new-session -d -s lemtl 'sleep 1000000'
spid="$(tmux -N -S "$SOCK" display-message -p -t lemtl '#{pane_pid}' 2>/dev/null)"
check "a session in Lem's terminal server (pane ${spid:-none})" bash -c '[ "$1" -gt 0 ] 2>/dev/null' _ "$spid"

echo "==> this tree's install.sh (v0.2.0) over it"
LEM_VERIFIER=minisign LEM_DOWNLOAD_URL="$URL/v0.2.0" /bin/sh "$REL/v0.2.0/install.sh" </dev/null >"$OUTD/install-new.log" 2>&1
rc=$?
sed 's/^/    | /' "$OUTD/install-new.log"
check "install.sh of 0.2.0 over v0.1.3: exit 0" test "$rc" = 0
check "it said the old job is retired" grep -q "called the agent before v0.1.4" "$OUTD/install-new.log"
check "it said once that a terminal server restart is pending (gg.lem.tmux.plist or tmux.conf changed)" test "$(grep -c "terminal server restart pending" "$OUTD/install-new.log")" = 1
check "$old is booted out (print exits 113) and its plist is gone" bash -c '[ "$1" = 113 ] && [ ! -e "$2/$3.plist" ]' _ "$(print_rc "$old")" "$LA" "$old"
check "gg.lem.engine is loaded, from a plist naming 0.2.0/lem, and runs it" bash -c '
  [ "$1" = 0 ] && [ "$(plutil -extract ProgramArguments.0 raw "$2/gg.lem.engine.plist")" = "$3/0.2.0/lem" ] &&
  p="$(launchctl list | awk -F "\t" "\$3 == \"gg.lem.engine\" {print \$1}")" && [ "$p" != - ] && ps -o comm= -p "$p" | grep -qx "$3/0.2.0/lem"' _ \
  "$(print_rc gg.lem.engine)" "$LA" "$LIB"
check "exactly one engine process" test "$(engines)" = 1
check "the terminal server kept its PID, and the session its shell" bash -c '[ "$(launchctl list | awk -F "\t" "\$3 == \"gg.lem.tmux\" {print \$1}")" = "$1" ] && kill -0 "$2"' _ "$tpid" "$spid"
check "the enrollment and the device key are unchanged" test "$(cd "$SD" && shasum -a 256 enrollment.json identity.key 2>&1)" = "$keys0"
check "the old marker name is not left" test ! -e "$LIB/agent-stopped-itself"

echo "==> lem install of 0.2.0 again"
"$HOME/.local/bin/lem" install --from "$REL/v0.2.0" </dev/null >"$OUTD/install-again.log" 2>&1
rc=$?
sed 's/^/    | /' "$OUTD/install-again.log"
check "lem install of the same release again: exit 0" test "$rc" = 0
check "it says no terminal server restart is pending this time" bash -c '! grep -q "terminal server restart pending" "$1"' _ "$OUTD/install-again.log"
check "the terminal server still has its PID, and the session its shell" bash -c '[ "$(launchctl list | awk -F "\t" "\$3 == \"gg.lem.tmux\" {print \$1}")" = "$1" ] && kill -0 "$2"' _ "$tpid" "$spid"
check "lem status: gg.lem.engine running, and nothing of $old" bash -c '"$1" status >"$2" 2>&1; grep -q "gg.lem.engine: running" "$2" && ! grep -q "$3" "$2"' _ "$HOME/.local/bin/lem" "$OUTD/status.log" "$old"

echo "==> no rollback to 0.0.3"
"$HOME/.local/bin/lem" update --rollback </dev/null >"$OUTD/rollback.log" 2>&1
rc=$?
check "lem update --rollback is refused, saying why, and 0.2.0 stays" bash -c '[ "$1" != 0 ] && grep -q "before v0.1.4" "$2" && [ "$(readlink "$3/current")" = 0.2.0 ]' _ "$rc" "$OUTD/rollback.log" "$LIB"

echo "==> lem uninstall --yes"
tmux -N -S "$SOCK" kill-session -t lemtl 2>/dev/null
"$HOME/.local/bin/lem" uninstall --yes </dev/null >"$OUTD/uninstall.log" 2>&1
rc=$?
check "lem uninstall --yes: exit 0" test "$rc" = 0
check "no Lem job is loaded and no plist is left" bash -c '
  for l in gg.lem.engine gg.lem.tmux "$2"; do [ "$(launchctl print "gui/$1/$l" >/dev/null 2>&1; echo $?)" = 113 ] || exit 1; done
  ! ls "$3" 2>/dev/null | grep -q "^gg\.lem\." && [ ! -e "$4" ]' _ "$uid" "$old" "$LA" "$LIB"
check "no engine process is left" test "$(engines)" = 0

echo "legacy-test: $n checks, $fails failed"
[ "$fails" = 0 ]
