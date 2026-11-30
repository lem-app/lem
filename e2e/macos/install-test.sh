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
# ADR-0008 P1.9's install step, on a GitHub-hosted macOS VM ONLY
# (.github/workflows/macos-installer.yml): install.sh and lem install for
# real, as the runner user, into the runner's gui/<uid> domain, with TEST
# releases (test key A) served over HTTPS on 127.0.0.1, then lem uninstall.
# It runs installers and changes launchd state, so it refuses anywhere but a
# disposable GitHub VM (the simplest form of ADR-0008 §9.2's guard): the
# runner is GitHub-hosted, the job's first step wrote a root-owned marker
# naming this boot (kern.bootsessionuuid) and this run, and this is macOS.
# Never run it on a developer's Mac.
#
#   install-test.sh RELEASES_DIR
#
# The runner user, not a throwaway user: only the logged-in console user has
# a gui/<uid> domain (ADR-0008 §9.2, §12 Q6). For the same reason HOME is
# the runner's own: launchd gives LaunchAgents the account's home, and
# preflight refuses a shell HOME that differs. Each case checks that what it
# did not mean to change did not change.
#
# Plain bash 3.2 (macOS /bin/bash): no bash 4 features.
# ---------------------------------------------------------------------------

set -u

marker=/etc/lem-installer-test
refuse() { echo "install-test: refusing: $*" >&2; exit 2; }
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "${GITHUB_ACTIONS:-}" = true ] ||
  refuse "not a GitHub-hosted runner (RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-}, GITHUB_ACTIONS=${GITHUB_ACTIONS:-})"
[ "$(uname -s)" = Darwin ] && sw_vers -productVersion >/dev/null 2>&1 || refuse "not macOS"
[ -f "$marker" ] && [ ! -L "$marker" ] && [ "$(stat -f %u "$marker")" = 0 ] || refuse "no root-owned $marker (the job's first step writes it)"
boot="$(sysctl -n kern.bootsessionuuid)"
[ "$(sed -n 1p "$marker")" = "boot $boot" ] && [ "$(sed -n 2p "$marker")" = "run ${GITHUB_RUN_ID:-}" ] ||
  refuse "$marker is not this boot's and this run's"
[ $# = 1 ] && [ -d "$1" ] || refuse "usage: install-test.sh RELEASES_DIR"
REL="$(cd "$1" && pwd)"

uid="$(id -u)"
LIB="$HOME/.local/lib/lem"
LA="$HOME/Library/LaunchAgents"
SOCK="$LIB/run/tmux.sock"
OUTD="${LEM_MACOS_OUT:-$PWD/macos-out}"
mkdir -p "$OUTD"
URL=https://127.0.0.1:8443
fails=0
n=0
ok() { n=$((n + 1)); echo "ok   $1"; }
bad() { n=$((n + 1)); fails=$((fails + 1)); echo "FAIL $1" >&2; }
check() { # name, command...
  local name="$1"
  shift
  if "$@"; then ok "$name"; else bad "$name"; fi
}
# loaded LABEL: the exit status of launchctl print (0 loaded, 113 not).
print_rc() { launchctl print "gui/$uid/$1" >/dev/null 2>&1; echo $?; }
row() { launchctl list | awk -F '\t' -v l="$1" '$3 == l {print $1 " " $2}'; }
# snapshot: what Lem may touch, listed (HOME's Lem paths and the LaunchAgents).
snapshot() {
  {
    ls -la "$LA" 2>/dev/null | awk 'NR > 1 {print $1, $NF}'
    for p in .local .local/lib .local/lib/lem .local/bin .local/bin/lem .config .config/lem .local/state/lem; do
      [ -e "$HOME/$p" ] || [ -L "$HOME/$p" ] && echo "exists $p"
    done
  } | sort
}
# install.sh from the served test release, as curl | sh runs it (stdin
# not a terminal), with extra environment and arguments.
install_sh() { # VERSION LOGNAME [env...] -- [args...]
  local v="$1" log="$OUTD/$2.log"
  shift 2
  local envs=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  # minisign is the macOS verifier (the system openssl is LibreSSL), and the
  # runner's PATH may put a Homebrew OpenSSL 3 first: force it, so that the
  # darwin minisign path is what runs (review macos-installer-1, N3). A case
  # may override it in its own environment.
  env LEM_VERIFIER=minisign ${envs[@]+"${envs[@]}"} LEM_DOWNLOAD_URL="$URL/${DIRNAME:-v$v}" \
    /bin/sh "$REL/v$v/install.sh" "$@" </dev/null >"$log" 2>&1
  echo $?
}

echo "==> macOS $(sw_vers -productVersion), $(uname -m), uid $uid, HOME $HOME"
echo "    tmux $(command -v tmux) ($(tmux -V)), minisign $(command -v minisign), openssl $(openssl version)"
[ "$(print_rc gg.lem.tmux)" = 113 ] && [ "$(print_rc gg.lem.agent)" = 113 ] && [ ! -e "$LIB" ] ||
  refuse "Lem is installed or loaded here already: not the fresh VM this needs"
before="$(snapshot)"

# ---- install.sh's refusals on macOS (nothing is written) ---------------------------------
echo "==> install.sh refuses what it must"
# The tree's own install.sh, as every release before ADR-0008 phase 3 ships
# it (macos_builds=no): one line, before any brew question (N2).
/bin/sh ./install.sh --no-enroll </dev/null >"$OUTD/r-nomacos.log" 2>&1
rc=$?
check "the tree's install.sh on a Mac: refused at once, 'macOS support is coming'" \
  bash -c '[ "$1" = 1 ] && grep -q "macOS support is coming; no macOS build in this release" "$2" && ! grep -q brew "$2"' _ "$rc" "$OUTD/r-nomacos.log"
check "the test release's install.sh is the one that accepts a Mac (macos_builds=yes)" grep -qx "$(printf "\tmacos_builds=yes")" "$REL/v0.1.0/install.sh"
# A manifest changed after signing: minisign must refuse it on macOS too.
mkdir -p "$REL/h-badsig"
cp "$REL/v0.1.0/"* "$REL/h-badsig/"
printf 'format extra 1\n' >>"$REL/h-badsig/lem-release.txt"
rc="$(DIRNAME=h-badsig install_sh 0.1.0 r-badsig -- --no-enroll)"
check "a manifest altered after signing: minisign refuses it, nothing installed" \
  bash -c '[ "$1" = 1 ] && grep -q "minisign: the manifest.s signature does not verify" "$2" && [ ! -e "$3/current" ]' _ "$rc" "$OUTD/r-badsig.log" "$LIB"
BASEPATH=/usr/bin:/bin:/usr/sbin:/sbin
BREW="$(dirname "$(command -v tmux)")"
rc="$(install_sh 0.1.0 r-nodeps PATH="$BASEPATH" -- --no-enroll)"
check "install.sh without tmux and minisign: refused, naming brew install tmux minisign" \
  bash -c '[ "$1" = 1 ] && grep -q "brew install tmux minisign" "$2"' _ "$rc" "$OUTD/r-nodeps.log"
rc="$(install_sh 0.1.0 r-libressl PATH="$BASEPATH:$BREW" LEM_VERIFIER=openssl -- --no-enroll)"
check "install.sh with LEM_VERIFIER=openssl and the system LibreSSL: refused" \
  bash -c '[ "$1" = 1 ] && grep -q "OpenSSL 3.0 or later is required, this is: LibreSSL" "$2"' _ "$rc" "$OUTD/r-libressl.log"
shim="$OUTD/shim-sw_vers"
mkdir -p "$shim"
printf '#!/bin/sh\n[ "$1" = -productVersion ] && echo 14.7.1\n' >"$shim/sw_vers"
chmod 755 "$shim/sw_vers"
rc="$(install_sh 0.1.0 r-macos14 PATH="$shim:$PATH" -- --no-enroll)"
check "install.sh on macOS 14 (a shimmed sw_vers): refused" \
  bash -c '[ "$1" = 1 ] && grep -q "Lem needs macOS 15 or later; this is macOS 14.7.1" "$2"' _ "$rc" "$OUTD/r-macos14.log"
if arch -x86_64 /usr/bin/true 2>/dev/null; then
  LEM_DOWNLOAD_URL="$URL/v0.1.0" arch -x86_64 /bin/sh "$REL/v0.1.0/install.sh" --no-enroll </dev/null >"$OUTD/r-rosetta.log" 2>&1
  rc=$?
  check "install.sh under Rosetta (arch -x86_64): refused" \
    bash -c '[ "$1" = 1 ] && grep -q "runs under Rosetta" "$2"' _ "$rc" "$OUTD/r-rosetta.log"
else
  echo "note: Rosetta is not installed on this runner; the Rosetta refusal is not exercised"
fi
check "the refusals wrote nothing" test "$(snapshot)" = "$before"

# ---- install.sh -> lem install --no-enroll ------------------------------------------------
echo "==> install.sh --no-enroll (v0.1.0)"
rc="$(install_sh 0.1.0 install-1 -- --no-enroll)"
sed 's/^/    | /' "$OUTD/install-1.log"
check "install.sh --no-enroll: installed, enrollment pending (exit 3)" test "$rc" = 3
check "it verified the release with minisign (LEM_VERIFIER=minisign: LibreSSL cannot)" grep -q "verified release 0.1.0" "$OUTD/install-1.log"
# (The lifetime text replaces the linger question at the end of an enrolled
# install, which --no-enroll does not reach, as on Linux.)
check "lem install said the Background Items note" grep -q "Background Items Added" "$OUTD/install-1.log"
check "gg.lem.tmux is loaded in gui/$uid (launchctl print exits 0)" test "$(print_rc gg.lem.tmux)" = 0
tmuxrow="$(row gg.lem.tmux)"
tpid="${tmuxrow%% *}"
check "gg.lem.tmux runs (launchctl list row with a PID: $tmuxrow)" bash -c '[ "$1" -gt 0 ] 2>/dev/null' _ "$tpid"
check "not enrolled: no gg.lem.agent plist (a placed plist is an enabled one) and no agent job" \
  bash -c '[ ! -e "$1" ] && [ "$2" = 113 ]' _ "$LA/gg.lem.agent.plist" "$(print_rc gg.lem.agent)"
check "the tmux plist passes plutil -lint" plutil -lint "$LA/gg.lem.tmux.plist"
check "run/ is a real directory, the runner's, mode 0700" bash -c '[ -d "$1" ] && [ ! -L "$1" ] && test "$(stat -f "%Lp %Su" "$1")" = "700 $(id -un)"' _ "$LIB/run"
check "the tmux server listens on run/tmux.sock" test -S "$SOCK"
check "the tmux server is Homebrew's tmux, run by launchd from the plist" bash -c 'ps -o args= -p "$1" | grep -q -- "-D -S $2 -f $3"' _ "$tpid" "$SOCK" "$HOME/.config/lem/tmux.conf"
check "a session on the Lem server runs a login shell (tmux -N, as the agent does)" bash -c '
  tmux -N -S "$1" new-session -d -s lemprobe && tmux -N -S "$1" list-sessions -F "#{session_name}" | grep -qx lemprobe &&
  tmux -N -S "$1" kill-session -t lemprobe' _ "$SOCK"
check "~/.local/bin/lem is the test build of 0.1.0" bash -c '"$1" version | grep -q "^lem 0.1.0" && "$1" version | grep -q "TEST BUILD"' _ "$HOME/.local/bin/lem"


# ---- a repair run, and what phase 1 refuses ---------------------------------------------------
echo "==> install.sh again: a repair, nothing restarted"
rc="$(install_sh 0.1.0 install-2 -- --no-enroll)"
check "a second install.sh --no-enroll: exit 3 again" test "$rc" = 3
check "the tmux server was left alone (same PID: EnableNow on a loaded job does nothing)" test "$(row gg.lem.tmux | cut -d' ' -f1)" = "$tpid"
rc="$(install_sh 0.2.0 install-v2 -- --no-enroll)"
check "install.sh of another version: refused, updating is not on macOS yet" \
  bash -c '[ "$1" = 1 ] && grep -q "not on macOS yet" "$2"' _ "$rc" "$OUTD/install-v2.log"
"$HOME/.local/bin/lem" update --rollback >"$OUTD/rollback.log" 2>&1
check "lem update --rollback: refused (not on macOS yet)" bash -c '[ "$1" = 1 ] && grep -q "not on macOS yet" "$2"' _ "$?" "$OUTD/rollback.log"
tmux -N -S "$SOCK" new-session -d -s inside "$HOME/.local/bin/lem uninstall --yes >$OUTD/inside.log 2>&1; echo \$? >$OUTD/inside.rc; sleep 30"
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$OUTD/inside.rc" ] && break; sleep 1; done
check "lem uninstall typed in a Lem terminal: refused (the detached re-run is phase 2), tmux still loaded" bash -c '
  [ "$(cat "$1")" = 1 ] && grep -q "outside Lem" "$2" && [ "$3" = 0 ]' _ "$OUTD/inside.rc" "$OUTD/inside.log" "$(print_rc gg.lem.tmux)"
tmux -N -S "$SOCK" kill-session -t inside 2>/dev/null

# ---- uninstall, then install and uninstall again at once ----------------------------------------
echo "==> lem uninstall --yes"
"$HOME/.local/bin/lem" uninstall --yes >"$OUTD/uninstall-1.log" 2>&1
rc=$?
sed 's/^/    | /' "$OUTD/uninstall-1.log"
check "lem uninstall --yes: exit 0" test "$rc" = 0
check "both jobs are gone the moment it returns (bootout is waited for: print exits 113)" \
  bash -c '[ "$1" = 113 ] && [ "$2" = 113 ]' _ "$(print_rc gg.lem.tmux)" "$(print_rc gg.lem.agent)"
check "no tmux server process left" bash -c '! kill -0 "$1" 2>/dev/null' _ "$tpid"
# The agent's state directory is the agent's, and uninstall keeps it (ADR-0005
# §6.8); while it exists, the directories above it stay too.
kept='^exists \.local/state/lem$'
[ -e "$HOME/.local/state/lem" ] && kept='^exists \.local(/state/lem)?$'
check "HOME is as before Lem (but the state directory, which uninstall keeps)" \
  bash -c 'test "$(printf "%s\n" "$1" | grep -Ev "$3")" = "$(printf "%s\n" "$2" | grep -Ev "$3")"' _ "$(snapshot)" "$before" "$kept"
check "nothing of Lem is left in ~/Library/LaunchAgents or ~/.local/lib" bash -c '! ls "$1" 2>/dev/null | grep -q "^gg\.lem\." && [ ! -e "$2" ]' _ "$LA" "$LIB"

echo "==> install and uninstall once more, straight after (a bootstrap after a bootout)"
rc="$(install_sh 0.1.0 install-3 -- --no-enroll)"
check "install.sh right after the uninstall: exit 3" test "$rc" = 3
check "gg.lem.tmux is loaded again and runs" bash -c '[ "$1" = 0 ] && [ "$(launchctl list | awk -F "\t" "\$3 == \"gg.lem.tmux\" {print \$1}")" != - ]' _ "$(print_rc gg.lem.tmux)"
"$HOME/.local/bin/lem" uninstall --yes >"$OUTD/uninstall-2.log" 2>&1
check "and lem uninstall --yes again: exit 0, gone" bash -c '[ "$1" = 0 ] && [ "$2" = 113 ] && [ ! -e "$3" ]' _ "$?" "$(print_rc gg.lem.tmux)" "$LIB"


# ---- enrolled: lem install places and starts the agent, both jobs loaded ------------------------
# The installer harness's enrollment fixture writes a valid enrollment
# naming an unreachable control plane, as lem enroll leaves one; lem install
# then places gg.lem.agent.plist and bootstraps it (ADR-0005 §6.4 step 7).
# With the agent runtime half (PR #123) in the tree the agent retries the
# control plane and stays up, and the health check passes. Without it,
# lem agent run on darwin exits at start (no account lookup), the health
# check fails after 60 s, and the installer boots the job out and takes the
# plist back (review macos-installer-1, S2), which is asserted instead.
echo "==> enrolled (the fixture's enrollment), then install.sh: the agent job"
[ -x "${LEM_FIXTURE:-}" ] || refuse "LEM_FIXTURE is not the installer fixture"
check "the enrollment fixture wrote an enrollment" "$LEM_FIXTURE" enroll
runtime=no
[ -f cmd/lem/agentlog_darwin.go ] && runtime=yes
LEM_VERIFIER=minisign LEM_DOWNLOAD_URL="$URL/v0.1.0" /bin/sh "$REL/v0.1.0/install.sh" </dev/null >"$OUTD/install-enrolled.log" 2>&1 &
ipid=$!
both=no
for _ in $(seq 1 90); do
  if [ "$(print_rc gg.lem.agent)" = 0 ] && [ "$(print_rc gg.lem.tmux)" = 0 ]; then
    both=yes
    arow="$(row gg.lem.agent)"
    break
  fi
  kill -0 "$ipid" 2>/dev/null || break
  sleep 1
done
check "both LaunchAgents loaded by lem install itself (gg.lem.agent row: [${arow:-}])" test "$both" = yes
check "the agent plist lints and runs the versioned binary V/lem, not current/lem (ADR-0008 §6.2)" bash -c '
  plutil -lint "$1" >/dev/null && test "$(plutil -extract ProgramArguments.0 raw "$1")" = "$2"' _ "$LA/gg.lem.agent.plist" "$LIB/0.1.0/lem"
check "the agent plist sets LEM_TMUX_SOCK, LEM_TMUX_BIN, LEM_LOG_FILE" bash -c '
  test "$(plutil -extract EnvironmentVariables.LEM_TMUX_SOCK raw "$1")" = "$2" &&
  test "$(plutil -extract EnvironmentVariables.LEM_TMUX_BIN raw "$1")" = "$3" &&
  test "$(plutil -extract EnvironmentVariables.LEM_LOG_FILE raw "$1")" = "$4"' _ \
  "$LA/gg.lem.agent.plist" "$SOCK" "$(command -v tmux)" "$HOME/.local/state/lem/agent.log"
wait "$ipid"
rc=$?
sed 's/^/    | /' "$OUTD/install-enrolled.log"
if [ "$runtime" = yes ]; then
  check "with the runtime half: install.sh exits 0, the agent is healthy" test "$rc" = 0
  check "the agent runs V/lem (launchctl list PID, ps)" bash -c 'p="$(launchctl list | awk -F "\t" "\$3 == \"gg.lem.agent\" {print \$1}")"; [ "$p" != - ] && ps -o comm= -p "$p" | grep -qx "$1"' _ "$LIB/0.1.0/lem"
  check "the agent wrote its own log, LEM_LOG_FILE" test -s "$HOME/.local/state/lem/agent.log"
  check "and lem install said the macOS lifetime text in place of the linger question" grep -q "macOS has no linger" "$OUTD/install-enrolled.log"
else
  echo "note: the agent runtime half (PR #123) is not in this tree: lem agent run on darwin exits at start, so the health check fails; asserting the cleanup instead"
  check "without the runtime half: install.sh fails on the health check (exit 1)" \
    bash -c '[ "$1" = 1 ] && grep -q "is not healthy" "$2"' _ "$rc" "$OUTD/install-enrolled.log"
  check "and the agent's LaunchAgent is taken back: no plist, no job, nothing for the next login (S2)" \
    bash -c '[ ! -e "$1" ] && [ "$2" = 113 ] && [ "$3" = 0 ]' _ "$LA/gg.lem.agent.plist" "$(print_rc gg.lem.agent)" "$(print_rc gg.lem.tmux)"
fi
"$HOME/.local/bin/lem" uninstall --yes >"$OUTD/uninstall-3.log" 2>&1
check "lem uninstall --yes after the enrolled run: exit 0, both jobs gone, the state directory kept" \
  bash -c '[ "$1" = 0 ] && [ "$2" = 113 ] && [ "$3" = 113 ] && [ ! -e "$4" ] && [ -f "$5" ]' _ \
  "$?" "$(print_rc gg.lem.tmux)" "$(print_rc gg.lem.agent)" "$LIB" "$HOME/.local/state/lem/enrollment.json"

echo "install-test: $n checks, $fails failed"
[ "$fails" = 0 ]
