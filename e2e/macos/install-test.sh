#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# The install step and the lifecycle, on a GitHub-hosted
# macOS VM ONLY (.github/workflows/macos-installer.yml): install.sh and lem
# install for real, as the runner user, into the runner's gui/<uid> domain,
# with TEST releases (test key A) served over HTTPS on 127.0.0.1; an update
# of a machine not enrolled; then, enrolled, the terminal holder the engine
# starts, a forced-unhealthy lem update that rolls back, the update again,
# lem status, lem update --rollback; lem uninstall typed in a terminal of
# the holder (the detached re-run).
# It runs installers and changes launchd state, so it refuses anywhere but a
# disposable GitHub VM (the simplest form of the installer guard): the
# runner is GitHub-hosted, the job's first step wrote a root-owned marker
# naming this boot (kern.bootsessionuuid) and this run, and this is macOS.
# Never run it on a developer's Mac.
#
#   install-test.sh RELEASES_DIR
#
# The runner user, not a throwaway user: only the logged-in console user has
# a gui/<uid> domain. For the same reason HOME is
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
  # darwin minisign path is what runs. A case
  # may override it in its own environment.
  env LEM_VERIFIER=minisign ${envs[@]+"${envs[@]}"} LEM_DOWNLOAD_URL="$URL/${DIRNAME:-v$v}" \
    /bin/sh "$REL/v$v/install.sh" "$@" </dev/null >"$log" 2>&1
  echo $?
}

echo "==> macOS $(sw_vers -productVersion), $(uname -m), uid $uid, HOME $HOME"
echo "    minisign $(command -v minisign), openssl $(openssl version)"
[ "$(print_rc gg.lem.tmux)" = 113 ] && [ "$(print_rc gg.lem.engine)" = 113 ] && [ ! -e "$LIB" ] ||
  refuse "Lem is installed or loaded here already: not the fresh VM this needs"
before="$(snapshot)"

# ---- install.sh's refusals on macOS (nothing is written) ---------------------------------
echo "==> install.sh refuses what it must"
# The tree's own install.sh, as every release ships it while the darwin gate
# is closed (macos_builds=no): one line, before any brew question. Once
# the gate is open the tree's line says yes, and the run would install the
# latest release from GitHub, so it is not run then.
if grep -qx "$(printf '\tmacos_builds=no')" install.sh; then
  /bin/sh ./install.sh --no-enroll </dev/null >"$OUTD/r-nomacos.log" 2>&1
  rc=$?
  check "the tree's install.sh on a Mac: refused at once, 'macOS support is coming'" \
    bash -c '[ "$1" = 1 ] && grep -q "macOS support is coming; no macOS build in this release" "$2" && ! grep -q brew "$2"' _ "$rc" "$OUTD/r-nomacos.log"
else
  check "the darwin gate is open: the tree's install.sh accepts a Mac (macos_builds=yes)" grep -qx "$(printf '\tmacos_builds=yes')" install.sh
fi
check "the test release's install.sh is the one that accepts a Mac (macos_builds=yes)" grep -qx "$(printf "\tmacos_builds=yes")" "$REL/v0.1.0/install.sh"
# A manifest changed after signing: minisign must refuse it on macOS too.
mkdir -p "$REL/h-badsig"
cp "$REL/v0.1.0/"* "$REL/h-badsig/"
printf 'format extra 1\n' >>"$REL/h-badsig/lem-release.txt"
rc="$(DIRNAME=h-badsig install_sh 0.1.0 r-badsig -- --no-enroll)"
check "a manifest altered after signing: minisign refuses it, nothing installed" \
  bash -c '[ "$1" = 1 ] && grep -q "minisign: the manifest.s signature does not verify" "$2" && [ ! -e "$3/current" ]' _ "$rc" "$OUTD/r-badsig.log" "$LIB"
BASEPATH=/usr/bin:/bin:/usr/sbin:/sbin
BREW="$(dirname "$(command -v minisign)")"
rc="$(install_sh 0.1.0 r-nodeps PATH="$BASEPATH" -- --no-enroll)"
check "install.sh without minisign: refused, naming brew install minisign, and asking for no tmux" \
  bash -c '[ "$1" = 1 ] && grep -q "brew install minisign" "$2" && ! grep -q tmux "$2"' _ "$rc" "$OUTD/r-nodeps.log"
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
check "lem install said the background-activity note" grep -q "App Background Activity" "$OUTD/install-1.log"
check "no terminal server: no gg.lem.tmux plist and no such job, no tmux.conf" \
  bash -c '[ ! -e "$1" ] && [ "$2" = 113 ] && [ ! -e "$3" ]' _ "$LA/gg.lem.tmux.plist" "$(print_rc gg.lem.tmux)" "$HOME/.config/lem/tmux.conf"
check "not enrolled: no gg.lem.engine plist (a placed plist is an enabled one) and no engine job" \
  bash -c '[ ! -e "$1" ] && [ "$2" = 113 ]' _ "$LA/gg.lem.engine.plist" "$(print_rc gg.lem.engine)"
check "run/ is a real directory, the runner's, mode 0700" bash -c '[ -d "$1" ] && [ ! -L "$1" ] && test "$(stat -f "%Lp %Su" "$1")" = "700 $(id -un)"' _ "$LIB/run"
check "~/.local/bin/lem is the test build of 0.1.0" bash -c '"$1" version | grep -q "^lem 0.1.0" && "$1" version | grep -q "TEST BUILD"' _ "$HOME/.local/bin/lem"


# ---- a repair run, and an update of a machine not enrolled ------------------------------------
echo "==> install.sh again: a repair, nothing restarted"
rc="$(install_sh 0.1.0 install-2 -- --no-enroll)"
check "a second install.sh --no-enroll: exit 3 again" test "$rc" = 3
check "still nothing loaded (no job before enrollment)" bash -c '[ "$1" = 113 ] && [ "$2" = 113 ]' _ "$(print_rc gg.lem.tmux)" "$(print_rc gg.lem.engine)"
echo "==> install.sh of 0.2.0 over 0.1.0, not enrolled: an update"
rc="$(install_sh 0.2.0 install-v2 -- --no-enroll)"
sed 's/^/    | /' "$OUTD/install-v2.log"
check "install.sh of another version: updated, enrollment still pending (exit 3)" \
  bash -c '[ "$1" = 3 ] && grep -q "updated from 0.1.0 to 0.2.0" "$2" && [ "$(readlink "$3/current")" = 0.2.0 ]' _ "$rc" "$OUTD/install-v2.log" "$LIB"
check "an update of a machine not enrolled places no engine plist and loads no engine job" \
  bash -c '[ ! -e "$1" ] && [ "$2" = 113 ]' _ "$LA/gg.lem.engine.plist" "$(print_rc gg.lem.engine)"

echo "==> lem uninstall --yes, not enrolled"
"$HOME/.local/bin/lem" uninstall --yes </dev/null >"$OUTD/uninstall-1.log" 2>&1
rc=$?
check "lem uninstall --yes: exit 0, nothing loaded" bash -c '[ "$1" = 0 ] && [ "$2" = 113 ] && [ "$3" = 113 ]' _ "$rc" "$(print_rc gg.lem.tmux)" "$(print_rc gg.lem.engine)"
# The engine's state directory is the engine's, and uninstall keeps it; while it exists, the directories above it stay too.
kept='^exists \.local/state/lem$'
[ -e "$HOME/.local/state/lem" ] && kept='^exists \.local(/state/lem)?$'
check "HOME is as before Lem (but the state directory, which uninstall keeps)" \
  bash -c 'test "$(printf "%s\n" "$1" | grep -Ev "$3")" = "$(printf "%s\n" "$2" | grep -Ev "$3")"' _ "$(snapshot)" "$before" "$kept"
check "nothing of Lem is left in ~/Library/LaunchAgents or ~/.local/lib" bash -c '! ls "$1" 2>/dev/null | grep -q "^gg\.lem\." && [ ! -e "$2" ]' _ "$LA" "$LIB"

echo "==> install and uninstall once more, straight after (a bootstrap after a bootout)"
rc="$(install_sh 0.1.0 install-3 -- --no-enroll)"
check "install.sh right after the uninstall: exit 3" test "$rc" = 3
"$HOME/.local/bin/lem" uninstall --yes >"$OUTD/uninstall-2.log" 2>&1
check "and lem uninstall --yes again: exit 0, gone" bash -c '[ "$1" = 0 ] && [ "$2" = 113 ] && [ ! -e "$3" ]' _ "$?" "$(print_rc gg.lem.engine)" "$LIB"


# ---- enrolled: lem install places and starts the engine, both jobs loaded ------------------------
# The installer harness's enrollment fixture writes a valid enrollment
# naming an unreachable control plane, as lem enroll leaves one; lem install
# then places gg.lem.engine.plist and bootstraps it.
# With the engine runtime half in the tree the engine retries the
# control plane and stays up, and the health check passes. Without it,
# lem engine run on darwin exits at start (no account lookup), the health
# check fails after 60 s, and the installer boots the job out and takes the
# plist back, which is asserted instead.
echo "==> enrolled (the fixture's enrollment), then install.sh: the engine job"
[ -x "${LEM_FIXTURE:-}" ] || refuse "LEM_FIXTURE is not the installer fixture"
check "the enrollment fixture wrote an enrollment" "$LEM_FIXTURE" enroll
runtime=no
[ -f cmd/lem/enginelog_darwin.go ] && runtime=yes
LEM_VERIFIER=minisign LEM_DOWNLOAD_URL="$URL/v0.1.0" /bin/sh "$REL/v0.1.0/install.sh" </dev/null >"$OUTD/install-enrolled.log" 2>&1 &
ipid=$!
both=no
for _ in $(seq 1 90); do
  if [ "$(print_rc gg.lem.engine)" = 0 ]; then
    both=yes
    arow="$(row gg.lem.engine)"
    break
  fi
  kill -0 "$ipid" 2>/dev/null || break
  sleep 1
done
check "the engine's LaunchAgent loaded by lem install itself (gg.lem.engine row: [${arow:-}]), and no gg.lem.tmux" \
  bash -c '[ "$1" = yes ] && [ "$2" = 113 ]' _ "$both" "$(print_rc gg.lem.tmux)"
check "the engine plist lints and runs the versioned binary V/lem, not current/lem" bash -c '
  plutil -lint "$1" >/dev/null && test "$(plutil -extract ProgramArguments.0 raw "$1")" = "$2"' _ "$LA/gg.lem.engine.plist" "$LIB/0.1.0/lem"
check "the engine plist sets LEM_LOG_FILE, and nothing of tmux" bash -c '
  test "$(plutil -extract EnvironmentVariables.LEM_LOG_FILE raw "$1")" = "$2" && ! grep -qi tmux "$1"' _ \
  "$LA/gg.lem.engine.plist" "$HOME/.local/state/lem/engine.log"
wait "$ipid"
rc=$?
sed 's/^/    | /' "$OUTD/install-enrolled.log"
if [ "$runtime" = yes ]; then
  check "with the runtime half: install.sh exits 0, the engine is healthy" test "$rc" = 0
  check "the engine runs V/lem (launchctl list PID, ps)" bash -c 'p="$(launchctl list | awk -F "\t" "\$3 == \"gg.lem.engine\" {print \$1}")"; [ "$p" != - ] && ps -o comm= -p "$p" | grep -qx "$1"' _ "$LIB/0.1.0/lem"
  check "the engine wrote its own log, LEM_LOG_FILE" test -s "$HOME/.local/state/lem/engine.log"
  check "and lem install said the macOS lifetime text in place of the linger question" grep -q "macOS has no linger" "$OUTD/install-enrolled.log"

  # ---- the terminal holder, which the engine starts ----------------------------------------------
  # The engine started it when lem install started the engine: a launchd job
  # of its own that the engine's job does not take along. The terminal is
  # made through the holder's own client (the fixture): the engine's
  # terminals are not on it yet.
  echo "==> holder: started by the engine, a launchd job of its own"
  HDIR="$LIB/run/holder"
  HLOG="$HOME/.local/state/lem/holder.log"
  hrow() { row gg.lem.holder | cut -d' ' -f1; }
  epid() { launchctl list | awk -F '\t' '$3 == "gg.lem.engine" {print $1}'; }
  hup() { local p; p="$(hrow)"; [ -n "$p" ] && [ "$p" != - ] && [ -S "$HDIR/holder.sock" ]; }
  for _ in $(seq 1 30); do hup && break; sleep 1; done
  hpid="$(hrow)"
  check "the engine started gg.lem.holder in gui/$uid, and it runs [pid ${hpid:-none}]" \
    bash -c '[ "$1" = 0 ] && [ "$2" -gt 0 ] 2>/dev/null' _ "$(print_rc gg.lem.holder)" "$hpid"
  check "it is this release's lem, run as the holder on the socket in run/holder" \
    bash -c 'ps -o args= -p "$1" | grep -q -- "$2/0.1.0/lem pty-holder --terminal-memory=16777216 --machine-memory=536870912 $3/holder.sock"' _ "$hpid" "$LIB" "$HDIR"
  check "launchd is its parent, it is in no process group of the engine's, and it runs as this user" bash -c '
    [ "$(ps -o ppid= -p "$1" | tr -d " ")" = 1 ] && [ "$(ps -o pgid= -p "$1" | tr -d " ")" != "$(ps -o pgid= -p "$2" | tr -d " ")" ] &&
    [ "$(ps -o user= -p "$1" | tr -d " ")" = "$(id -un)" ]' _ "$hpid" "$(epid)"
  check "run/holder is a real directory, the runner's, mode 0700; the job's description in it lints" bash -c '
    [ -d "$1" ] && [ ! -L "$1" ] && test "$(stat -f "%Lp %Su" "$1")" = "700 $(id -un)" && plutil -lint "$1/gg.lem.holder.plist" >/dev/null' _ "$HDIR"
  check "the engine placed lem-open, and no xdg-open" bash -c '[ "$(readlink "$1/lem-open")" = 0.1.0/lem ] && [ ! -L "$2/.local/bin/xdg-open" ]' _ "$LIB" "$HOME"
  check "a program outside every terminal has no opener, and is told nothing else" bash -c 'out="$("$1/lem-open" https://a.example/ 2>&1)"; [ $? = 127 ] && [ -z "$out" ]' _ "$LIB"
  check "nothing of it in ~/Library/LaunchAgents: no login starts a holder" test ! -e "$LA/gg.lem.holder.plist"
  check "it answers its user" "$LEM_FIXTURE" holder-probe "$HDIR/holder.sock" answered
  # Root passes the directory's mode, so only the check of the peer stops it.
  check "a peer of another uid (root) gets no answer" sudo -n "$LEM_FIXTURE" holder-probe "$HDIR/holder.sock" refused
  check "the holder wrote its own log beside the engine's, mode 0600" bash -c '
    [ -s "$1" ] && test "$(stat -f "%Lp %Su" "$1")" = "600 $(id -un)" && grep -q "listening on" "$1"' _ "$HLOG"
  "$HOME/.local/bin/lem" status >"$OUTD/status-holder.log" 2>&1
  check "lem status: the holder's job runs, and the holder answers" bash -c '
    grep -q "gg.lem.holder: running, pid $2" "$1" && grep -q "terminal holder: answers, pid $2" "$1" && grep -q "terminal holder log: " "$1"' _ "$OUTD/status-holder.log" "$hpid"
  hterm="$("$LEM_FIXTURE" holder-term create 2>"$OUTD/holder-term.log")"
  hshell="$(pgrep -P "$hpid" | head -n 1)"
  check "a terminal made through its client runs a shell [${hterm:-no terminal}, shell pid ${hshell:-none}]" bash -c '
    [ "$1" -gt 0 ] 2>/dev/null && [ "$("$2" holder-term status "$3")" = running ]' _ "$hshell" "$LEM_FIXTURE" "$hterm"
  "$LEM_FIXTURE" holder-term type "$hterm" "echo \"\$BROWSER\" >$OUTD/browser.new; mv $OUTD/browser.new $OUTD/browser"$'\r' 2>>"$OUTD/holder-term.log"
  for _ in $(seq 1 30); do [ -e "$OUTD/browser" ] && break; sleep 1; done
  check "the shell has Lem's opener as BROWSER [$(cat "$OUTD/browser" 2>/dev/null)]" test "$(cat "$OUTD/browser" 2>/dev/null)" = "$LIB/lem-open"
  hsame() { [ "$(hrow)" = "$hpid" ] && kill -0 "$hpid" 2>/dev/null && kill -0 "$hshell" 2>/dev/null; }
  e0="$(epid)"
  launchctl kickstart -k "gui/$uid/gg.lem.engine" >/dev/null 2>&1
  for _ in 1 2 3 4 5 6 7 8 9 10; do e1="$(epid)"; [ -n "$e1" ] && [ "$e1" != - ] && [ "$e1" != "$e0" ] && break; sleep 1; done
  check "the engine's job restarted ($e0 -> $e1): the holder and its shell run on under the same PIDs" \
    bash -c '[ "$1" != "$2" ] && [ "$3" = "$4" ] && kill -0 "$4" && kill -0 "$5" && [ "$("$6" holder-term status "$7")" = running ]' _ \
    "$e0" "$e1" "$(hrow)" "$hpid" "$hshell" "$LEM_FIXTURE" "$hterm"
  launchctl bootout "gui/$uid/gg.lem.engine" >/dev/null 2>&1
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ "$(print_rc gg.lem.engine)" = 113 ] && break; sleep 1; done
  check "the engine's job booted out: the holder runs on, and answers" \
    bash -c '[ "$1" = 113 ] && [ "$2" = "$3" ] && "$4" holder-probe "$5" answered' _ "$(print_rc gg.lem.engine)" "$(hrow)" "$hpid" "$LEM_FIXTURE" "$HDIR/holder.sock"
  launchctl bootstrap "gui/$uid" "$LA/gg.lem.engine.plist"
  for _ in 1 2 3 4 5 6 7 8 9 10; do e1="$(epid)"; [ -n "$e1" ] && [ "$e1" != - ] && break; sleep 1; done
  sleep 3
  check "the engine that starts again finds the running holder and starts nothing" hsame
  # A holder that ended stays loaded and not running; the engine, which
  # watches it, loads the job again and a new holder runs.
  kill -TERM "$hpid"
  for _ in $(seq 1 60); do h2="$(hrow)"; [ -n "$h2" ] && [ "$h2" != - ] && [ "$h2" != "$hpid" ] && [ -S "$HDIR/holder.sock" ] && break; sleep 1; done
  check "after the holder ended, the engine starts a new one [pid $hpid -> ${h2:-none}]" \
    bash -c '[ "$1" -gt 0 ] 2>/dev/null && [ "$1" != "$2" ] && "$3" holder-probe "$4" answered' _ "$h2" "$hpid" "$LEM_FIXTURE" "$HDIR/holder.sock"
  # One holder and one shell for the rest of the run: the updates and the
  # rollback below must leave both.
  hpid="$h2"
  hterm="$("$LEM_FIXTURE" holder-term create 2>>"$OUTD/holder-term.log")"
  hshell="$(pgrep -P "$hpid" | head -n 1)"
  check "a shell in the new holder [shell pid ${hshell:-none}]" bash -c '[ "$1" -gt 0 ] 2>/dev/null' _ "$hshell"
else
  echo "note: the engine runtime half is not in this tree: lem engine run on darwin exits at start, so the health check fails; asserting the cleanup instead"
  check "without the runtime half: install.sh fails on the health check (exit 1)" \
    bash -c '[ "$1" = 1 ] && grep -q "is not healthy" "$2"' _ "$rc" "$OUTD/install-enrolled.log"
  check "and the engine's LaunchAgent is taken back: no plist, no job, nothing for the next login" \
    bash -c '[ ! -e "$1" ] && [ "$2" = 113 ]' _ "$LA/gg.lem.engine.plist" "$(print_rc gg.lem.engine)"
fi

# ---- lem update, rollback, status ------------------------------------------
# On the enrolled machine: an update whose engine never stays up is rolled
# back by the health check; the update again, healthy; lem status; lem
# update --rollback. The terminal holder keeps its PID through all of it.
engine_pid() { launchctl list | awk -F '\t' '$3 == "gg.lem.engine" {print $1}'; }
engine_exe() { local p; p="$(engine_pid)"; [ -n "$p" ] && [ "$p" != - ] && ps -o comm= -p "$p"; }
plist_prog() { plutil -extract ProgramArguments.0 raw "$LA/gg.lem.engine.plist" 2>/dev/null; }
if [ "$runtime" = yes ] && [ "$(print_rc gg.lem.engine)" = 0 ]; then
  echo "==> lem update to 0.2.0 with its engine killed whenever it appears: rolled back"
  # launchd's crash loop, forced: every 0.2.0 engine is SIGKILLed at once, so
  # the job never keeps a PID for the health check's 20 s.
  ( while :; do pkill -9 -f "$LIB/0.2.0/lem engine run" >/dev/null 2>&1; sleep 0.3; done ) &
  killer=$!
  "$HOME/.local/bin/lem" update --from "$REL/v0.2.0" </dev/null >"$OUTD/update-unhealthy.log" 2>&1
  rc=$?
  kill "$killer" 2>/dev/null
  wait "$killer" 2>/dev/null
  sed 's/^/    | /' "$OUTD/update-unhealthy.log"
  check "the unhealthy update failed (exit 1) and rolled back to 0.1.0" \
    bash -c '[ "$1" = 1 ] && grep -q "is not healthy" "$2" && grep -q "rolled back to 0.1.0" "$2"' _ "$rc" "$OUTD/update-unhealthy.log"
  check "current is 0.1.0 again, 0.2.0 kept for diagnosis" bash -c '[ "$(readlink "$1/current")" = 0.1.0 ] && [ -x "$1/0.2.0/lem" ]' _ "$LIB"
  check "the engine plist names 0.1.0/lem again, and launchd runs it" \
    bash -c '[ "$1" = "$3" ] && [ "$2" = "$3" ]' _ "$(plist_prog)" "$(engine_exe)" "$LIB/0.1.0/lem"

  echo "==> lem update to 0.2.0 again, healthy"
  "$HOME/.local/bin/lem" update --from "$REL/v0.2.0" </dev/null >"$OUTD/update.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/update.log"
  check "lem update: exit 0, updated from 0.1.0 to 0.2.0" bash -c '[ "$1" = 0 ] && grep -q "updated from 0.1.0 to 0.2.0" "$2"' _ "$rc" "$OUTD/update.log"
  check "the engine plist was re-rendered to 0.2.0/lem, and launchd runs that" \
    bash -c '[ "$1" = "$3" ] && [ "$2" = "$3" ] && plutil -lint "$4" >/dev/null' _ "$(plist_prog)" "$(engine_exe)" "$LIB/0.2.0/lem" "$LA/gg.lem.engine.plist"

  echo "==> lem status"
  "$HOME/.local/bin/lem" status >"$OUTD/status.log" 2>&1
  sed 's/^/    | /' "$OUTD/status.log"
  check "lem status: the installation, the engine's launchd row with its PID, no gg.lem.tmux, the lifetime line, the engine log" bash -c '
    grep -q "installation: $2 (version 0.2.0, previous 0.1.0)" "$1" && grep -q "gg.lem.engine: running, pid $3\$" "$1" &&
    ! grep -q "gg.lem.tmux" "$1" && grep -q "macOS has no linger" "$1" && grep -q "engine log: $4\$" "$1"' _ \
    "$OUTD/status.log" "$LIB" "$(engine_pid)" "$HOME/.local/state/lem/engine.log"

  echo "==> lem update --rollback"
  "$HOME/.local/bin/lem" update --rollback </dev/null >"$OUTD/rollback.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/rollback.log"
  check "lem update --rollback: exit 0, 0.1.0 current, its plist, launchd runs it" \
    bash -c '[ "$1" = 0 ] && grep -q "rolled back from 0.2.0 to 0.1.0" "$2" && [ "$(readlink "$3/current")" = 0.1.0 ] && [ "$4" = "$6" ] && [ "$5" = "$6" ]' _ \
    "$rc" "$OUTD/rollback.log" "$LIB" "$(plist_prog)" "$(engine_exe)" "$LIB/0.1.0/lem"

  # "lem" turned off in Login Items is the
  # job unloaded with its plist in place; the runner has no GUI to toggle,
  # so the job is booted out by hand. lem update and --rollback switch the
  # version and re-render the plist, but leave the engine off and say so.
  echo "==> the engine off (booted out, as Login Items does): lem update, then --rollback, leave it off"
  launchctl bootout "gui/$uid/gg.lem.engine" >/dev/null 2>&1
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ "$(print_rc gg.lem.engine)" = 113 ] && break; sleep 1; done
  "$HOME/.local/bin/lem" update --from "$REL/v0.2.0" </dev/null >"$OUTD/update-off.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/update-off.log"
  check "lem update while off: exit 0, 0.2.0 current and in the plist, the engine not loaded, no health check, the message" \
    bash -c '[ "$1" = 0 ] && grep -q "updated from 0.1.0 to 0.2.0" "$2" && grep -q "Lem is turned off in System Settings > General > Login Items & Extensions" "$2" &&
      ! grep -q "checking that version" "$2" && [ "$(readlink "$3/current")" = 0.2.0 ] && [ "$4" = "$3/0.2.0/lem" ] && [ "$5" = 113 ]' _ \
    "$rc" "$OUTD/update-off.log" "$LIB" "$(plist_prog)" "$(print_rc gg.lem.engine)"
  "$HOME/.local/bin/lem" status >"$OUTD/status-off.log" 2>&1
  check "lem status while off: off in Login Items" grep -q "gg.lem.engine: not loaded: off in Login Items" "$OUTD/status-off.log"
  "$HOME/.local/bin/lem" update --rollback </dev/null >"$OUTD/rollback-off.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/rollback-off.log"
  check "lem update --rollback while off: exit 0, 0.1.0 current and in the plist, the engine still not loaded" \
    bash -c '[ "$1" = 0 ] && grep -q "rolled back from 0.2.0 to 0.1.0" "$2" && grep -q "Login Items & Extensions" "$2" &&
      [ "$(readlink "$3/current")" = 0.1.0 ] && [ "$4" = "$3/0.1.0/lem" ] && [ "$5" = 113 ]' _ \
    "$rc" "$OUTD/rollback-off.log" "$LIB" "$(plist_prog)" "$(print_rc gg.lem.engine)"
  # Turned back on: launchd loads the plist, which names 0.1.0.
  launchctl bootstrap "gui/$uid" "$LA/gg.lem.engine.plist"
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -n "$(engine_exe)" ] && break; sleep 1; done
  check "turned on again: launchd runs 0.1.0/lem" test "$(engine_exe)" = "$LIB/0.1.0/lem"

  check "the terminal holder and its shell kept their PIDs through the updates and the rollback" hsame
else
  bad "lem update on macOS: no healthy enrolled engine to update (runtime $runtime)"
fi

# ---- uninstall typed in a terminal of Lem's: it continues detached ------------------------------
# "Inside Lem" is the process ancestry reaching the holder's job. The shell's
# lem re-runs the uninstall in its own session (setsid), which outlives the
# bootout of the holder that ends the shell, and finishes the job.
echo "==> lem uninstall --yes typed in a terminal of the holder: the detached re-run"
if [ -n "${hterm:-}" ]; then
  "$LEM_FIXTURE" holder-term type "$hterm" "$HOME/.local/bin/lem uninstall --yes >$OUTD/inside.log 2>&1; sleep 30"$'\r' 2>>"$OUTD/holder-term.log"
  for _ in $(seq 1 90); do
    [ "$(print_rc gg.lem.engine)" = 113 ] && [ ! -e "$LIB" ] && break
    sleep 1
  done
  sed 's/^/    | /' "$OUTD/inside.log"
  relog="$(sed -n 's/^  tail -f //p' "$OUTD/inside.log" | head -n 1)"
  [ -n "$relog" ] && [ -f "$relog" ] && cp "$relog" "$OUTD/inside-rerun.log" && sed 's/^/    re-run | /' "$relog"
  check "the terminal's lem said it continues detached, with its log in ~/Library/Logs" \
    bash -c 'grep -q "continues outside it, detached" "$1" && case "$2" in "$3"/Library/Logs/lem-uninstall-*.log) true ;; *) false ;; esac' _ "$OUTD/inside.log" "$relog" "$HOME"
  check "the detached re-run finished the uninstall after its own terminal ended" \
    bash -c '[ -f "$1" ] && grep -q "Lem is uninstalled" "$1"' _ "$relog"
else
  bad "uninstall typed in a terminal: no terminal of the holder to type in"
  "$HOME/.local/bin/lem" uninstall --yes >"$OUTD/inside.log" 2>&1
fi
# The engine made run/copy (its program-copy FIFOs) at its start; uninstall
# must take it, or run/ and the library stay ("kept ...: it still holds
# files the installer did not write").
check "lem uninstall after the enrolled run: both jobs gone, the library gone, the state directory kept" \
  bash -c '[ "$1" = 113 ] && [ "$2" = 113 ] && [ ! -e "$3" ] && [ -f "$4" ]' _ \
  "$(print_rc gg.lem.tmux)" "$(print_rc gg.lem.engine)" "$LIB" "$HOME/.local/state/lem/enrollment.json"
# The engine started the holder with no record of it; uninstall boots it
# out all the same, and its directory in run/ goes with the library.
check "and the terminal holder: its job booted out, no holder process, no shell of its" \
  bash -c '[ "$1" = 113 ] && ! pgrep -f "lem pty-holder" >/dev/null && ! kill -0 "${2:-0}" 2>/dev/null' _ "$(print_rc gg.lem.holder)" "${hshell:-}"
[ -e "$LIB" ] && ls -laR "$LIB" | sed 's/^/    left | /'

# ---- from v0.1.11, the last release that kept its terminals in tmux ------------------------
# A Mac installed by v0.1.11 (the release tmux-0.0.11, built from its published source): its own
# lem update refuses this tree's release; a failed update rolls back with gg.lem.tmux untouched;
# install.sh retires gg.lem.tmux once the new engine is healthy, saying so first; --rollback to it
# is refused without tmux and done with it; this tree's lem uninstall removes it.
if [ -d "$REL/tmux-0.0.11" ]; then
  echo "==> tmuxera: v0.1.11's install.sh (the release tmux-0.0.11)"
  TSOCK="$LIB/run/tmux.sock"
  SD="$HOME/.local/state/lem"
  tmuxpid() { row gg.lem.tmux | cut -d' ' -f1; }
  rm -rf "$SD"
  check "tmuxera: the enrollment fixture wrote an enrollment" "$LEM_FIXTURE" enroll
  keys0="$(cd "$SD" && shasum -a 256 enrollment.json identity.key 2>&1)"
  LEM_VERIFIER=minisign LEM_DOWNLOAD_URL="$URL/tmux-0.0.11" /bin/sh "$REL/tmux-0.0.11/install.sh" </dev/null >"$OUTD/tmux-install-old.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/tmux-install-old.log"
  check "tmuxera: v0.1.11's install.sh installed 0.0.11 (exit 0), its engine running" \
    bash -c '[ "$1" = 0 ] && [ "$2" = "$3/0.0.11/lem" ]' _ "$rc" "$(engine_exe)" "$LIB"
  tpid="$(tmuxpid)"
  check "tmuxera: gg.lem.tmux runs (PID ${tpid:-none})" bash -c '[ "$1" -gt 0 ] 2>/dev/null' _ "$tpid"
  tmux -N -S "$TSOCK" new-session -d -s lemtx 'sleep 1000000'
  tshell="$(tmux -N -S "$TSOCK" display-message -p -t lemtx '#{pane_pid}' 2>/dev/null)"
  check "tmuxera: a shell in the old terminal server (pane ${tshell:-none})" bash -c '[ "$1" -gt 0 ] 2>/dev/null' _ "$tshell"
  talive() { [ "$(tmuxpid)" = "$tpid" ] && kill -0 "$tshell" 2>/dev/null; }

  echo "==> tmuxera: v0.1.11's own lem update against this tree's release"
  # From the directory: lem update fetches with Go, which here trusts the system's certificates only.
  "$HOME/.local/bin/lem" update --from "$REL/v0.2.0" </dev/null >"$OUTD/tmux-old-update.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/tmux-old-update.log"
  check "tmuxera: refused (a newer manifest format), and 0.0.11 stays, its engine and terminal server running" \
    bash -c '[ "$1" != 0 ] && grep -q "newer manifest format than this lem can read" "$2" && [ "$(readlink "$3/current")" = 0.0.11 ] && [ "$4" = "$3/0.0.11/lem" ]' _ \
    "$rc" "$OUTD/tmux-old-update.log" "$LIB" "$(engine_exe)"
  check "tmuxera: ... the shell in the old terminal server still runs" talive

  echo "==> tmuxera: install.sh of 0.2.0 with its engine killed whenever it appears: rolled back"
  ( while :; do pkill -9 -f "$LIB/0.2.0/lem engine run" >/dev/null 2>&1; sleep 0.3; done ) &
  killer=$!
  LEM_VERIFIER=minisign LEM_DOWNLOAD_URL="$URL/v0.2.0" /bin/sh "$REL/v0.2.0/install.sh" </dev/null >"$OUTD/tmux-unhealthy.log" 2>&1
  rc=$?
  kill "$killer" 2>/dev/null
  wait "$killer" 2>/dev/null
  sed 's/^/    | /' "$OUTD/tmux-unhealthy.log"
  check "tmuxera: the unhealthy update failed and rolled back to 0.0.11, without retiring gg.lem.tmux" \
    bash -c '[ "$1" != 0 ] && grep -q "rolled back to 0.0.11" "$2" && ! grep -q "Retiring gg.lem.tmux.plist" "$2" && [ "$(readlink "$3/current")" = 0.0.11 ]' _ \
    "$rc" "$OUTD/tmux-unhealthy.log" "$LIB"
  check "tmuxera: ... gg.lem.tmux kept its PID and its plist, and the shell runs" bash -c '[ -f "$1/gg.lem.tmux.plist" ]' _ "$LA" &&
    check "tmuxera: ... the shell in the old terminal server survived" talive

  echo "==> tmuxera: install.sh of 0.2.0, healthy: gg.lem.tmux retired"
  LEM_VERIFIER=minisign LEM_DOWNLOAD_URL="$URL/v0.2.0" /bin/sh "$REL/v0.2.0/install.sh" </dev/null >"$OUTD/tmux-install-new.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/tmux-install-new.log"
  check "tmuxera: install.sh of 0.2.0 over 0.0.11: exit 0, 0.2.0 running" bash -c '[ "$1" = 0 ] && [ "$2" = "$3/0.2.0/lem" ]' _ "$rc" "$(engine_exe)" "$LIB"
  check "tmuxera: it said so before the update, and retired it after the health check" bash -c '
    s="$(grep -n "terminal server of an earlier Lem" "$1" | head -n 1 | cut -d: -f1)"; h="$(grep -n "checking that version 0.2.0 is healthy" "$1" | head -n 1 | cut -d: -f1)"
    r="$(grep -n "Retiring gg.lem.tmux.plist" "$1" | head -n 1 | cut -d: -f1)"
    [ -n "$s" ] && [ -n "$h" ] && [ -n "$r" ] && [ "$s" -lt "$h" ] && [ "$h" -lt "$r" ]' _ "$OUTD/tmux-install-new.log"
  check "tmuxera: gg.lem.tmux booted out, its plist, tmux.conf and socket gone, its shell ended" bash -c '
    [ "$(launchctl print "gui/$1/gg.lem.tmux" >/dev/null 2>&1; echo $?)" = 113 ] && [ ! -e "$2/gg.lem.tmux.plist" ] &&
    [ ! -e "$HOME/.config/lem/tmux.conf" ] && [ ! -e "$3" ] && ! kill -0 "$4" 2>/dev/null' _ "$uid" "$LA" "$TSOCK" "$tshell"
  check "tmuxera: the enrollment and the device key are unchanged" test "$(cd "$SD" && shasum -a 256 enrollment.json identity.key 2>&1)" = "$keys0"

  echo "==> tmuxera: --rollback to 0.0.11 without tmux on PATH: refused"
  e0="$(engine_pid)"
  PATH=/usr/bin:/bin:/usr/sbin:/sbin "$HOME/.local/bin/lem" update --rollback </dev/null >"$OUTD/tmux-rollback-notmux.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/tmux-rollback-notmux.log"
  check "tmuxera: refused, saying why; 0.2.0 stays, its engine not restarted" bash -c '
    [ "$1" != 0 ] && grep -q "keeps Lem.s terminals in tmux" "$2" && [ "$(readlink "$3/current")" = 0.2.0 ] && [ "$4" = "$5" ]' _ \
    "$rc" "$OUTD/tmux-rollback-notmux.log" "$LIB" "$(engine_pid)" "$e0"

  echo "==> tmuxera: --rollback to 0.0.11 with tmux"
  "$HOME/.local/bin/lem" update --rollback </dev/null >"$OUTD/tmux-rollback.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/tmux-rollback.log"
  check "tmuxera: rolled back to 0.0.11, its engine running, gg.lem.tmux placed again and running" bash -c '
    [ "$1" = 0 ] && [ "$(readlink "$2/current")" = 0.0.11 ] && [ "$3" = "$2/0.0.11/lem" ] && [ -f "$4/gg.lem.tmux.plist" ] &&
    p="$(launchctl list | awk -F "\t" "\$3 == \"gg.lem.tmux\" {print \$1}")" && [ "$p" != - ] && [ -n "$p" ]' _ "$rc" "$LIB" "$(engine_exe)" "$LA"

  echo "==> tmuxera: this tree's lem uninstall --yes"
  "$LIB/0.2.0/lem" uninstall --yes </dev/null >"$OUTD/tmux-uninstall.log" 2>&1
  rc=$?
  sed 's/^/    | /' "$OUTD/tmux-uninstall.log"
  check "tmuxera: uninstalled, saying it stops gg.lem.tmux.plist: no Lem job, plist, socket or library left" bash -c '
    [ "$1" = 0 ] && grep -q "It also stops gg.lem.tmux.plist" "$2" &&
    for l in gg.lem.engine gg.lem.tmux gg.lem.holder; do [ "$(launchctl print "gui/$3/$l" >/dev/null 2>&1; echo $?)" = 113 ] || exit 1; done
    ! ls "$4" 2>/dev/null | grep -q "^gg\.lem\." && [ ! -e "$5" ]' _ "$rc" "$OUTD/tmux-uninstall.log" "$uid" "$LA" "$LIB"
else
  bad "tmuxera: no tmux-0.0.11 release in $REL (e2e/macos/make-releases.sh got no TMUX_SRC)"
fi

echo "install-test: $n checks, $fails failed"
[ "$fails" = 0 ]
