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
# R-10 on macOS (ADR-0008 P3.4): a release installed the way a Mac user
# installs it, `curl -fsSL …/install.sh | sh`, on a fresh GitHub-hosted
# macOS VM ONLY. Two callers run the same steps:
#
#   - release-verify.yml, for a published release that lists the darwin
#     tarball: install.sh and the assets from GitHub, the production key;
#   - macos-installer.yml, now, for the TEST releases (test key A) served
#     over HTTPS on 127.0.0.1, so that every step has run before the gate
#     opens.
#
#   shipped-test.sh --install-sh URL --version X.Y.Z --keys KEYID
#                   [--test-build] [--mirror URL]
#                   [--update-mirror URL --update-version X.Y.Z]
#
# --mirror is the LEM_DOWNLOAD_URL install.sh is given (none: GitHub's
# release of that version). With --update-mirror, lem update fetches that
# newer release over HTTPS (Go's TLS, the macOS trust store) and is rolled
# back; without, lem update --check and lem update --version check the
# installed release against GitHub (release-verify), or against --mirror
# (macos-installer.yml runs that path too). --keys is what `lem version --keys`
# must print. Nothing enrols (--no-enroll): no control plane is reachable.
#
# Steps: install.sh piped from curl -> lem install --no-enroll (exit 3, the
# enrollment pending); the installed lem is the version, pins exactly the
# key, carries no quarantine attribute, has the linker's ad-hoc signature and
# runs; gg.lem.tmux runs, no engine plist; lem status; the update (and its
# rollback) or the checks; lem uninstall --yes, after which nothing of Lem's
# but what uninstall keeps is left.
#
# The guard is install-test.sh's (ADR-0008 §9.2): a GitHub-hosted runner, a
# root-owned marker naming this boot and this run, macOS, and a VM where Lem
# was never installed. Never run it on a developer's Mac. Plain bash 3.2.
# ---------------------------------------------------------------------------

set -u

marker=/etc/lem-installer-test
refuse() { echo "shipped-test: refusing: $*" >&2; exit 2; }
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "${GITHUB_ACTIONS:-}" = true ] ||
  refuse "not a GitHub-hosted runner (RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-}, GITHUB_ACTIONS=${GITHUB_ACTIONS:-})"
[ "$(uname -s)" = Darwin ] && sw_vers -productVersion >/dev/null 2>&1 || refuse "not macOS"
[ -f "$marker" ] && [ ! -L "$marker" ] && [ "$(stat -f %u "$marker")" = 0 ] || refuse "no root-owned $marker (the job's first step writes it)"
boot="$(sysctl -n kern.bootsessionuuid)"
[ "$(sed -n 1p "$marker")" = "boot $boot" ] && [ "$(sed -n 2p "$marker")" = "run ${GITHUB_RUN_ID:-}" ] ||
  refuse "$marker is not this boot's and this run's"

INSTALL_SH='' V='' KEYS='' TEST_BUILD=no MIRROR='' UMIRROR='' U=''
while [ $# -gt 0 ]; do
  case "$1" in
    --install-sh) INSTALL_SH="${2:-}"; shift 2 ;;
    --version) V="${2:-}"; shift 2 ;;
    --keys) KEYS="${2:-}"; shift 2 ;;
    --test-build) TEST_BUILD=yes; shift ;;
    --mirror) MIRROR="${2:-}"; shift 2 ;;
    --update-mirror) UMIRROR="${2:-}"; shift 2 ;;
    --update-version) U="${2:-}"; shift 2 ;;
    *) refuse "unknown argument $1" ;;
  esac
done
case "$INSTALL_SH" in https://?*) ;; *) refuse "--install-sh must be an https:// URL" ;; esac
[ -n "$V" ] && [ -n "$KEYS" ] || refuse "--version and --keys are required"
[ -z "$UMIRROR" ] || [ -n "$U" ] || refuse "--update-mirror needs --update-version"

uid="$(id -u)"
LIB="$HOME/.local/lib/lem"
LA="$HOME/Library/LaunchAgents"
STATE="$HOME/.local/state/lem"
OUTD="${LEM_MACOS_OUT:-$PWD/macos-out}"
mkdir -p "$OUTD"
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
tmux_pid() { launchctl list | awk -F '\t' '$3 == "gg.lem.tmux" {print $1}'; }
show() { sed 's/^/    | /' "$1"; }
lem() { "$HOME/.local/bin/lem" "$@"; }
# no_quarantine DIR: no file under DIR carries com.apple.quarantine.
no_quarantine() { ! xattr -lr "$1" 2>/dev/null | grep -q 'com\.apple\.quarantine'; }

echo "==> macOS $(sw_vers -productVersion), $(uname -m), uid $uid; release $V from $INSTALL_SH${MIRROR:+ (assets: $MIRROR)}"
echo "    tmux $(command -v tmux), minisign $(command -v minisign), openssl $(command -v openssl): $(openssl version)"
# Fresh: nothing installed, never enrolled. (A state directory without an
# enrollment, left by an earlier --no-enroll run of this script, is fine:
# uninstall keeps it, and nothing here enrols.)
[ "$(print_rc gg.lem.tmux)" = 113 ] && [ "$(print_rc gg.lem.engine)" = 113 ] && [ ! -e "$LIB" ] && [ ! -e "$STATE/enrollment.json" ] ||
  refuse "Lem is installed or enrolled here: not the fresh VM this needs"

# ---- curl | sh, as a user runs it -----------------------------------------------------
echo "==> curl -fsSL $INSTALL_SH | sh -s -- --version v$V --no-enroll"
curl -fsSL "$INSTALL_SH" | env ${MIRROR:+"LEM_DOWNLOAD_URL=$MIRROR"} sh -s -- --version "v$V" --no-enroll >"$OUTD/curl-sh.log" 2>&1
rc="${PIPESTATUS[1]}"
show "$OUTD/curl-sh.log"
check "curl | sh: installed, enrollment pending (exit 3)" test "$rc" = 3
check "install.sh verified release $V with the pinned key" grep -q "verified release $V " "$OUTD/curl-sh.log"
bin="$LIB/$V/lem"
check "~/.local/bin/lem runs and is lem $V" bash -c '"$1" version | sed -n 1p | grep -q "^lem $2 (commit [0-9a-f]\{40\})$"' _ "$HOME/.local/bin/lem" "$V"
check "it pins exactly the key $KEYS" test "$(lem version --keys)" = "$KEYS"
if [ "$TEST_BUILD" = yes ]; then
  check "it is the test build it should be" bash -c '"$1" version | grep -q "TEST BUILD"' _ "$bin"
else
  check "it is no test build" bash -c '! "$1" version | grep -q "TEST BUILD"' _ "$bin"
fi
# ADR-0008 §3: curl writes no quarantine, tar copies none, so Gatekeeper
# never assesses the binary; the Go linker's ad-hoc signature is what lets
# Apple silicon execute it.
check "nothing under $LIB/$V carries com.apple.quarantine" no_quarantine "$LIB/$V"
codesign -dvvv "$bin" >"$OUTD/codesign.txt" 2>&1
show "$OUTD/codesign.txt"
check "lem has the Go linker's ad-hoc signature (adhoc, linker-signed), and it verifies" bash -c '
  grep -q "flags=0x20002(adhoc,linker-signed)" "$1" && grep -qx "Signature=adhoc" "$1" && codesign --verify --strict "$2"' _ "$OUTD/codesign.txt" "$bin"
echo "    spctl --assess (informational: it rejects ad-hoc code, and matters only for quarantined files): $(spctl --assess --type execute "$bin" 2>&1)"
check "gg.lem.tmux is loaded and runs" bash -c '[ "$1" = 0 ] && [ "$2" -gt 0 ] 2>/dev/null' _ "$(print_rc gg.lem.tmux)" "$(tmux_pid)"
tpid="$(tmux_pid)"
check "not enrolled: no engine plist, no engine job" bash -c '[ ! -e "$1" ] && [ "$2" = 113 ]' _ "$LA/gg.lem.engine.plist" "$(print_rc gg.lem.engine)"

lem status >"$OUTD/status.log" 2>&1
show "$OUTD/status.log"
check "lem status: version $V, gg.lem.tmux running with its PID, gg.lem.engine not loaded, the lifetime line" bash -c '
  grep -q "(version $2" "$1" && grep -q "gg.lem.tmux: running, pid $3\$" "$1" && grep -q "gg.lem.engine: not loaded" "$1" &&
  grep -q "macOS has no linger" "$1"' _ "$OUTD/status.log" "$V" "$tpid"

# ---- lem update -------------------------------------------------------------------------
if [ -n "$UMIRROR" ]; then
  echo "==> lem update from $UMIRROR ($V -> $U), then lem update --rollback"
  LEM_DOWNLOAD_URL="$UMIRROR" lem update --check </dev/null >"$OUTD/update-check.log" 2>&1
  rc=$?
  show "$OUTD/update-check.log"
  check "lem update --check over HTTPS: $U is available" bash -c '[ "$1" = 0 ] && grep -q "release $2 " "$3" && grep -q "an update is available" "$3"' _ "$rc" "$U" "$OUTD/update-check.log"
  LEM_DOWNLOAD_URL="$UMIRROR" lem update </dev/null >"$OUTD/update.log" 2>&1
  rc=$?
  show "$OUTD/update.log"
  check "lem update: exit 0, updated from $V to $U, current $U" bash -c '
    [ "$1" = 0 ] && grep -q "updated from $2 to $3" "$4" && [ "$(readlink "$5/current")" = "$3" ]' _ "$rc" "$V" "$U" "$OUTD/update.log" "$LIB"
  check "nothing under $LIB/$U carries com.apple.quarantine (Go's net/http sets none)" no_quarantine "$LIB/$U"
  check "the update placed no engine plist (not enrolled) and left the terminal server alone" bash -c '
    [ ! -e "$1" ] && [ "$2" = "$3" ]' _ "$LA/gg.lem.engine.plist" "$(tmux_pid)" "$tpid"
  lem update --rollback </dev/null >"$OUTD/rollback.log" 2>&1
  rc=$?
  show "$OUTD/rollback.log"
  check "lem update --rollback: exit 0, back to $V" bash -c '
    [ "$1" = 0 ] && grep -q "rolled back from $3 to $2" "$4" && [ "$(readlink "$5/current")" = "$2" ]' _ "$rc" "$V" "$U" "$OUTD/rollback.log" "$LIB"
else
  # Against GitHub (no --mirror), or the --mirror install.sh used: the
  # same release again.
  echo "==> lem update --check and lem update --version v$V, against ${MIRROR:-GitHub}"
  env ${MIRROR:+"LEM_DOWNLOAD_URL=$MIRROR"} "$HOME/.local/bin/lem" update --check </dev/null >"$OUTD/update-check.log" 2>&1
  rc=$?
  show "$OUTD/update-check.log"
  check "lem update --check: exit 0, the latest release fetched and verified, $V installed" bash -c '
    [ "$1" = 0 ] && grep -q "installed: $2\$" "$3"' _ "$rc" "$V" "$OUTD/update-check.log"
  env ${MIRROR:+"LEM_DOWNLOAD_URL=$MIRROR"} "$HOME/.local/bin/lem" update --version "v$V" </dev/null >"$OUTD/update.log" 2>&1
  rc=$?
  show "$OUTD/update.log"
  check "lem update --version v$V: fetched and verified, already installed (exit 0)" bash -c '
    [ "$1" = 0 ] && grep -q "version $2 is already installed" "$3"' _ "$rc" "$V" "$OUTD/update.log"
fi
check "the terminal server was not restarted (same PID)" test "$(tmux_pid)" = "$tpid"

# ---- lem uninstall ----------------------------------------------------------------------
lem uninstall --yes </dev/null >"$OUTD/uninstall.log" 2>&1
rc=$?
show "$OUTD/uninstall.log"
check "lem uninstall --yes: exit 0, both jobs gone (print exits 113), no tmux server" bash -c '
  [ "$1" = 0 ] && [ "$2" = 113 ] && [ "$3" = 113 ] && ! kill -0 "$4" 2>/dev/null' _ "$rc" "$(print_rc gg.lem.tmux)" "$(print_rc gg.lem.engine)" "$tpid"
check "nothing of Lem is left in ~/Library/LaunchAgents, ~/.local/lib or ~/.local/bin" bash -c '
  ! ls "$1" 2>/dev/null | grep -q "^gg\.lem\." && [ ! -e "$2" ] && [ ! -e "$3" ] && [ ! -L "$3" ]' _ "$LA" "$LIB" "$HOME/.local/bin/lem"

echo "shipped-test: $n checks, $fails failed"
[ "$fails" = 0 ]
