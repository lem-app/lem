#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# The installer cases against a real systemd --user, run
# by lem-installer-test-entry (entry.sh) as root, which has made the
# throwaway user LEM_T_USER; every installer command runs as that user, in
# a real logind session (su -l, pam_systemd). Releases are the TEST
# releases of /srv/releases (make-releases.sh), served over HTTPS at
# https://127.0.0.1:8443/ by lem-release-server.service.
#
#   bootstrap   install.sh against hostile downloads, its preconditions
#               (root, no OpenSSL 3, FIPS), the minisign and wget paths, and
#               truncation at every line
#   fresh       install.sh, then lem install, onto an enrolled machine:
#               units, links, the engine healthy, nothing outside HOME
#   reinstall   the same version again: nothing restarted; a unit
#               the user edited is kept; --enable-linger
#   plugin      with Claude Code there, lem install --no-plugin adds
#               nothing, and in the chain no update does after it; without
#               that no, lem update adds Lem's plugin and says what it
#               changed, an engine that starts adds it to an OpenCode that
#               came since, and what the user took out stays out; uninstall
#               gives the settings back byte for byte and leaves no link
#   chain       install over an older version, update with a changed unit,
#               --rollback, a crash-looping release, a downgrade,
#               format-change consent and the rollback floor, the terminal
#               surviving it all
#   uninstall   canaries survive; nothing of Lem is left; linger as it was
#   one command a line from Add machine enrols in one run with no terminal
#               and leaves its token nowhere; the bare line at a terminal
#               shows a link and QR code there only; without one it stops
#               with exit 3 and the command that finishes it
#   tmuxera     a machine installed by v0.1.11, the last release that kept
#               its terminals in tmux (built from its own source): its lem
#               update refuses this tree's release (lem-release v3) and
#               changes nothing; a failed update rolls back with the tmux
#               unit untouched; install.sh retires lem-tmux.service once the
#               new engine is healthy, saying so first; --rollback to it
#               refused without tmux and done with it; uninstall removes a
#               tmux unit an earlier version left
#   rc          a machine installed by v0.2.0-rc.1 (the holder, and still
#               the tmux unit): its lem update refuses this tree's release;
#               install.sh retires the tmux unit, the holder's terminal
#               living on
# ---------------------------------------------------------------------------

set -uo pipefail

U="$LEM_T_USER"
H="$LEM_T_HOME"
UIDN="$(id -u "$U")"
RUN="/run/user/$UIDN"
REL=/srv/releases
URL=https://127.0.0.1:8443
LIB="$H/.local/lib/lem"
UNITS="$H/.config/systemd/user"
LOG=/var/log/lem-release-server.log
TOOLS=/usr/local/lib/lem-installer-test
fails=0
passes=0
ok() { echo "ok   $1"; passes=$((passes + 1)); }
diag_on_fail=0
diagged=0
# The first lifecycle failure prints the diagnostics (diag, below) at once,
# while the state that failed is still there.
bad() {
  echo "FAIL $1" >&2
  fails=$((fails + 1))
  if [ "$diag_on_fail" = 1 ] && [ "$diagged" = 0 ]; then
    diagged=1
    diag >&2
  fi
}
# On a failure: what a log reader needs to tell the harness from the product.
diag() {
  echo "==> diagnostics (a case failed)"
  local u="su -l $U -c"
  {
    echo "--- loginctl list-sessions / show-user"
    loginctl list-sessions --no-pager 2>&1
    loginctl show-user "$UIDN" --no-pager 2>&1 | grep -E '^(State|Linger|Sessions|RuntimePath)='
    echo "--- $RUN"
    ls -la "$RUN" "$RUN/systemd" 2>&1 | head -20
    echo "--- systemctl status user@$UIDN.service"
    systemctl status "user@$UIDN.service" --no-pager -n 20 2>&1
    echo "--- systemctl --user (as the user): is-system-running, status of Lem's units, show"
    $u 'systemctl --user is-system-running; systemctl --user status lem-engine.service --no-pager -n 30;
      systemctl --user show lem-engine.service -p ActiveState -p SubState -p Result -p NRestarts -p MainPID -p ExecMainCode -p ExecMainStatus' </dev/null 2>&1
    echo "--- the rendered units"
    cat "$UNITS/lem-engine.service" 2>&1
    # In a runtime directory of its own: systemd 249 binds the socket of the manager it makes
    # for the test over the live user manager's, which then answers nobody, and every case
    # after the first failure would fail with it.
    echo "--- systemd-analyze --user verify (as the user)"
    $u "d=\$(mktemp -d) && XDG_RUNTIME_DIR=\$d systemd-analyze --user verify $UNITS/lem-engine.service; rm -rf \"\$d\"" </dev/null 2>&1
    echo "--- the library"
    ls -la "$LIB" 2>&1
    cat "$LIB/install.json" 2>&1 | head -60
    echo "--- the engine's state directory"
    ls -la "$H/.local/state/lem" 2>&1
    echo "--- journal of the user's processes (last 150 lines)"
    journalctl --no-pager _UID="$UIDN" -n 150 2>&1
    echo "--- journal of the user manager (last 60 lines)"
    journalctl --no-pager -u "user@$UIDN.service" -n 60 2>&1
    echo "--- system journal, errors (last 60 lines)"
    journalctl --no-pager -p warning -n 60 2>&1
  } | sed 's/^/  | /'
}
check() { # name, command...
  local name="$1"
  shift
  if "$@"; then ok "$name"; else bad "$name"; fi
}
note() { echo "     $*"; }

# as_user CMD...: CMD as the throwaway user, in a new login session (su -l
# opens a PAM session; pam_systemd registers it with logind), stdin
# /dev/null (non-interactive, as `curl | sh` is). Output to OUT.
OUT=/var/tmp/lemt.out
as_user() {
  su -l "$U" -c "$(printf '%q ' "$@")" </dev/null >"$OUT" 2>&1
}
as_user_stdin() { su -l "$U" -c "$(printf '%q ' "$@")" >"$OUT" 2>&1; }
said() { grep -qF -- "$1" "$OUT"; }
show() { su -l "$U" -c "systemctl --user show $1 --property=$2 --value" </dev/null 2>/dev/null; }
# As the user: root in the container has no CAP_SYS_PTRACE, so it cannot read
# another user's /proc/PID/exe (the first GitHub run's "engine active" failures).
exe_of() { runuser -u "$U" -- readlink "/proc/$1/exe" 2>/dev/null; }
engine_pid() { show lem-engine.service MainPID; }
tmux_pid() { show lem-tmux.service MainPID; }
home_list() { find "$H" -printf '%P %y\n' | LC_ALL=C sort; }
# Everything the user owns outside HOME and the user manager's runtime
# directory: an installer run changes none of it.
outside() {
  find / /tmp /var/tmp /dev/shm /run -xdev \( -path "$H" -o -path "$RUN" -o -path /proc -o -path /sys \) -prune -o \
    -uid "$UIDN" -printf '%p %y %s %T@\n' 2>/dev/null | LC_ALL=C sort -u
}
outside_diff() { # after an outside-HOME check: what changed, when anything did
  local now
  now="$(outside)"
  [ "$now" = "$base_outside" ] && return 0
  note "outside HOME (- before, + now):"
  diff <(echo "$base_outside") <(echo "$now") | grep '^[<>]' | sed 's/^</       | -/; s/^>/       | +/' | sed -n 1,40p
}
tree_sum() { # a digest of the installation: library, units, config
  find "$LIB" "$UNITS" "$H/.config/lem" "$H/.local/bin" -xdev \( -type f -o -type l \) 2>/dev/null | LC_ALL=C sort |
    while read -r f; do
      if [ -L "$f" ]; then echo "$f -> $(readlink "$f")"; else echo "$f $(sha256sum <"$f" | cut -c1-16)"; fi
    done | sha256sum | cut -c1-16
}
current() { readlink "$LIB/current" 2>/dev/null; }
previous() { readlink "$LIB/previous" 2>/dev/null; }
engine_on() { # VERSION: active, its MainPID's executable inside VERSION/
  local pid
  [ "$(show lem-engine.service ActiveState)" = active ] || return 1
  pid="$(engine_pid)"
  [ "${pid:-0}" -gt 0 ] && case "$(exe_of "$pid")" in "$LIB/$1/lem") return 0 ;; esac
  return 1
}
dump() { note "output:"; sed 's/^/       | /' "$OUT" | tail -n "${1:-15}"; }

setup() {
echo "==> waiting for the release server"
for _ in $(seq 1 50); do curl -fsS -o /dev/null "$URL/install.sh" 2>/dev/null && break; sleep 0.2; done
check "the release server answers over HTTPS, trusted through the test CA" curl -fsS -o /dev/null "$URL/install.sh"
check "/tmp is mounted noexec (staging must not need it)" bash -c 'findmnt -no OPTIONS /tmp | tr , "\n" | grep -qx noexec'

if [ "${LEM_T_BOOTSTRAP_ONLY:-}" = 1 ]; then
  note "BOOTSTRAP-ONLY: systemd is not booted; install.sh's cases, with a stub systemctl that answers only --user is-system-running"
else
diag_on_fail=1 # systemd is PID 1: a failure from here on prints the diagnostics
# A login session that stays open, as a logged-in user's would, so the user
# manager runs between the commands below (and linger is not needed).
systemd-run --quiet --unit="lemt-session" su -l "$U" -c 'exec sleep infinity'
for _ in $(seq 1 100); do [ -S "$RUN/systemd/private" ] && break; sleep 0.2; done
check "a logind session of the throwaway user, and its user manager" test -S "$RUN/systemd/private"
check "the user manager is running (systemctl --user is-system-running)" bash -c \
  "su -l $U -c 'systemctl --user is-system-running' </dev/null | grep -Eqx 'running|degraded'"
fi

# Canaries, planted before anything of Lem.
su -l "$U" -c 'mkdir -p ~/.lem ~/.ssh ~/.config/systemd/user && echo keep >~/.lem/keep && echo "ssh-ed25519 AAAA canary" >~/.ssh/authorized_keys &&
  echo "set -g prefix C-a # canary" >~/.tmux.conf && printf "[Service]\nExecStart=/bin/true\n" >~/.config/systemd/user/foreign.service' </dev/null

}

case_bootstrap() {
# ==== bootstrap: install.sh against hostile downloads =======================================
echo "==> bootstrap"
mkdir -p "$TOOLS/nossl" "$TOOLS/fips" "$TOOLS/wget" "$TOOLS/okssl" "$TOOLS/wget2" "$TOOLS/mac"
printf '#!/bin/sh\necho "OpenSSL 1.1.1w  11 Sep 2023"\n' >"$TOOLS/nossl/openssl"
printf '#!/bin/sh\ncase "$1" in version) echo "OpenSSL 3.0.13 30 Jan 2024 (FIPS)";; dgst) echo "dgst: unsupported:blake2b512 (FIPS)" >&2; exit 1;; *) exec /usr/bin/openssl "$@";; esac\n' >"$TOOLS/fips/openssl"
printf '#!/bin/sh\ncase "$1" in pkeyutl) exit 0;; *) exec /usr/bin/openssl "$@";; esac\n' >"$TOOLS/okssl/openssl"
chmod 0755 "$TOOLS/nossl/openssl" "$TOOLS/fips/openssl" "$TOOLS/okssl/openssl"
# A PATH holding exactly install.sh's tools (no minisign; curl or wget as each case needs) for
# the restricted cases.
for t in sh bash id uname grep sed tr sha256sum tar gzip od dd awk mkdir rmdir rm cp chmod cut wc cat env head base64 stat sort systemctl; do
  p="$(command -v "$t")" && for d in nossl fips wget okssl wget2 mac; do ln -sf "$p" "$TOOLS/$d/$t"; done
done
# An Apple silicon Mac on macOS 15 with a GUI session, LibreSSL's openssl, and
# neither tmux nor minisign.
# Removed first: writing through the links above would rewrite the real tools.
rm -f "$TOOLS/mac/uname" "$TOOLS/mac/sysctl" "$TOOLS/mac/sw_vers" "$TOOLS/mac/launchctl" "$TOOLS/mac/openssl"
printf '#!/bin/sh\ncase "$1" in -m) echo arm64;; *) echo Darwin;; esac\n' >"$TOOLS/mac/uname"
printf '#!/bin/sh\necho 0\n' >"$TOOLS/mac/sysctl"
printf '#!/bin/sh\necho 15.1\n' >"$TOOLS/mac/sw_vers"
printf '#!/bin/sh\nexit 0\n' >"$TOOLS/mac/launchctl"
printf '#!/bin/sh\necho "LibreSSL 3.3.6"\n' >"$TOOLS/mac/openssl"
ln -sf "$(command -v curl)" "$TOOLS/mac/curl"
chmod 0755 "$TOOLS/mac/uname" "$TOOLS/mac/sysctl" "$TOOLS/mac/sw_vers" "$TOOLS/mac/launchctl" "$TOOLS/mac/openssl"
ln -sf "$(command -v wget)" "$TOOLS/wget/wget"
ln -sf "$(command -v curl)" "$TOOLS/nossl/curl"
ln -sf "$(command -v curl)" "$TOOLS/fips/curl"
ln -sf "$(command -v curl)" "$TOOLS/okssl/curl"
ln -sf /usr/bin/openssl "$TOOLS/wget/openssl"
ln -sf /usr/bin/openssl "$TOOLS/wget2/openssl"
# A wget that is not GNU Wget 1.x (wget2 is /usr/bin/wget on current Fedora).
printf '#!/bin/sh\ncase "$1" in --version) echo "GNU Wget2 2.1.0 - multithreaded metalink/file/website downloader";; *) exec /usr/bin/wget "$@";; esac\n' >"$TOOLS/wget2/wget"
chmod 0755 "$TOOLS/wget2/wget"
chmod -R a+rX "$TOOLS"

before_home="$(home_list)"
before_log="$(wc -l <"$LOG")"
hostile() { # name, release dir, expected message, [env...]
  local name="$1" dir="$2" want="$3"
  shift 3
  if as_user env LEM_DOWNLOAD_URL="$URL/$dir" "$@" sh "$REL/install.sh"; then
    bad "install.sh: $name: refused  [it succeeded]"
    dump
  elif ! said "$want"; then
    bad "install.sh: $name: refused because \"$want\""
    dump
  elif [ "$(home_list)" != "$before_home" ]; then
    bad "install.sh: $name: refused, and HOME is as it was  [$(diff <(echo "$before_home") <(home_list) | head -5 | tr '\n' ' ')]"
  else
    ok "install.sh: $name: refused (\"$want\"), nothing left in HOME"
  fi
}
hostile "a tarball with one byte changed" h-tampered "does not have the signed SHA-256"
hostile "a manifest signed by another key" h-wrong-key "signed by another key"
hostile "a truncated manifest" h-truncated "does not verify with the pinned key"
hostile "a legacy Ed signature" h-legacy "legacy algorithm"
hostile "a trusted comment changed (global signature)" h-comment "trusted comment's signature does not verify"
hostile "no tarball for this architecture" h-no-arch "has no single lem_0.1.0_linux_"
hostile "another version than asked for" h-other-version "is for version 0.2.0, not 0.1.0" LEM_VERSION=v0.1.0
hostile "a release candidate where no version was asked for" h-candidate "holds the release candidate 0.2.0-rc.1, which is installed only when asked for: pass --version v0.2.0-rc.1"
# Named, the same candidate gets past that refusal (this directory holds no tarball of it).
hostile "... and the candidate asked for by version is looked for" h-candidate "has no single lem_0.2.0-rc.1_linux_" LEM_VERSION=v0.2.0-rc.1
hostile "no OpenSSL 3 and no minisign" v0.1.0 "OpenSSL 3.0 or later is required, this is: OpenSSL 1.1.1w  11 Sep 2023, and minisign is not installed" PATH="$TOOLS/nossl"
# Its one prerequisite is named before any download, and tmux is not asked for: Lem runs no tmux.
hostile "a Mac without minisign: it names it, before any download" v0.1.0 "Lem on macOS needs minisign from Homebrew: brew install minisign" PATH="$TOOLS/mac"
check "install.sh on a Mac asks for no tmux" bash -c '! grep -q tmux "$1"' _ "$OUT"
hostile "OpenSSL in FIPS mode (no BLAKE2b)" v0.1.0 "FIPS mode has no BLAKE2b" PATH="$TOOLS/fips"
hostile "the wget path: the tampered tarball" h-tampered "does not have the signed SHA-256" PATH="$TOOLS/wget"
hostile "an http:// mirror" v0.1.0 "LEM_DOWNLOAD_URL must be an https:// URL" LEM_DOWNLOAD_URL=http://127.0.0.1:8443/v0.1.0
# A server announcing no size and never ending; the download stops
# at the bound, curl (no Content-Length, so --max-filesize does not act
# on the floor's curls) and wget alike.
bounded() { # name: the server's last endless response was cut short by the client
  local n
  n="$(grep -o 'endless [^ ]* served [0-9]* bytes' "$LOG" | tail -n 1 | awk '{print $4}')"
  check "install.sh: $1: the client stopped reading early (${n:-?} of 256 MiB sent)" test "${n:-268435456}" -lt 33554432
}
hostile "an endless manifest of unannounced size (curl)" endless "lem-release.txt is larger than 16384 bytes"
sleep 1
bounded "an endless manifest of unannounced size (curl)"
hostile "an endless manifest of unannounced size (wget)" endless "lem-release.txt is larger than 16384 bytes" PATH="$TOOLS/wget"
sleep 1
bounded "an endless manifest of unannounced size (wget)"
# An https→http redirect; curl refuses to follow it, wget's is caught.
hostile "a redirect to http:// (curl)" redirect-http/v0.1.0 "could not download"
hostile "a redirect to http:// (wget)" redirect-http/v0.1.0 "redirected to plain http://" PATH="$TOOLS/wget"
# A wget whose log format the redirect check cannot rely on is refused,
# before anything is downloaded (it would otherwise fetch v0.1.0 here).
hostile "a wget that is not GNU Wget 1.x (wget2)" v0.1.0 "is not GNU Wget 1.x" PATH="$TOOLS/wget2"
# A pkeyutl that exits 0 without its success line is no verdict.
hostile "an openssl pkeyutl that exits 0 without saying so" h-truncated "does not verify with the pinned key" PATH="$TOOLS/okssl"
if command -v minisign >/dev/null; then
  hostile "the minisign path: another key" h-wrong-key "signed by another key" LEM_VERIFIER=minisign
  hostile "the minisign path: a truncated manifest" h-truncated "minisign: the manifest's signature does not verify" LEM_VERIFIER=minisign
  hostile "the minisign path: a good signature, then the tampered tarball" h-tampered "does not have the signed SHA-256" LEM_VERIFIER=minisign
else
  note "minisign is not packaged here: its path is covered on Debian and Ubuntu"
fi
# A signature failure never fetches the tarball: nothing unverified is
# downloaded past the manifest.
check "install.sh: no tarball was fetched for a manifest that failed verification" bash -c \
  "! tail -n +$((before_log + 1)) $LOG | grep -E 'GET [a-z]+ /h-(wrong-key|truncated|legacy|comment)/lem_'"
# As root: refused, nothing written under /root.
if (cd / && LEM_DOWNLOAD_URL="$URL/v0.1.0" HOME=/root sh "$REL/install.sh" >"$OUT" 2>&1); then
  bad "install.sh: as root: refused"
else
  check "install.sh: as root: refused, nothing under /root/.local" bash -c "grep -q 'refusing to run as root' $OUT && test ! -e /root/.local/lib/lem"
fi

# Every prefix ending at a line boundary, and every byte prefix of
# the last line, executes nothing: no request, nothing in HOME.
lines="$(wc -l <"$REL/install.sh")"
log_now="$(wc -l <"$LOG")"
trunc_bad=0
for k in $(seq 0 $((lines - 1))); do
  head -n "$k" "$REL/install.sh" | as_user_stdin env LEM_DOWNLOAD_URL="$URL/v0.1.0" sh
  [ "$(home_list)" = "$before_home" ] || { trunc_bad=1; note "prefix of $k lines changed HOME"; break; }
done
lastlen="$(tail -n 1 "$REL/install.sh" | wc -c)"
total="$(wc -c <"$REL/install.sh")"
for c in $(seq "$((total - lastlen))" "$((total - 2))"); do
  head -c "$c" "$REL/install.sh" | as_user_stdin env LEM_DOWNLOAD_URL="$URL/v0.1.0" sh
  [ "$(home_list)" = "$before_home" ] || { trunc_bad=1; note "a prefix of $c bytes changed HOME"; break; }
done
check "install.sh truncated at each of its $lines line boundaries, and inside its last line, executes nothing" \
  test "$trunc_bad" = 0 -a "$(wc -l <"$LOG")" = "$log_now"

case_terminal
}

# ==== install.sh at a terminal: the logo and the step lines, and every way out of them =========
# A terminal here is on_tty's pseudo-terminal, given a size and a UTF-8
# locale as a person's would have (su -l leaves neither). In this mode lem
# install stops at its preflight after the hand-over: what install.sh
# draws is everything up to it.
case_terminal() {
  echo "==> install.sh at a terminal"
  local esc=$'\e' tty_env="TERM=xterm-256color LANG=C.UTF-8 NO_COLOR= CI=" before rc
  # restored FILE: the cursor not left hidden, and the colour reset after
  # the last one set.
  restored() {
    [ "$(grep -ao "${esc}\[?25[hl]" "$1" | tail -n 1)" != "${esc}[?25l" ] &&
      [ "$(grep -ao "${esc}\[[0-9;]*m" "$1" | tail -n 1)" = "${esc}[0m" ]
  }
  # Up to the hand-over: what install.sh itself printed.
  local upto=/var/tmp/lemt.upto
  cut_at() { sed "/$1/q" "$OUT" >"$upto"; }
  # has TEXT FILE: TEXT on the screen, the escape sequences taken out.
  has() { sed "s/${esc}\[[0-9;?]*[A-Za-z]//g" "$2" | grep -F -- "$1" >/dev/null; }
  home_same() { [ "$(home_list)" = "$before" ]; }
  run_tty() { # [ENV...]: install.sh (or SCRIPT) at an 80 by 24 terminal, ENV after the terminal's
    on_tty "stty cols ${COLS:-80} rows ${ROWS:-24}; env $tty_env $* sh ${SCRIPT:-$REL/install.sh}${REDIR:-}"
  }

  plain() { # name, ENV...
    local name="$1"
    shift
    run_tty LEM_DOWNLOAD_URL="$URL/v0.1.0" "$@"
    cut_at 'lem install.sh: running '
    if grep -q "$esc" "$upto" || ! has 'lem install.sh: verified release 0.1.0 (' "$upto"; then
      bad "install.sh at a terminal, $name: today's plain lines, no escape sequence"
      dump 12
    else
      ok "install.sh at a terminal, $name: today's plain lines, no escape sequence"
    fi
  }
  plain "NO_COLOR set" NO_COLOR=1
  plain "TERM=dumb" TERM=dumb
  plain "TERM=linux (a console font has no braille or check mark)" TERM=linux
  plain "a locale that is not UTF-8" LANG=C
  plain "CI set" CI=true
  REDIR=" >/var/tmp/lemt-stdout" plain "stdout to a file"
  COLS=29 plain "29 columns"
  ROWS=9 plain "9 rows (the logo and a step line need 10)"

  # Plain output is today's, byte for byte: install.sh's own lines (lem
  # install's, between them, are not its), staging names and lem install's
  # status taken out, against the text they have always had.
  local arch want
  case "$(uname -m)" in x86_64) arch=amd64 ;; *) arch=arm64 ;; esac
  want="lem install.sh: fetching the release manifest from $URL/v0.1.0
lem install.sh: verified release 0.1.0 (2025-11-29), signed by key 2D44DC0FC8A4922B
lem install.sh: fetching lem_0.1.0_linux_$arch.tar.gz
lem install.sh: running $LIB/.staging-X/lem install --release-dir $LIB/.staging-X 
lem install.sh: lem install failed (status N); what it printed says why.
lem install.sh: the verified release stays in $LIB/.staging-X until the next lem install."
  own() { # FILE: install.sh's lines in it, normalised
    tr -d '\r' <"$1" | grep -a '^lem install.sh: ' |
      sed 's/\.staging-[0-9a-f]\{24\}/.staging-X/g; s/lem install failed (status [0-9]*)/lem install failed (status N)/'
  }
  same_text() { # name, FILE
    if [ "$(own "$2")" = "$want" ]; then
      ok "install.sh, $1: today's plain text, byte for byte"
    else
      bad "install.sh, $1: today's plain text, byte for byte"
      diff <(echo "$want") <(own "$2") | sed 's/^/       | /' | sed -n 1,12p
    fi
  }
  as_user env LEM_DOWNLOAD_URL="$URL/v0.1.0" sh "$REL/install.sh"
  same_text "not at a terminal" "$OUT"
  rm -f /var/tmp/lemt-stdout
  REDIR=" >/var/tmp/lemt-stdout" run_tty LEM_DOWNLOAD_URL="$URL/v0.1.0"
  same_text "stdout to a file, stderr at a terminal" "$OUT"
  rm -f /var/tmp/lemt-stderr
  REDIR=" 2>/var/tmp/lemt-stderr" run_tty LEM_DOWNLOAD_URL="$URL/v0.1.0"
  same_text "stderr to a file, stdout at a terminal" /var/tmp/lemt-stderr

  drawn() {
    has '█████████████' "$upto" && has '✓ checked this machine' "$upto" &&
      has '✓ verified release 0.1.0  2025-11-29, key 2D44DC0FC8A4922B' "$upto" &&
      has '✓ fetched lem 0.1.0 for linux/' "$upto" && has '▸ lem install' "$upto" && ! has 'lem install.sh: ' "$upto"
  }
  run_tty LEM_DOWNLOAD_URL="$URL/v0.1.0"
  cut_at '▸'
  check "install.sh at a terminal: the logo, a line for each step, and the hand-over" drawn
  drawn || dump 20
  check "install.sh at a terminal: ... the cursor and colour restored before the hand-over" restored "$upto"

  # Each run that reached the hand-over left its staging directory to lem install.
  before="$(home_list)"
  run_tty LEM_DOWNLOAD_URL="$URL/h-tampered"
  rc=$?
  refused() {
    [ "$rc" = 1 ] && has '✗ lem_0.1.0_linux_' "$OUT" && has 'does not have the signed SHA-256: refusing it' "$OUT" &&
      has '    nothing was installed.' "$OUT"
  }
  check "install.sh at a terminal: a refused tarball says why on its own line, exit 1 (rc $rc)" refused
  refused || dump 12
  check "install.sh at a terminal: ... the cursor and colour restored" restored "$OUT"
  check "install.sh at a terminal: ... nothing left in HOME" home_same

  run_tty LEM_DOWNLOAD_URL=http://127.0.0.1:8443/v0.1.0
  early() {
    has '█████████████' "$OUT" && has '✓ checked this machine' "$OUT" && has '✗ LEM_DOWNLOAD_URL must be an https:// URL' "$OUT"
  }
  check "install.sh at a terminal: a refusal before any download comes under the whole logo" early
  early || dump 12
  check "install.sh at a terminal: ... the cursor and colour restored" restored "$OUT"

  # Ctrl-C while the tarball downloads (a curl that waits first): the trap
  # stops the spinner, restores the terminal and removes what the run wrote;
  # nothing of it goes on drawing or running.
  mkdir -p "$TOOLS/slow"
  printf '#!/bin/sh\ncase "$*" in *.tar.gz*) /bin/sleep 60 ;; esac\nexec /usr/bin/curl "$@"\n' >"$TOOLS/slow/curl"
  chmod 0755 "$TOOLS/slow" "$TOOLS/slow/curl"
  on_tty "stty cols 80 rows 24; env $tty_env PATH=$TOOLS/slow:/usr/local/bin:/usr/bin:/bin LEM_DOWNLOAD_URL=$URL/v0.1.0 sh $REL/install.sh" \
    "fetching lem_0.1.0_linux_" $'\003'
  rc=$?
  sleep 1
  quiet_after() { # nothing but line ends after the cursor came back
    local all
    all="$(cat "$OUT")"
    [ -z "$(printf '%s' "${all##*"${esc}[?25h"}" | tr -d '\r\n')" ]
  }
  check "install.sh at a terminal: Ctrl-C during a download exits 130 (rc $rc)" test "$rc" = 130
  [ "$rc" = 130 ] || dump 12
  stopped_clean() { restored "$OUT" && quiet_after; }
  check "install.sh at a terminal: ... the cursor and colour restored, nothing drawn after" stopped_clean
  check "install.sh at a terminal: ... nothing left in HOME" home_same
  check "install.sh at a terminal: ... nothing of the run still running" bash -c "! pgrep -u $U >/dev/null"

  # A sleep without fractional seconds (some old systems): the spinner
  # pauses whole seconds, still stopped at once, so no step waits for it.
  # Each whole pause here lasts 120 s: a step that waited for one could not
  # end the run inside 30 s, and a pause killed at once leaves no sleep.
  mkdir -p "$TOOLS/nofrac"
  printf '#!/bin/sh\ncase "$1" in *.*) echo "sleep: invalid time interval $1" >&2; exit 1 ;; esac\nexec /bin/sleep 120\n' >"$TOOLS/nofrac/sleep"
  chmod 0755 "$TOOLS/nofrac" "$TOOLS/nofrac/sleep"
  local t0 s_without
  t0=$SECONDS
  run_tty PATH="$TOOLS/nofrac:/usr/local/bin:/usr/bin:/bin" LEM_DOWNLOAD_URL="$URL/v0.1.0"
  s_without=$((SECONDS - t0))
  cut_at '▸'
  check "install.sh at a terminal, a sleep without fractions: drawn the same" drawn
  check "install.sh at a terminal, ... no step waits for the spinner's pause (${s_without} s, under 30)" \
    test "$s_without" -lt 30
  no_pause() { # a killed pause may take a moment to be reaped; a waiting one stays 120 s
    for _ in $(seq 1 10); do
      pgrep -u "$U" -x sleep >/dev/null || return 0
      sleep 0.5
    done
    return 1
  }
  check "install.sh at a terminal, ... no pause left running" no_pause

  # The step ending at the painter's worst moments, held open in a copy of
  # install.sh: between its last look for a signal and its pause, and before
  # it has set its traps. The first waits the 120 s out when the signal is
  # lost, the second until on_tty's limit.
  at_moment() { # name, sed program that holds the moment open
    local held=/var/tmp/lemt-held.sh
    sed "$2" "$REL/install.sh" >"$held"
    chmod 0644 "$held"
    check "install.sh at a terminal, a step that ends $1: held open in the copy" test "$(cat "$held")" != "$(cat "$REL/install.sh")"
    t0=$SECONDS
    SCRIPT="$held" run_tty PATH="$TOOLS/nofrac:/usr/local/bin:/usr/bin:/bin" LEM_DOWNLOAD_URL="$URL/v0.1.0"
    s_without=$((SECONDS - t0))
    cut_at '▸'
    check "install.sh at a terminal, ... drawn the same" drawn
    drawn || dump 12
    check "install.sh at a terminal, ... no step waits for the painter (${s_without} s, under 120)" test "$s_without" -lt 120
    check "install.sh at a terminal, ... no pause left running" no_pause
    rm -f "$held"
  }
  # shellcheck disable=SC2016 # install.sh's own variable
  at_moment "as the spinner's pause starts" 's|^\t*sleep 1 &$|while [ -z "$stop" ]; do /bin/sleep 0.05; done; &|'
  at_moment "as its painter starts" 's|^\t*paint_pid=\$!$|&; ui_stop|; s|^\t*stop=.. child=..$|/bin/sleep 1; &|'

  # The script killed while a spinner turns (kill -9, or Ctrl-\, which has
  # no trap): the painter finds it gone and shows the cursor again. The
  # leftovers of the download are killed after; a killed run leaves its
  # staging directory for lem install's next run, as always.
  : >"$OUT"
  (
    for _ in $(seq 1 600); do
      if grep -qF "fetching lem_0.1.0_linux_" "$OUT"; then
        sleep 1
        pkill -KILL -o -u "$U" -f "^sh $REL/install.sh"
        sleep 1
        pkill -KILL -u "$U" -f "$TOOLS/slow/curl"
        pkill -KILL -u "$U" -x sleep
        break
      fi
      sleep 0.1
    done
  ) &
  local killer=$!
  on_tty "stty cols 80 rows 24; env $tty_env PATH=$TOOLS/slow:/usr/local/bin:/usr/bin:/bin LEM_DOWNLOAD_URL=$URL/v0.1.0 sh $REL/install.sh; sleep 5"
  wait "$killer"
  check "install.sh at a terminal: killed with no trap run, the cursor is shown again" restored "$OUT"
  restored "$OUT" || dump 6
  pkill -KILL -u "$U" 2>/dev/null
}

case_lifecycle() {
# ==== fresh install ===========================================================================
echo "==> fresh: install.sh onto an enrolled machine"
as_user lem-installer-fixture enroll || { bad "the enrollment fixture"; dump; }
base_home="$(home_list)"
base_outside="$(outside)"
if as_user env LEM_DOWNLOAD_URL="$URL/v0.1.0" sh "$REL/install.sh"; then
  ok "install.sh installed 0.1.0 (via lem install --release-dir)"
else
  bad "install.sh installed 0.1.0"
  dump 30
fi
check "fresh: install.sh verified the release before the hand-over" said "verified release 0.1.0 (2025-11-29), signed by key 2D44DC0FC8A4922B"
check "fresh: current -> 0.1.0, no previous" test "$(current)" = 0.1.0 -a -z "$(previous)"
check "fresh: no terminal server unit: lem-tmux.service not loaded, no unit file, no tmux.conf" bash -c \
  "test \"\$(su -l $U -c 'systemctl --user show lem-tmux.service -p LoadState --value' </dev/null)\" = not-found && test ! -e $UNITS/lem-tmux.service && test ! -e $H/.config/lem/tmux.conf"
check "fresh: lem-engine.service active, running $LIB/0.1.0/lem" engine_on 0.1.0
check "fresh: ~/.local/bin/lem -> current/lem, which says it is 0.1.0 and a test build" bash -c \
  "test \"\$(readlink $H/.local/bin/lem)\" = $LIB/current/lem && su -l $U -c '~/.local/bin/lem version' </dev/null | grep -q 'lem 0.1.0' &&
   su -l $U -c '~/.local/bin/lem version' </dev/null | grep -q 'TEST BUILD'"
check "fresh: the engine unit is rendered with lem's absolute path, and names no tmux" bash -c \
  "grep -qx 'ExecStart=\"$LIB/current/lem\" engine run' $UNITS/lem-engine.service && ! grep -qi tmux $UNITS/lem-engine.service"
check "fresh: the staging directory is gone" bash -c "! ls -d $LIB/.staging-* 2>/dev/null"
check "fresh: the library is 0700" test "$(stat -c %a "$LIB")" = 700
check "fresh: linger was not enabled without consent" bash -c "test ! -e /var/lib/systemd/linger/$U && grep -q 'Linger left off' $OUT"
pid="$(engine_pid)"
check "fresh: the engine runs with NoNewPrivs" grep -qx $'NoNewPrivs:\t1' "/proc/$pid/status"
check "fresh: install.json records the directories install.sh made" bash -c \
  "grep -q '\"$H/.local/lib\"' $LIB/install.json && grep -q '\"$LIB\"' $LIB/install.json"
check "fresh: without a coding agent nothing of a plugin is added or said" bash -c "! grep -q plugin $OUT && test ! -e $LIB/agent"
for _ in $(seq 1 50); do [ -L "$H/.local/bin/xdg-open" ] && break; sleep 0.2; done
check "fresh: the engine's xdg-open is in ~/.local/bin" bash -c \
  "test \"\$(readlink $H/.local/bin/xdg-open)\" = $LIB/lem-open && test \"\$(readlink $LIB/lem-open)\" = 0.1.0/lem"
check "fresh: ... and outside a terminal of Lem's says, with nothing else, that there is no opener" bash -c \
  "said=\"\$(su -l $U -c '~/.local/bin/xdg-open https://a.example/' </dev/null 2>&1)\"; test \$? = 127 -a -z \"\$said\""
su -l "$U" -c "mkdir ~/a ~/b && cp $LIB/0.1.0/lem ~/a/xdg-open && cp $LIB/0.1.0/lem ~/b/xdg-open" </dev/null
check "fresh: ... and two of them in the PATH do not run each other for ever" bash -c \
  "for p in a:\\~/b b:\\~/a; do su -l $U -c \"PATH=~/\$p:\\\$PATH timeout 20 xdg-open https://a.example/\" </dev/null; test \$? = 127 || exit 1; done"
su -l "$U" -c 'rm -r ~/a ~/b' </dev/null
su -l "$U" -c 'mkdir ~/a && printf "#!/bin/sh\necho \"its own: \$*\"\nexit 3\n" >~/a/xdg-open && chmod +x ~/a/xdg-open' </dev/null
check "fresh: ... and in front of the machine's own, which gets what no page is asked about, as it was given" bash -c \
  "for x in https://a.example/ /etc/hostname; do said=\"\$(su -l $U -c \"PATH=~/.local/bin:~/a:\\\$PATH xdg-open \$x\" </dev/null 2>&1)\"; test \$? = 3 -a \"\$said\" = \"its own: \$x\" || exit 1; done"
su -l "$U" -c 'rm -r ~/a' </dev/null
check "fresh: nothing outside HOME changed" test "$(outside)" = "$base_outside"
outside_diff

# ==== the terminal holder, which the engine starts ===============================================
# `lem install` started the engine, and the engine its user's holder: a
# transient unit of the user manager, asked for from lem-engine.service,
# which runs with NoNewPrivileges. The shell is made through the holder's own
# client (the fixture): the cases have no control plane to ask the engine through.
echo "==> holder: started by the engine, a transient unit of its own"
HSOCK="$RUN/lem-holder/holder.sock"
holder_pid() { show lem-pty-holder.service MainPID; }
holder_up() { [ -S "$HSOCK" ] && [ "$(show lem-pty-holder.service ActiveState)" = active ]; }
# lem status exits 1 on a machine whose engine is not connected, and this
# script runs with pipefail: what it printed is looked at, not how it ended.
status_says() {
  local out
  out="$(su -l "$U" -c '~/.local/bin/lem status' </dev/null 2>&1)" || true
  grep -qF -- "$1" <<<"$out"
}
for _ in $(seq 1 100); do holder_up && break; sleep 0.2; done
hpid="$(holder_pid)"
if holder_up && [ "${hpid:-0}" -gt 0 ]; then
  ok "holder: the engine started lem-pty-holder.service [pid $hpid]"
else
  bad "holder: the engine started lem-pty-holder.service"
  dump
  su -l "$U" -c 'systemctl --user status lem-engine.service lem-pty-holder.service --no-pager -n 20' </dev/null 2>&1 | sed 's/^/       | /'
fi
check "holder: it is this release's lem, run as the holder with the terminals' memory bounds, on the socket in the runtime directory" bash -c \
  "test \"$(exe_of "${hpid:-0}")\" = $LIB/0.1.0/lem && tr '\0' ' ' </proc/${hpid:-0}/cmdline | grep -q ' pty-holder --terminal-memory=16777216 --machine-memory=536870912 $HSOCK \$'"
check "holder: its control group is its own unit's, not the engine's" bash -c \
  "grep -q '/lem-pty-holder\.service\$' /proc/${hpid:-0}/cgroup && ! grep -q 'lem-engine' /proc/${hpid:-0}/cgroup"
check "holder: it is not the engine's child or in its process group" bash -c \
  "test \"$(engine_pid)\" -gt 0 && test \"\$(ps -o ppid= -p ${hpid:-0} | tr -d ' ')\" != \"$(engine_pid)\" && test \"\$(ps -o pgid= -p ${hpid:-0} | tr -d ' ')\" != \"\$(ps -o pgid= -p $(engine_pid) | tr -d ' ')\""
check "holder: it did not inherit NoNewPrivileges, so sudo works in its shells" grep -qx $'NoNewPrivs:\t0' "/proc/${hpid:-0}/status"
check "holder: it runs as the user, with no capability" bash -c \
  "test \"\$(stat -c %U /proc/${hpid:-0})\" = $U && grep -qx \$'CapEff:\t0000000000000000' /proc/${hpid:-0}/status && grep -qx \$'CapAmb:\t0000000000000000' /proc/${hpid:-0}/status"
check "holder: its socket's directory is the user's alone, and so is the socket" bash -c \
  "test \"\$(stat -c '%a %U' $RUN/lem-holder 2>/dev/null)\" = '700 $U' && test \"\$(stat -c '%a %U' $HSOCK 2>/dev/null)\" = '600 $U'"
check "holder: it answers its user" as_user lem-installer-fixture holder-probe "$HSOCK" answered
# Root passes the directory's mode, so only the check of the peer stops it.
check "holder: a peer of another uid (root) gets no answer" lem-installer-fixture holder-probe "$HSOCK" refused
check "holder: lem status says it answers [pid $hpid]" status_says "terminal holder: answers, pid $hpid"
as_user lem-installer-fixture holder-term create
hterm="$(cat "$OUT")"
hshell="$(pgrep -P "${hpid:-none}" 2>/dev/null | head -n 1)"
check "holder: a terminal made through its client runs a shell [${hterm:-no terminal}, shell pid ${hshell:-none}]" bash -c \
  "test \"${hshell:-0}\" -gt 0 && su -l $U -c 'lem-installer-fixture holder-term status $hterm' </dev/null | grep -qx running"
# The shell's environment is the account's: nothing of the engine's unit, and
# nothing the user manager set for the holder's own service.
henv() { runuser -u "$U" -- cat "/proc/${hshell:-0}/environ" 2>/dev/null | tr '\0' '\n'; }
check "holder: the shell has the account's HOME, USER and SHELL" bash -c \
  "e=\"\$(runuser -u $U -- cat /proc/${hshell:-0}/environ | tr '\0' '\n')\"; grep -qx 'HOME=$H' <<<\"\$e\" && grep -qx 'USER=$U' <<<\"\$e\" && grep -qx 'LOGNAME=$U' <<<\"\$e\" && grep -q '^SHELL=/' <<<\"\$e\""
leaked="$(henv | grep -E '^(INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID|NOTIFY_SOCKET|MANAGERPID|LEM_[A-Z_]*)=' | cut -d= -f1 | tr '\n' ' ')"
check "holder: ... and Lem's opener for a browser" grep -qx "BROWSER=$LIB/lem-open" <<<"$(henv)"
check "holder: the shell has nothing of the service manager's or of the engine's unit [${leaked:-none}]" test -z "$leaked"
# A pid of 0 is the caller's own process group to kill: without a holder or a shell to name,
# nothing is the same.
holder_same() {
  [ "${hpid:-0}" -gt 0 ] 2>/dev/null && [ "${hshell:-0}" -gt 0 ] 2>/dev/null || return 1
  [ "$(holder_pid)" = "$hpid" ] && kill -0 "$hpid" 2>/dev/null && kill -0 "$hshell" 2>/dev/null
}
su -l "$U" -c 'systemctl --user restart lem-engine.service' </dev/null 2>/dev/null
for _ in $(seq 1 50); do engine_on 0.1.0 && break; sleep 0.2; done
check "holder: an engine restart leaves it and its shell running (same PIDs)" holder_same
check "holder: ... and the terminal is still the holder's, running" bash -c \
  "su -l $U -c 'lem-installer-fixture holder-term status $hterm' </dev/null | grep -qx running"
su -l "$U" -c 'systemctl --user stop lem-engine.service' </dev/null 2>/dev/null
check "holder: an engine stop leaves it running, with its socket (RuntimeDirectory=lem is the engine's alone)" bash -c \
  "kill -0 ${hpid:-none} && kill -0 ${hshell:-none} && test -S $HSOCK"
su -l "$U" -c 'systemctl --user start lem-engine.service' </dev/null 2>/dev/null
for _ in $(seq 1 50); do engine_on 0.1.0 && break; sleep 0.2; done
sleep 2
check "holder: the engine that starts again finds it and starts nothing" holder_same
# The holder killed: the user manager ends what is left of its unit, and the
# engine, which watches it, starts the next one.
if [ "${hpid:-0}" -gt 0 ] 2>/dev/null; then kill -KILL "$hpid"; fi
for _ in $(seq 1 150); do h2="$(holder_pid)"; holder_up && [ "${h2:-0}" -gt 0 ] && [ "$h2" != "$hpid" ] && break; sleep 0.2; done
check "holder: killed, the engine starts another [pid $hpid -> ${h2:-none}]" bash -c \
  "test \"${h2:-0}\" -gt 0 && test \"${h2:-0}\" != \"${hpid:-0}\" && ! kill -0 ${hshell:-none} 2>/dev/null"
check "holder: lem status names the new one" status_says "terminal holder: answers, pid ${h2:-0}"
check "holder: the killed holder's terminal is not the new one's" bash -c \
  "su -l $U -c 'lem-installer-fixture holder-term status $hterm' </dev/null | grep -qx gone"
# One holder and one shell for the rest of the run: every update, rollback
# and crash below must leave both.
hpid="${h2:-}"
[ "${hpid:-0}" -gt 0 ] 2>/dev/null || hpid=""
as_user lem-installer-fixture holder-term create
hterm="$(cat "$OUT")"
hshell="$(pgrep -P "${hpid:-none}" 2>/dev/null | head -n 1)"
check "holder: a shell in the new holder [${hterm:-no terminal}, shell pid ${hshell:-none}]" test "${hshell:-0}" -gt 0

# ==== reinstall ===================================================================================
echo "==> reinstall"
a0="$(engine_pid)" s0="$(tree_sum)"
if as_user "$H/.local/bin/lem" install --from "$REL/v0.1.0"; then ok "reinstall: lem install of the same version"; else bad "reinstall: lem install of the same version"; dump; fi
check "reinstall: nothing restarted, nothing rewritten" test "$(engine_pid)" = "$a0" -a "$(tree_sum)" = "$s0"
# An engine that crash-looped into its start
# limit before the user runs lem install again recovers. Not a test of
# reset-failed: `systemctl --user enable --now` reloads the manager first,
# and a reload rebuilds every unit with fresh start-limit counters
# (systemd 249 and 252). The engine is made to crash by a broken
# enrollment.json, then the file is put back. The copy is root's (no -p):
# a file of the user's outside HOME would break the whole-run check.
ENR="$H/.local/state/lem/enrollment.json"
cp "$ENR" /var/tmp/lemt-enrollment.json
su -l "$U" -c "printf '{}\n' >$ENR" </dev/null
su -l "$U" -c 'systemctl --user restart lem-engine.service' </dev/null 2>/dev/null
for _ in $(seq 1 60); do [ "$(show lem-engine.service ActiveState)" = failed ] && break; sleep 1; done
check "reinstall: the broken engine crash-looped into its start limit [$(show lem-engine.service ActiveState), restarts=$(show lem-engine.service NRestarts)]" \
  test "$(show lem-engine.service ActiveState)" = failed
cat /var/tmp/lemt-enrollment.json >"$ENR" && rm -f /var/tmp/lemt-enrollment.json
if as_user "$H/.local/bin/lem" install --from "$REL/v0.1.0"; then
  check "reinstall: an engine failed at its start limit is started again" engine_on 0.1.0
else
  bad "reinstall: an engine failed at its start limit is started again"
  dump 20
fi
cp "$UNITS/lem-engine.service" /var/tmp/lem-engine.orig
echo "# edited by the user" >>"$UNITS/lem-engine.service"
as_user "$H/.local/bin/lem" install --from "$REL/v0.1.0"
check "reinstall: a unit the user edited is reported and kept" bash -c \
  "grep -q 'lem-engine.service' $OUT && grep -qx '# edited by the user' $UNITS/lem-engine.service"
cp /var/tmp/lem-engine.orig "$UNITS/lem-engine.service"
chown "$U:$U" "$UNITS/lem-engine.service"
su -l "$U" -c 'systemctl --user daemon-reload' </dev/null
if as_user "$H/.local/bin/lem" install --from "$REL/v0.1.0" --enable-linger; then ok "reinstall: --enable-linger"; else bad "reinstall: --enable-linger"; dump; fi
check "linger: enabled with consent, by logind, as the user" bash -c \
  "test -e /var/lib/systemd/linger/$U && test \"\$(loginctl show-user $UIDN --property=Linger --value)\" = yes"
check "linger: recorded as enabled by Lem" grep -q '"linger_enabled_by_lem": true' "$LIB/install.json"

# ==== the coding agents' plugins ===================================================================
# Claude Code on the machine, of a version that loads the plugin, and a user who wants none.
echo "==> plugin"
CLAUDE_SETTINGS="$H/.claude/settings.json"
# By digest: alma9's minimal image has no cmp (diffutils).
same_settings() { [ "$(sha256sum <"$CLAUDE_SETTINGS")" = "$(sha256sum </var/tmp/lemt-claude-settings.json)" ]; }
# The program as its native installer lays it out, the file named by its version, in a folder of
# Claude's that Lem looks in: what is there to read the version from.
su -l "$U" -c 'mkdir -p ~/.claude/local ~/.claude/versions && printf "#!/bin/sh\n" >~/.claude/versions/2.1.400 &&
  chmod 755 ~/.claude/versions/2.1.400 && ln -s ../versions/2.1.400 ~/.claude/local/claude &&
  printf "{\n  \"theme\": \"dark\"\n}\n" >~/.claude/settings.json' </dev/null
cp "$CLAUDE_SETTINGS" /var/tmp/lemt-claude-settings.json
as_user "$H/.local/bin/lem" install --from "$REL/v0.1.0" --no-plugin
nothing_added() { ! said plugin && test ! -e "$LIB/agent/claude" && same_settings; }
check "plugin: --no-plugin adds nothing and says nothing of it" nothing_added

# ==== the update chain ===========================================================================
echo "==> chain"
alive() { holder_same; }

if as_user env LEM_DOWNLOAD_URL="$URL/v0.2.0" sh "$REL/install.sh"; then ok "chain: install.sh over 0.1.0 installs 0.2.0 (an update)"; else bad "chain: install.sh over 0.1.0 installs 0.2.0"; dump 30; fi
check "chain: current 0.2.0, previous 0.1.0, the engine healthy on 0.2.0" bash -c \
  "test \"\$(readlink $LIB/current)\" = 0.2.0 -a \"\$(readlink $LIB/previous)\" = 0.1.0" && check "chain: ... running 0.2.0" engine_on 0.2.0
check "chain: the holder and its shell survived" alive
check "chain: after --no-plugin neither an update nor its engine adds the plugin" nothing_added
su -l "$U" -c 'rm ~/.local/lib/lem/agent/no-plugins' </dev/null # as if installed without --no-plugin

if as_user "$H/.local/bin/lem" update --from "$REL/v0.3.0"; then ok "chain: lem update to 0.3.0"; else bad "chain: lem update to 0.3.0"; dump 30; fi
check "chain: lem update says which file it changed, the two entries and how to take it out" bash -c \
  "grep -qxF \"added Lem's plugin to Claude Code; in $CLAUDE_SETTINGS:\" $OUT &&
   grep -qxF '  extraKnownMarketplaces: {\"lem\": {\"source\":{\"source\":\"directory\",\"path\":\"$LIB/agent/claude\"}}}' $OUT &&
   grep -qxF '  enabledPlugins: {\"lem-agent@lem\": true}' $OUT && grep -qxF 'to take it out: lem plugin remove claude-code' $OUT"
check "chain: the two entries are in Claude Code's settings, beside the user's own" bash -c \
  "grep -q '\"lem-agent@lem\": true' $CLAUDE_SETTINGS && grep -qF '\"$LIB/agent/claude\"' $CLAUDE_SETTINGS &&
   grep -q '\"theme\": \"dark\"' $CLAUDE_SETTINGS && test -f $LIB/agent/claude/lem-agent/hooks/hooks.json"
check "chain: 0.3.0's changed engine unit is placed" grep -q 'this release changed its engine unit' "$UNITS/lem-engine.service"
check "chain: current 0.3.0, previous 0.2.0, 0.1.0 removed after the health check" bash -c \
  "test \"\$(readlink $LIB/current)\" = 0.3.0 -a \"\$(readlink $LIB/previous)\" = 0.2.0 -a ! -e $LIB/0.1.0"
check "chain: the engine healthy on 0.3.0" engine_on 0.3.0
as_user "$H/.local/bin/lem" plugin
check "chain: lem plugin says it is installed" said "Claude Code plugin: installed"
check "chain: ... and that OpenCode is not there" said "OpenCode plugin: OpenCode was not found"
check "chain: without OpenCode nothing of its plugin is there" test ! -e "$LIB/agent/opencode" -a ! -e "$H/.config/opencode"
# OpenCode comes later, as npm lays it out in a folder of the user's own: too old at first.
OPENCODE_LINK="$H/.config/opencode/plugins/lem-agent"
OPENCODE_PKG="$H/.npm-global/lib/node_modules/@opencode/cli"
opencode_is() { printf '{"name":"@opencode/cli","version":"%s"}\n' "$1" >"$OPENCODE_PKG/package.json"; }
su -l "$U" -c "mkdir -p $OPENCODE_PKG/bin ~/.npm-global/bin ~/.config/opencode && printf '#!/bin/sh\ntouch ~/opencode-ran\n' >$OPENCODE_PKG/bin/opencode.exe &&
  chmod 755 $OPENCODE_PKG/bin/opencode.exe && ln -s $OPENCODE_PKG/bin/opencode.exe ~/.npm-global/bin/opencode &&
  printf '{ // mine\n}\n' >~/.config/opencode/opencode.jsonc" </dev/null
opencode_is 2.6.6
as_user "$H/.local/bin/lem" install --from "$REL/v0.3.0"
check "chain: lem install says why an OpenCode too old for it gets none, and what to do" said \
  "note: Lem's plugin was not added to OpenCode: OpenCode 2.6.6 is too old for it, and 2.6.7 or later is needed: update OpenCode, then run lem plugin add opencode."
check "chain: ... and adds nothing" test ! -e "$LIB/agent/opencode" -a ! -e "$H/.config/opencode/plugins"
opencode_is 2.6.7
su -l "$U" -c 'systemctl --user restart lem-engine.service' </dev/null
engine_said() { journalctl --no-pager _UID="$UIDN" _PID="$(engine_pid)" 2>/dev/null | grep -F -- "$1" >/dev/null; }
for _ in $(seq 1 100); do engine_said 'agent plugin: opencode: added' && break; sleep 0.2; done
check "chain: an engine that starts adds the plugin to an agent that came since, and says so in its log" \
  engine_said 'agent plugin: opencode: added'
check "chain: ... by the link that is all of it" bash -c "test \"\$(readlink $OPENCODE_LINK)\" = $LIB/agent/opencode && test -f $OPENCODE_LINK/tui.js"
as_user "$H/.local/bin/lem" plugin remove opencode --yes
check "chain: lem plugin remove opencode takes out the link and leaves Claude Code's" bash -c \
  "test ! -e $H/.config/opencode/plugins && test ! -e $LIB/agent/opencode && grep -q '\"lem-agent@lem\": true' $CLAUDE_SETTINGS"
for _ in $(seq 1 50); do [ "$(readlink "$LIB/lem-open")" = 0.3.0/lem ] && break; sleep 0.2; done
check "chain: xdg-open is 0.3.0's" test "$(readlink -f "$H/.local/bin/xdg-open")" = "$(readlink -f "$LIB/0.3.0/lem")"
check "chain: the shell survived" alive
# What lem status and lem update tell a person to type for an older holder: the running engine
# starts its own version's in its place. One holder and one shell again for the rest of the run.
was="$hpid" wasshell="$hshell"
as_user systemctl --user stop lem-pty-holder.service
for _ in $(seq 1 150); do hpid="$(holder_pid)"; holder_up && [ "${hpid:-0}" -gt 0 ] && [ "$hpid" != "$was" ] && break; sleep 0.2; done
check "chain: 0.1.0's holder stopped by hand ends with its shell, and the engine starts 0.3.0's [pid ${was:-none} -> ${hpid:-none}]" bash -c \
  "test \"${hpid:-0}\" -gt 0 && test \"${hpid:-0}\" != \"${was:-0}\" && ! kill -0 ${wasshell:-none} 2>/dev/null && test \"$(exe_of "${hpid:-0}")\" = $LIB/0.3.0/lem"
[ "${hpid:-0}" -gt 0 ] 2>/dev/null || hpid=""
as_user lem-installer-fixture holder-term create
hterm="$(cat "$OUT")"
hshell="$(pgrep -P "${hpid:-none}" 2>/dev/null | head -n 1)"
check "chain: a shell in 0.3.0's holder [${hterm:-no terminal}, shell pid ${hshell:-none}]" test "${hshell:-0}" -gt 0

if as_user "$H/.local/bin/lem" update --rollback; then ok "chain: lem update --rollback"; else bad "chain: lem update --rollback"; dump 30; fi
check "chain: the rollback says the terminal holder was left running" said "The terminal holder (pid $hpid) was left running"
check "chain: an engine that starts leaves out the plugin the user took out" test ! -e "$LIB/agent/opencode" -a ! -e "$H/.config/opencode/plugins"
as_user "$H/.local/bin/lem" plugin add opencode
check "chain: lem plugin add brings it back, says the link and how to take it out" bash -c \
  "grep -qxF \"added Lem's plugin to OpenCode: $OPENCODE_LINK links to $LIB/agent/opencode\" $OUT &&
   grep -qxF 'to take it out: lem plugin remove opencode' $OUT && test -f $OPENCODE_LINK/tui.js"
as_user "$H/.local/bin/lem" status
check "chain: lem status has a line for each agent" bash -c \
  "grep -qx 'Claude Code plugin: installed' $OUT && grep -qx 'OpenCode plugin: installed' $OUT"
check "chain: rolled back: current 0.2.0, the engine healthy on 0.2.0" bash -c "test \"\$(readlink $LIB/current)\" = 0.2.0" && check "chain: ... running 0.2.0" engine_on 0.2.0
check "chain: the rollback re-rendered 0.2.0's units over 0.3.0's" bash -c "! grep -q 'this release changed its engine unit' $UNITS/lem-engine.service"
check "chain: 0.3.0 is kept, marked failed" bash -c "test -x $LIB/0.3.0/lem && grep -A1 '\"0.3.0\"' $LIB/install.json | grep -q '\"failed\": true'"
check "chain: the shell survived" alive

# One case name for every way this can go wrong (the planted-defect run
# names it): the update must fail, and say it rolled back. The health check
# fails as soon as 0.4.0 hits its start limit (about 10 s), so the
# rollback's start falls inside the 60 s start-limit window: without its
# reset-failed, systemd refuses it ("start request repeated too quickly").
crash_start=$SECONDS
if as_user "$H/.local/bin/lem" update --from "$REL/v0.4.0-crash"; then
  bad "chain: a crash-looping 0.4.0 is rolled back  [the update reported success]"
  dump
else
  check "chain: a crash-looping 0.4.0 is rolled back" said "rolled back to 0.2.0"
  said "rolled back to 0.2.0" || dump 30
fi
check "chain: ... within the start-limit window, not after the 60 s health timeout ($((SECONDS - crash_start)) s)" \
  test "$((SECONDS - crash_start))" -lt 50
check "chain: after the crash, current 0.2.0 and the old engine healthy" bash -c "test \"\$(readlink $LIB/current)\" = 0.2.0" && check "chain: ... running 0.2.0" engine_on 0.2.0
check "chain: both agents still have the plugin after an update that failed" bash -c \
  "test -f $OPENCODE_LINK/tui.js && su -l $U -c '~/.local/bin/lem plugin' </dev/null | grep -c 'plugin: installed$' | grep -qx 2"
check "chain: lem status reports the failed update" bash -c \
  "su -l $U -c '~/.local/bin/lem status' </dev/null | grep -q 'update to 0.4.0 failed'"
check "chain: the shell survived the crash and the rollback" alive

# 0.4.1 crashes after leaving state.json in the
# newest schema this tree reads (a share confirmed in the health window).
# The crash rollback onto 0.2.0, which reads it (`format statereads`), goes
# through; the floor once refused it and left the failed release current.
shared="$(sed -n 's/^format statereads \([0-9]*\)$/\1/p' "$REL/v0.4.1-shared/lem-release.txt")"
if [ -z "$shared" ]; then
  ok "chain: the share-on-disk rollback skipped: this tree declares no format statereads"
elif as_user "$H/.local/bin/lem" update --from "$REL/v0.4.1-shared"; then
  bad "chain: a 0.4.1 that crashes with a share on disk is rolled back  [the update reported success]"
else
  check "chain: a 0.4.1 that crashes with a share on disk is rolled back" said "rolled back to 0.2.0"
  # 0.2.0's engine rewrites the file in schema 1 once it holds no share,
  # so the schema it found is not checked after the start.
  check "chain: ... current 0.2.0 (schema $shared on disk was read)" bash -c "test \"\$(readlink $LIB/current)\" = 0.2.0" &&
    check "chain: ... running 0.2.0" engine_on 0.2.0
  check "chain: the shell survived" alive
fi

s0="$(tree_sum)" a0="$(engine_pid)"
if as_user "$H/.local/bin/lem" update --from "$REL/v0.1.0"; then bad "chain: an older release is refused"; else check "chain: an older release is refused" said "older"; fi
if as_user "$H/.local/bin/lem" update --from "$REL/v0.1.0" --allow-downgrade; then bad "chain: --allow-downgrade without a terminal is refused"; else ok "chain: --allow-downgrade without a terminal is refused"; fi
check "chain: the refusals changed nothing" test "$(tree_sum)" = "$s0" -a "$(engine_pid)" = "$a0"

if as_user "$H/.local/bin/lem" update --from "$REL/v0.5.0-format"; then
  bad "chain: a format change without consent is refused"
else
  check "chain: a format change without consent is refused" said "persisted format"
fi
check "chain: ... before anything changed" test "$(tree_sum)" = "$s0" -a "$(engine_pid)" = "$a0"
if as_user "$H/.local/bin/lem" update --from "$REL/v0.5.0-format" --accept-format-change; then
  bad "chain: the migrating 0.5.0 crashes and cannot be rolled back"
else
  check "chain: the floor refuses the rollback across the format change" said "cannot roll back across a format change"
fi
# After the refusal the failed version, the only binary that reads
# those files, is started again. It hit its start limit seconds ago, and
# nothing reloads the manager in between, so only reset-failed lets that
# start through.
check "chain: the failed 0.5.0 was started again after the refusal (reset-failed)" bash -c "! grep -q 'starting it again failed' $OUT"
# 0.5.0 declares the state format after the tree's (make-releases.sh), and
# wrote it.
next_state="$(sed -n 's/^format state \([0-9]*\)$/\1/p' "$REL/v0.5.0-format/lem-release.txt")"
check "chain: the failed 0.5.0 stays current; state.json keeps 0.5.0's schema ($next_state)" bash -c \
  "test \"\$(readlink $LIB/current)\" = 0.5.0 && grep -q '\"schema\": $next_state, \"written_by\": \"fakelem\"' $H/.local/state/lem/state.json"
check "chain: lem status (0.2.0's binary) says why" bash -c \
  "su -l $U -c '$LIB/0.2.0/lem status' </dev/null | grep -q 'cannot roll back across a format change'"
# Started again after reset-failed, it crash-loops into its start
# limit and then stays stopped. systemd 252 reports a limit reached by an
# automatic restart as Result=exit-code ("Start request repeated too
# quickly" in the journal), not start-limit-hit (the first GitHub run), so
# the check is the outcome: failed, and no further restart.
engine_restarts() { echo "$(show lem-engine.service ActiveState) restarts=$(show lem-engine.service NRestarts)"; }
for _ in $(seq 1 60); do case "$(engine_restarts)" in failed\ *) break ;; esac; sleep 1; done
first="$(engine_restarts)"
sleep 6
second="$(engine_restarts)"
check "chain: the crash-looping engine stops at its start limit and stays stopped [$first, then $second]" \
  bash -c "case '$first' in failed\ *) test '$second' = '$first' ;; *) false ;; esac"
check "chain: the shell survived" alive
check "chain: the terminal holder and its shell survived every update, rollback and crash (same PIDs)" holder_same

# ==== uninstall ==================================================================================
echo "==> uninstall"
if as_user "$LIB/0.2.0/lem" uninstall --yes --disable-linger; then ok "uninstall: lem uninstall --yes --disable-linger"; else bad "uninstall"; dump 30; fi
check "uninstall: the engine's unit is gone from the user manager, and there is no lem-tmux.service" bash -c \
  "test \"\$(su -l $U -c 'systemctl --user show lem-engine.service -p LoadState --value' </dev/null)\" = not-found &&
   test \"\$(su -l $U -c 'systemctl --user show lem-tmux.service -p LoadState --value' </dev/null)\" = not-found"
check "uninstall: no lem process is left" bash -c "! pgrep -u $UIDN -f '$LIB|lem-tmux/tmux.sock' >/dev/null"
check "uninstall: the terminal holder is stopped: no unit, no process, no shell of its, no directory" bash -c \
  "test \"$(show lem-pty-holder.service LoadState)\" = not-found && ! kill -0 ${hpid:-none} 2>/dev/null && ! kill -0 ${hshell:-none} 2>/dev/null &&
   ! pgrep -u $UIDN -f 'pty-holder' >/dev/null && test ! -e $RUN/lem-holder"
check "uninstall: the canaries survive" bash -c \
  "test \"\$(cat $H/.lem/keep)\" = keep && grep -q canary $H/.ssh/authorized_keys && grep -q canary $H/.tmux.conf && test -f $UNITS/foreign.service"
check "uninstall: the state directory is kept" test -f "$H/.local/state/lem/enrollment.json"
check "uninstall: the last line says the account still lists this machine, and where to remove it" bash -c \
  "tail -n 1 $OUT | grep -qxE 'This machine is still in your Lem account\. To remove it, and any copy of it: https://[^ ]+/machines'"
check "uninstall: linger disabled, as Lem had enabled it" test ! -e "/var/lib/systemd/linger/$U"
check "uninstall: says it takes the plugin out of Claude Code's settings, and does" bash -c \
  "grep -qF \"It also takes Lem's plugin out of Claude Code's settings, $CLAUDE_SETTINGS.\" $OUT &&
   grep -qF \"removed Lem's plugin from Claude Code ($CLAUDE_SETTINGS)\" $OUT"
check "uninstall: Claude Code's settings are again byte for byte what the user had" same_settings
check "uninstall: says it takes the plugin out of OpenCode, and does, with the folder it made" bash -c \
  "grep -qF \"It also takes Lem's plugin out of OpenCode, $OPENCODE_LINK.\" $OUT &&
   grep -qF \"removed Lem's plugin from OpenCode ($OPENCODE_LINK)\" $OUT && test ! -e $H/.config/opencode/plugins"
check "uninstall: OpenCode's settings are the user's own, and it was never run" bash -c \
  "test \"\$(cat $H/.config/opencode/opencode.jsonc)\" = '{ // mine
}' && test ! -e $H/opencode-ran"
rm -f /var/tmp/lemt-claude-settings.json
su -l "$U" -c 'rm -r ~/.claude ~/.npm-global ~/.config/opencode' </dev/null
left="$(comm -13 <(echo "$base_home") <(home_list) | grep -v '^\.local/state/lem/' || true)"
check "uninstall: nothing of Lem is left in HOME (only the engine's state)" test -z "$left"
[ -z "$left" ] || note "left: $(tr '\n' ' ' <<<"$left")"
gone="$(comm -23 <(echo "$base_home") <(home_list) || true)"
check "uninstall: nothing that was there before the install is gone" test -z "$gone"
[ -z "$gone" ] || note "gone: $(tr '\n' ' ' <<<"$gone")"
check "uninstall: nothing outside HOME changed over the whole run" test "$(outside)" = "$base_outside"
outside_diff

case_onecommand
systemctl stop lemt-session >/dev/null 2>&1 || true
}

# on_tty CMD [PROMPT ANSWER]...: the shell command line CMD, as the user
# in a login session, on a pseudo-terminal (script) that is its
# controlling terminal, as a person's terminal is (the session's one: `su
# -c` itself leaves none, which is also why as_user has no terminal). Each
# ANSWER is typed on that terminal once its PROMPT (a fixed string) is on
# it, in order, as a person answers what is asked. The terminal's output
# goes to OUT; the status is CMD's (killed after 240 s: an unanswered
# question shows as that).
# The linger question's tail (its head has an apostrophe, which the
# checks' quoting cannot hold): it ends in [Y/n], Enter is yes.
LINGER='Recommended for servers (runs loginctl enable-linger) [Y/n]'
on_tty() {
  local cmd="$1" fifo=/var/tmp/lemt-tty.in pid rc killer
  shift
  rm -f "$fifo"
  mkfifo -m 0600 "$fifo"
  exec 3<>"$fifo"
  : >"$OUT"
  # su -c starts a new session without a terminal, so script runs inside
  # it: a new pseudo-terminal, the controlling terminal of CMD, fed from
  # the FIFO and echoed to OUT. A background job starts with Ctrl-C and
  # Ctrl-\ ignored, which no shell under it could undo; a person's
  # terminal has them.
  (
    trap - INT QUIT
    exec su -l "$U" -c "script -qfec $(printf '%q' "$cmd") /dev/null"
  ) <"$fifo" >"$OUT" 2>&1 &
  pid=$!
  (sleep 240; kill "$pid" 2>/dev/null) &
  killer=$!
  while [ $# -ge 2 ]; do
    for _ in $(seq 1 480); do
      if grep -qF -- "$1" "$OUT"; then
        sleep 1
        printf '%s\n' "$2" >&3
        break
      fi
      kill -0 "$pid" 2>/dev/null || break 2
      sleep 0.5
    done
    shift 2
  done
  wait "$pid"
  rc=$?
  kill "$killer" 2>/dev/null
  exec 3>&-
  rm -f "$fifo"
  return "$rc"
}

# The one-command install, against the harness's control plane: the fixture
# server, with a browser behind it that answers a machine once it holds the
# line or the link (lem-installer-fixture line, or the link this harness
# reads off the terminal), and that logs every request it is sent. The
# machine is unenrolled for it: the fixture's enrollment is moved aside.
#   a line   (Add machine's): no terminal needed; enrols with no question,
#            names who added it; the token is in no argument lem install
#            gets, no file, nothing printed, nothing the control plane is
#            sent; used once; on an enrolled machine, an update only
#   the bare line  at a terminal: the link and its QR code on the terminal,
#            under the warning; without one: nothing shown, exit 3, the
#            command that finishes it
case_onecommand() {
  echo "==> one command: a line, the bare line at a terminal, and without one"
  local cpo=https://localhost:8443 bare line tok resume rc
  local warn='Open this yourself: whoever opens it gets this machine.'
  bare="cat $REL/install.sh | env LEM_DOWNLOAD_URL=$URL/v0.1.0 sh -s -- --cp $cpo"
  mv "$H/.local/state/lem" "$H/.local/state/lem.fixture"
  accepted() { grep -c 'enroll decision accept' "$LOG"; }
  starts() { grep -c 'enroll start shown' "$LOG"; }
  # The secret in every form it could leak in (base64url, base64, hex; of the secret and of
  # the token's bytes), nowhere in all the control plane saw and logged.
  unseen() { # TOKEN-OR-LINK
    local f fs
    fs="$(lem-installer-fixture forms "$1")" && [ "$(wc -l <<<"$fs")" = 6 ] || return 1
    # The log does hold what was sent: the rid goes in every start.
    grep -F 'enroll request' "$LOG" | grep -F '"rid"' >/dev/null || return 1
    for f in $fs; do
      if grep -qiF -- "$f" "$LOG"; then return 1; fi
    done
  }
  # The person opens the link the terminal shows, in a browser of theirs.
  opens_link() {
    ( for _ in $(seq 1 480); do
        l="$(sed 's/\x1b\[[0-9;]*m//g' "$OUT" | grep -ao 'https://[^ ]*/add#k=[A-Za-z0-9_-]*' | head -n 1)"
        if [ -n "$l" ]; then printf '%s\n' "$l" >/var/tmp/lemt-browser; printf '%s\n' "$l" >/var/tmp/lemt-link; exit 0; fi
        sleep 0.5
      done ) &
  }
  rm -f /var/tmp/lemt-browser /var/tmp/lemt-link
  local acc0 st0
  acc0="$(accepted)"
  st0="$(starts)"

  # (1) The bare line with no terminal (setsid: as CI, or ssh without -t):
  # installed, nothing shown, exit 3, the command that finishes it.
  setsid -w su -l "$U" -c "$bare" </dev/null >"$OUT" 2>&1
  rc=$?
  resume="$(sed -n 's|^    \(/.*/lem install --from /.*\)$|\1|p' "$OUT" | head -n 1)"
  check "one command: the bare line without a terminal: installed and waiting, exit 3, no link (rc $rc)" bash -c \
    "test $rc = 3 && grep -qF 'Lem is installed. One step is left' $OUT && grep -qF 'one step is left, the command printed above' $OUT && ! grep -q '#k=' $OUT && test \"\$(grep -c 'enroll start shown' $LOG)\" = $st0"
  check "one command: ... the engine is not started before enrollment" test "$(show lem-engine.service ActiveState)" != active
  check "one command: ... the printed command is absolute, names this staging directory and the --cp ($resume)" bash -c '
    case "$1" in "$2/current/lem install --from $2/.staging-"*" --cp $3") d="${1#* --from }"; test -d "${d%% --cp *}" ;; *) false ;; esac' _ "$resume" "$LIB" "$cpo"
  setsid -w su -l "$U" -c "$LIB/current/lem enroll --cp $cpo" </dev/null >"$OUT" 2>&1
  rc=$?
  check "one command: lem enroll without a terminal: exit 3, run it in a terminal, nothing started (rc $rc)" bash -c \
    "test $rc = 3 && grep -qF 'run lem enroll in a terminal' $OUT && test \"\$(grep -c 'enroll start shown' $LOG)\" = $st0 && test ! -e $H/.local/state/lem/enrollment.json"

  # (2) The printed command at a terminal: the link and its QR code, there
  # only; the person opens it; enrolled; the linger question after.
  opens_link
  if [ -n "$resume" ] && on_tty "$resume" "$LINGER" n; then
    ok "one command: the printed command at a terminal shows a link, and opening it finishes the install"
  else
    bad "one command: the printed command at a terminal shows a link, and opening it finishes the install"
    dump 40
  fi
  check "one command: ... the warning, the link and a QR code on the terminal" bash -c \
    "grep -qF '$warn' $OUT && grep -q '/add#k=' $OUT && grep -q '▀\|▄\|█' $OUT"
  check "one command: ... who added it and how to undo it" bash -c \
    "grep -qF 'Added to Lem by Firefox on Linux, ' $OUT && grep -qF 'account person@lem-installer-test.invalid, as the service reports it.' $OUT && grep -qF 'lem uninstall --purge-state' $OUT"
  check "one command: ... the link's secret reached the control plane in no form" unseen "$(cat /var/tmp/lemt-link 2>/dev/null)"
  check "one command: ... enrolled, nothing pinned beside it, engine running 0.1.0" bash -c \
    "grep -q '\"cp_origin\": *\"$cpo\"' $H/.local/state/lem/enrollment.json && test ! -e $H/.local/state/lem/trust.json && test \"\$(grep -c 'enroll decision accept' $LOG)\" = $((acc0 + 1))"
  check "one command: ... the engine runs 0.1.0" engine_on 0.1.0
  check "one command: ... the linger question came after; answered no, linger stays off" bash -c \
    "grep -qF '$LINGER' $OUT && grep -qF 'Linger left off' $OUT && test ! -e /var/lib/systemd/linger/$U"
  check "one command: ... the staging directory is gone" bash -c "! ls -d $LIB/.staging-* >/dev/null 2>&1"

  # (2b) Uninstalled at a terminal, Enter at the question of the account: the
  # machine removes itself there with its own key, and its state says so.
  if on_tty "$LIB/0.1.0/lem uninstall" "Uninstall Lem?" y "Remove this machine, and any copy of it, from your Lem account too? [Y/n]" ""; then
    ok "one command: lem uninstall at a terminal"
  else
    bad "one command: lem uninstall at a terminal"
    dump 20
  fi
  check "one command: ... the machine is removed from the account, by its own key" bash -c \
    "grep -qF 'Removed from your Lem account.' $OUT && ! grep -qF 'in your Lem account' $OUT && test \"\$(grep -c 'leave accepted' $LOG)\" = 1 && test -f $H/.local/state/lem/revoked"

  # (3) A line from Add machine, with no terminal at all: enrolled in one
  # run, no question; the token nowhere it could stay.
  mv "$H/.local/state/lem" "$H/.local/state/lem.shown"
  tok="$(lem-installer-fixture line)"
  line="cat $REL/install.sh | env LEM_DOWNLOAD_URL=$URL/v0.1.0 sh -s -- --cp $cpo $tok"
  setsid -w su -l "$U" -c "$line" </dev/null >"$OUT" 2>&1
  rc=$?
  check "one command: a line without a terminal installs, enrols and starts Lem in one run (rc $rc)" bash -c \
    "test $rc = 0 && grep -qF 'Added to Lem by Firefox on Linux, ' $OUT && test \"\$(grep -c 'enroll decision accept' $LOG)\" = $((acc0 + 2)) && test ! -e $H/.local/state/lem/trust.json"
  check "one command: ... the engine runs 0.1.0" engine_on 0.1.0
  check "one command: ... the token is in nothing printed and no file of the user's" bash -c \
    "! grep -qF '$tok' $OUT && ! grep -rqF '$tok' $H/.local $H/.config 2>/dev/null"
  check "one command: ... the token's secret reached the control plane in no form" unseen "$tok"
  check "one command: ... lem install got the token in no argument" bash -c "! grep -F 'running ' $OUT | grep -qF '$tok'"
  # The engine is started by lem install, which read the token and removed it from its own
  # environment: neither the engine's environment nor its unit holds it.
  local epid
  epid="$(show lem-engine.service MainPID)"
  check "one command: ... the engine's environment and unit hold no token (pid $epid)" bash -c "
    test \"\${1:-0}\" -gt 1 && runuser -u $U -- cat /proc/\$1/environ | tr '\\0' '\\n' >/tmp/lemt-environ &&
      grep -q '^HOME=' /tmp/lemt-environ && ! grep -qF -- '$tok' /tmp/lemt-environ && ! grep -q '^LEM_TOKEN=' /tmp/lemt-environ &&
      u=\$(su -l $U -c 'systemctl --user show lem-engine.service --property=FragmentPath --value') && test -s \"\$u\" && ! grep -qF -- '$tok' \"\$u\"" _ "$epid"

  # (3b) A line run as root, as under sudo sh -s -- ... token: refused before anything is
  # downloaded or started; no enrollment began, the token was not spent.
  local rtok reqs0
  rtok="$(lem-installer-fixture line)"
  reqs0="$(grep -c 'enroll request' "$LOG")"
  cat "$REL/install.sh" | env LEM_DOWNLOAD_URL="$URL/v0.1.0" sh -s -- --cp "$cpo" "$rtok" >"$OUT" 2>&1
  rc=$?
  check "one command: a line run as root: refused, no enrollment request, nothing in root's home (rc $rc)" bash -c \
    "test $rc != 0 && grep -qF 'refusing to run as root' $OUT && test \"\$(grep -c 'enroll request' $LOG)\" = $reqs0 && test ! -e /root/.local/state/lem && test ! -e /root/.local/lib/lem"
  printf '%s\n' "$tok" >/var/tmp/lemt-browser

  # (4) The same line again on this enrolled machine: an update only,
  # enrollment untouched, and it says so.
  local keys0
  keys0="$(cd "$H/.local/state/lem" && sha256sum enrollment.json identity.key 2>&1)"
  setsid -w su -l "$U" -c "$line" </dev/null >"$OUT" 2>&1
  rc=$?
  check "one command: a line on an enrolled machine: updated, the line's token not used (rc $rc)" bash -c \
    "test $rc = 0 && grep -qF 'already in Lem: the line' $OUT && test \"\$(cd $H/.local/state/lem && sha256sum enrollment.json identity.key 2>&1)\" = '$keys0'"

  # (5) The same line on a machine not enrolled: it was used, and says so.
  as_user "$LIB/0.1.0/lem" uninstall --yes || { bad "one command: uninstall between the cases"; dump 20; }
  mv "$H/.local/state/lem" "$H/.local/state/lem.line"
  setsid -w su -l "$U" -c "$line" </dev/null >"$OUT" 2>&1
  rc=$?
  check "one command: a used line: already used, not enrolled (rc $rc)" bash -c \
    "test $rc = 1 && grep -qF 'this line was already used' $OUT && test ! -e $H/.local/state/lem/enrollment.json"
  as_user "$LIB/0.1.0/lem" uninstall --yes || { bad "one command: the last uninstall"; dump 20; }
  rm -f /var/tmp/lemt-browser /var/tmp/lemt-link
}

# ==== tmuxera: from v0.1.11, the last release that kept its terminals in tmux =====================
case_tmuxera() {
echo "==> tmuxera: a machine installed by v0.1.11 (lem-tmux.service), its own updater, then install.sh"
local T="$REL/tmux-0.0.11"
if [ ! -d "$T" ]; then
  bad "tmuxera: no tmux-0.0.11 release in $REL (make-releases.sh got no TMUX_SRC)"
  return
fi
systemd-run --quiet --unit="lemt-session-tmuxera" su -l "$U" -c 'exec sleep infinity'
for _ in $(seq 1 100); do [ -S "$RUN/systemd/private" ] && break; sleep 0.2; done
as_user lem-installer-fixture enroll || { bad "tmuxera: the enrollment fixture"; dump; }
local home0 sd="$H/.local/state/lem" SOCK="$RUN/lem-tmux/tmux.sock" tshell t1 keys0 state0 epid tmuxbin
home0="$(home_list)"
if as_user env LEM_DOWNLOAD_URL="$URL/tmux-0.0.11" sh "$T/install.sh"; then
  ok "tmuxera: v0.1.11's install.sh installed it (as 0.0.11)"
else
  bad "tmuxera: v0.1.11's install.sh installed it"
  dump 30
fi
check "tmuxera: lem-tmux.service active, and the engine running 0.0.11" bash -c "test \"\$(su -l $U -c 'systemctl --user show lem-tmux.service -p ActiveState --value' </dev/null)\" = active" &&
  check "tmuxera: ... running 0.0.11" engine_on 0.0.11
su -l "$U" -c "tmux -S $SOCK new-session -d -s lemtx 'sleep 1000000'" </dev/null
tshell="$(su -l "$U" -c "tmux -S $SOCK display-message -p -t lemtx '#{pane_pid}'" </dev/null)"
t1="$(tmux_pid)"
check "tmuxera: a shell in the old terminal server" test "${tshell:-0}" -gt 0
talive() { kill -0 "$tshell" 2>/dev/null && [ "$(tmux_pid)" = "$t1" ]; }
keys0="$(cd "$sd" && sha256sum enrollment.json identity.key 2>&1)"
state0="$(tree_sum)"
epid="$(engine_pid)"

# v0.1.11's own lem update against this tree's release: refused at the manifest's header
# (lem-release v3), before anything is changed.
if as_user env LEM_DOWNLOAD_URL="$URL/v0.1.0" "$H/.local/bin/lem" update; then
  bad "tmuxera: v0.1.11's lem update refuses this tree's release"
  dump 20
else
  ok "tmuxera: v0.1.11's lem update refuses this tree's release"
fi
check "tmuxera: ... saying it is a newer manifest format, to be installed by hand" said "newer manifest format than this lem can read"
check "tmuxera: ... and nothing changed: the installation, the engine's PID, the version, the old terminal server and its shell" bash -c \
  "test '$(tree_sum)' = '$state0' && test \"\$(su -l $U -c 'systemctl --user show lem-engine.service -p MainPID --value' </dev/null)\" = '$epid' && test \"\$(readlink $LIB/current)\" = 0.0.11" &&
  check "tmuxera: ... the old terminal server and its shell still run" talive
check "tmuxera: ... and its staging directory is gone" bash -c "! ls -d $LIB/.staging-* 2>/dev/null"

# A release whose engine fails its health check, installed by this tree's lem (the release's own
# lem is the failing one, so it cannot install itself): the rollback to 0.0.11 places its units
# again, and the old terminal server is never stopped.
local newlem=/var/tmp/lemt-newlem
rm -rf "$newlem" && mkdir -p "$newlem" &&
  tar -xzf "$(ls "$REL"/v0.1.0/lem_0.1.0_linux_*.tar.gz | grep "_$(dpkg --print-architecture 2>/dev/null || uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/').tar.gz")" -C "$newlem" lem &&
  chmod 0755 "$newlem" "$newlem/lem"
if as_user "$newlem/lem" install --from "$REL/v0.4.0-crash"; then
  bad "tmuxera: a failed update from 0.0.11 rolls back with the old terminal server intact  [it reported success]"
  dump 30
else
  check "tmuxera: a failed update from 0.0.11 rolls back with the old terminal server intact" said "rolled back to 0.0.11"
  said "rolled back to 0.0.11" || dump 40
fi
check "tmuxera: ... it said first that the old terminal server goes once the new engine is healthy, and did not retire it" bash -c \
  "grep -qF 'which ends the shells still open in it' $OUT && ! grep -qF 'Retiring lem-tmux.service' $OUT"
rm -rf "$newlem"
check "tmuxera: ... current 0.0.11, its engine running" bash -c "test \"\$(readlink $LIB/current)\" = 0.0.11" &&
  check "tmuxera: ... running 0.0.11" engine_on 0.0.11
check "tmuxera: ... lem-tmux.service kept its PID and its unit file, and the shell runs" bash -c "test -f $UNITS/lem-tmux.service" &&
  check "tmuxera: ... the shell in the old terminal server survived" talive

# The way up: install.sh of this tree's release. The old terminal server goes once the new engine
# is healthy, and not before; the enrollment stays.
if as_user env LEM_DOWNLOAD_URL="$URL/v0.1.0" sh "$REL/install.sh"; then
  ok "tmuxera: install.sh of this tree's 0.1.0 over 0.0.11"
else
  bad "tmuxera: install.sh of this tree's 0.1.0 over 0.0.11"
  dump 40
fi
check "tmuxera: ... install.sh and lem install said so before the update, and it was retired after the health check" bash -c \
  "s=\$(grep -nF 'this machine runs the terminal server of an earlier Lem' $OUT | head -n 1 | cut -d: -f1)
   n=\$(grep -nF 'which ends the shells still open in it' $OUT | grep -vF 'earlier Lem (' | head -n 1 | cut -d: -f1)
   h=\$(grep -nF 'checking that version 0.1.0 is healthy' $OUT | head -n 1 | cut -d: -f1)
   r=\$(grep -nF 'Retiring lem-tmux.service' $OUT | head -n 1 | cut -d: -f1)
   test -n \"\$s\" -a -n \"\$n\" -a -n \"\$h\" -a -n \"\$r\" && test \"\$s\" -lt \"\$n\" -a \"\$n\" -lt \"\$h\" -a \"\$h\" -lt \"\$r\""
check "tmuxera: ... current 0.1.0, previous 0.0.11" bash -c \
  "test \"\$(readlink $LIB/current)\" = 0.1.0 -a \"\$(readlink $LIB/previous)\" = 0.0.11" && check "tmuxera: ... running 0.1.0" engine_on 0.1.0
check "tmuxera: lem-tmux.service is retired: not loaded, no unit file, no tmux.conf, no socket directory" bash -c \
  "test \"\$(su -l $U -c 'systemctl --user show lem-tmux.service -p LoadState --value' </dev/null)\" = not-found && test ! -e $UNITS/lem-tmux.service &&
   test ! -e $H/.config/lem/tmux.conf && test ! -e $RUN/lem-tmux"
check "tmuxera: ... and the shell in it ended with it" bash -c "! kill -0 $tshell 2>/dev/null"
check "tmuxera: install.json names neither file" bash -c "! grep -qF '\"$UNITS/lem-tmux.service\"' $LIB/install.json && ! grep -qF '\"$H/.config/lem/tmux.conf\"' $LIB/install.json"
check "tmuxera: the enrollment and the device key are unchanged" test "$(cd "$sd" && sha256sum enrollment.json identity.key 2>&1)" = "$keys0"
check "tmuxera: the engine started its terminal holder" bash -c "test -S $RUN/lem-holder/holder.sock"

# Back to 0.0.11, which needs tmux: refused, before anything changes, while there is none.
local s1
s1="$(tree_sum)"
epid="$(engine_pid)"
tmuxbin="$(command -v tmux)"
mv "$tmuxbin" "$tmuxbin.lemt-off"
if as_user "$H/.local/bin/lem" update --rollback; then bad "tmuxera: --rollback to 0.0.11 without tmux is refused"; dump 20; else ok "tmuxera: --rollback to 0.0.11 without tmux is refused"; fi
mv "$tmuxbin.lemt-off" "$tmuxbin"
check "tmuxera: ... saying why, and nothing changed" bash -c \
  "grep -q 'keeps Lem.s terminals in tmux' $OUT && test '$(tree_sum)' = '$s1' && test \"\$(readlink $LIB/current)\" = 0.1.0" &&
  check "tmuxera: ... the engine still runs 0.1.0, not restarted" bash -c "test \"$(engine_pid)\" = '$epid'"

# With tmux: done, from 0.0.11's own stored release, its terminal server started again.
if as_user "$H/.local/bin/lem" update --rollback; then ok "tmuxera: --rollback to 0.0.11 with tmux"; else bad "tmuxera: --rollback to 0.0.11 with tmux"; dump 30; fi
check "tmuxera: ... current 0.0.11, running" bash -c "test \"\$(readlink $LIB/current)\" = 0.0.11" && check "tmuxera: ... running 0.0.11" engine_on 0.0.11
check "tmuxera: ... lem-tmux.service placed again from 0.0.11's own template, and active, with its tmux.conf" bash -c \
  "test -s $UNITS/lem-tmux.service && test \"\$(sed 's|@TMUX_BIN@|\"$tmuxbin\"|' $LIB/0.0.11/units/lem-tmux.service)\" = \"\$(cat $UNITS/lem-tmux.service)\" &&
   test -f $H/.config/lem/tmux.conf && test \"\$(su -l $U -c 'systemctl --user show lem-tmux.service -p ActiveState --value' </dev/null)\" = active"

# Uninstall by this tree's lem, with the old terminal server back: it goes too.
if as_user "$LIB/0.1.0/lem" uninstall --yes; then ok "tmuxera: this tree's lem uninstall --yes over 0.0.11"; else bad "tmuxera: lem uninstall"; dump 30; fi
check "tmuxera: ... it said it removes the old terminal server" said "It also stops lem-tmux.service"
check "tmuxera: no Lem unit is left in the user manager, and no socket directory" bash -c \
  "for u in lem-engine.service lem-tmux.service; do test \"\$(su -l $U -c \"systemctl --user show \$u -p LoadState --value\" </dev/null)\" = not-found || exit 1; done; test ! -e $RUN/lem-tmux"
check "tmuxera: no lem or Lem tmux process is left" bash -c "! pgrep -u $UIDN -f '$LIB|lem-tmux/tmux.sock' >/dev/null"
local left
left="$(comm -13 <(echo "$home0") <(home_list) | grep -v '^\.local/state/lem/' || true)"
check "tmuxera: nothing of Lem is left in HOME (only the engine's state)" test -z "$left"
[ -z "$left" ] || note "left: $(tr '\n' ' ' <<<"$left")"
systemctl stop lemt-session-tmuxera >/dev/null 2>&1 || true
}

# ==== rc: from v0.2.0-rc.1, terminals in the holder, the tmux unit still shipped ==================
case_rc() {
echo "==> rc: a machine installed by v0.2.0-rc.1 (its own updater), then install.sh"
local R="$REL/rc-0.0.12"
if [ ! -d "$R" ]; then
  bad "rc: no rc-0.0.12 release in $REL (make-releases.sh got no RC_SRC)"
  return
fi
systemd-run --quiet --unit="lemt-session-rc" su -l "$U" -c 'exec sleep infinity'
for _ in $(seq 1 100); do [ -S "$RUN/systemd/private" ] && break; sleep 0.2; done
as_user lem-installer-fixture enroll || { bad "rc: the enrollment fixture"; dump; }
local home0 sd="$H/.local/state/lem" keys0 state0 epid rterm
home0="$(home_list)"
if as_user env LEM_DOWNLOAD_URL="$URL/rc-0.0.12" sh "$R/install.sh"; then
  ok "rc: v0.2.0-rc.1's install.sh installed it (as 0.0.12)"
else
  bad "rc: v0.2.0-rc.1's install.sh installed it"
  dump 30
fi
check "rc: lem-tmux.service active, the engine running 0.0.12" bash -c "test \"\$(su -l $U -c 'systemctl --user show lem-tmux.service -p ActiveState --value' </dev/null)\" = active" &&
  check "rc: ... running 0.0.12" engine_on 0.0.12
for _ in $(seq 1 100); do [ -S "$RUN/lem-holder/holder.sock" ] && break; sleep 0.2; done
as_user lem-installer-fixture holder-term create
rterm="$(cat "$OUT")"
check "rc: a terminal in its holder [${rterm:-none}]" bash -c "su -l $U -c 'lem-installer-fixture holder-term status $rterm' </dev/null | grep -qx running"
keys0="$(cd "$sd" && sha256sum enrollment.json identity.key 2>&1)"
state0="$(tree_sum)"
epid="$(engine_pid)"
if as_user env LEM_DOWNLOAD_URL="$URL/v0.1.0" "$H/.local/bin/lem" update; then
  bad "rc: v0.2.0-rc.1's lem update refuses this tree's release"
  dump 20
else
  ok "rc: v0.2.0-rc.1's lem update refuses this tree's release"
fi
check "rc: ... saying it is a newer manifest format, and nothing changed" bash -c \
  "grep -qF 'newer manifest format than this lem can read' $OUT && test '$(tree_sum)' = '$state0' && test \"\$(readlink $LIB/current)\" = 0.0.12 &&
   test \"\$(su -l $U -c 'systemctl --user show lem-engine.service -p MainPID --value' </dev/null)\" = '$epid'"
if as_user env LEM_DOWNLOAD_URL="$URL/v0.1.0" sh "$REL/install.sh"; then ok "rc: install.sh of this tree's 0.1.0 over 0.0.12"; else bad "rc: install.sh of this tree's 0.1.0 over 0.0.12"; dump 40; fi
check "rc: ... current 0.1.0" bash -c "test \"\$(readlink $LIB/current)\" = 0.1.0" && check "rc: ... running 0.1.0" engine_on 0.1.0
check "rc: lem-tmux.service retired after the health check: not loaded, no unit file, no tmux.conf" bash -c \
  "grep -qF 'Retiring lem-tmux.service' $OUT && test \"\$(su -l $U -c 'systemctl --user show lem-tmux.service -p LoadState --value' </dev/null)\" = not-found &&
   test ! -e $UNITS/lem-tmux.service && test ! -e $H/.config/lem/tmux.conf"
check "rc: the holder's terminal outlived the update" bash -c "su -l $U -c 'lem-installer-fixture holder-term status $rterm' </dev/null | grep -qx running"
check "rc: the enrollment and the device key are unchanged" test "$(cd "$sd" && sha256sum enrollment.json identity.key 2>&1)" = "$keys0"
if as_user "$LIB/0.1.0/lem" uninstall --yes --remove-from-account; then ok "rc: lem uninstall --yes --remove-from-account"; else bad "rc: lem uninstall"; dump 30; fi
check "rc: with no control plane to be reached, it says that the account still lists this machine" bash -c \
  "grep -qF 'Asking Lem to remove this machine failed: ' $OUT && tail -n 1 $OUT | grep -qF 'This machine is still in your Lem account. To remove it, and any copy of it: https://' && test ! -e $sd/revoked"
local left
left="$(comm -13 <(echo "$home0") <(home_list) | grep -v '^\.local/state/lem/' || true)"
check "rc: nothing of Lem is left in HOME (only the engine's state)" test -z "$left"
[ -z "$left" ] || note "left: $(tr '\n' ' ' <<<"$left")"
systemctl stop lemt-session-rc >/dev/null 2>&1 || true
}

# A machine on v0.2.3, the last engine before operations were sealed, updated the way the
# dashboard's Update has it do: the engine starts its own `lem update --version X` as a unit
# of the user's service manager (its argv, as selfupdate.Starter builds it), and the release
# it installs runs on the same enrollment with no other step. The download address is the
# only thing added: the harness serves its releases at its own.
case_prod() {
echo "==> prod: a machine on v0.2.3 (as 0.0.13) updated as its engine does it"
local R="$REL/prod-0.0.13"
if [ ! -d "$R" ]; then
  bad "prod: no prod-0.0.13 release in $REL (make-releases.sh got no PROD_SRC)"
  return
fi
systemd-run --quiet --unit="lemt-session-prod" su -l "$U" -c 'exec sleep infinity'
for _ in $(seq 1 100); do [ -S "$RUN/systemd/private" ] && break; sleep 0.2; done
as_user lem-installer-fixture enroll || { bad "prod: the enrollment fixture"; dump; }
local sd="$H/.local/state/lem" keys0 pterm
# The earlier cases' engines made one; a machine on v0.2.3 never had one.
rm -f "$sd/machine.secret"
if as_user env LEM_DOWNLOAD_URL="$URL/prod-0.0.13" sh "$R/install.sh"; then
  ok "prod: v0.2.3's install.sh installed it (as 0.0.13)"
else
  bad "prod: v0.2.3's install.sh installed it"
  dump 30
fi
check "prod: ... running 0.0.13" engine_on 0.0.13
for _ in $(seq 1 100); do [ -S "$RUN/lem-holder/holder.sock" ] && break; sleep 0.2; done
as_user lem-installer-fixture holder-term create
pterm="$(cat "$OUT")"
check "prod: a terminal in its holder [${pterm:-none}]" bash -c "su -l $U -c 'lem-installer-fixture holder-term status $pterm' </dev/null | grep -qx running"
keys0="$(cd "$sd" && sha256sum enrollment.json identity.key 2>&1)"
check "prod: ... no machine secret yet" test ! -e "$sd/machine.secret"
if as_user systemd-run --user --collect --quiet --unit=lem-update --description="Lem update" \
  --setenv=LEM_DOWNLOAD_URL="$URL/v0.1.0" -- "$LIB/0.0.13/lem" update --version 0.1.0; then
  ok "prod: the engine's update unit started"
else
  bad "prod: the engine's update unit started"
  dump 20
fi
for _ in $(seq 1 300); do [ "$(current)" = 0.1.0 ] && engine_on 0.1.0 && break; sleep 0.2; done
check "prod: ... current 0.1.0, the engine running it" bash -c "test \"\$(readlink $LIB/current)\" = 0.1.0" && check "prod: ... running 0.1.0" engine_on 0.1.0
check "prod: the enrollment and the device key are unchanged" test "$(cd "$sd" && sha256sum enrollment.json identity.key 2>&1)" = "$keys0"
for _ in $(seq 1 100); do [ -s "$sd/machine.secret" ] && break; sleep 0.2; done
check "prod: the new engine made its machine secret on its own, and pinned nothing else" bash -c \
  "test -s $sd/machine.secret && test ! -e $sd/trust.json"
check "prod: the holder's terminal outlived the update" bash -c "su -l $U -c 'lem-installer-fixture holder-term status $pterm' </dev/null | grep -qx running"
# The update's own unit holds the installer's lock until it has checked the new engine's health.
for _ in $(seq 1 300); do case "$(show lem-update.service ActiveState)" in active | activating | deactivating) sleep 0.2 ;; *) break ;; esac; done
if as_user "$LIB/0.1.0/lem" uninstall --yes; then ok "prod: lem uninstall --yes"; else bad "prod: lem uninstall"; dump 30; fi
systemctl stop lemt-session-prod >/dev/null 2>&1 || true
}

# A published release, downloaded by release-verify.yml and copied
# into /srv/releases/shipped/, through its own install.sh (which pins the
# production key) up to the hand-over. Without systemd lem install then
# stops at its preflight, which is expected here.
case_shipped() {
  echo "==> shipped: the downloaded release through its own install.sh"
  local v id stage
  v="$(sed -n '2s/^version //p' "$REL/shipped/lem-release.txt")"
  as_user env LEM_DOWNLOAD_URL="$URL/shipped" LEM_VERSION="$v" sh "$REL/shipped/install.sh"
  check "shipped: install.sh verified $v with the key it pins" said "verified release $v ("
  check "shipped: ... and handed over to the verified lem install" said "install --release-dir"
  id="$(sed -n 's/.*signed by key \([0-9A-F]\{16\}\)$/\1/p' "$OUT" | head -n 1)"
  stage="$(find "$LIB" -maxdepth 1 -name '.staging-*' | head -n 1)"
  check "shipped: the shipped lem is no test build and pins exactly that key ($id)" bash -c \
    "test -n '$id' && test -x '$stage/lem' && test \"\$(su -l $U -c '$stage/lem version --keys' </dev/null)\" = '$id' &&
     ! su -l $U -c '$stage/lem version' </dev/null | grep -q 'TEST BUILD'"
}

sections=("$@")
[ "${#sections[@]}" -gt 0 ] || sections=(bootstrap lifecycle)
setup
for s in "${sections[@]}"; do
  case "$s" in
    bootstrap) case_bootstrap ;;
    shipped) case_shipped ;;
    lifecycle) [ "${LEM_T_BOOTSTRAP_ONLY:-}" != 1 ] || { bad "the lifecycle cases need systemd"; continue; }; case_lifecycle ;;
    tmuxera) [ "${LEM_T_BOOTSTRAP_ONLY:-}" != 1 ] || { bad "the tmuxera cases need systemd"; continue; }; case_tmuxera ;;
    rc) [ "${LEM_T_BOOTSTRAP_ONLY:-}" != 1 ] || { bad "the rc cases need systemd"; continue; }; case_rc ;;
    prod) [ "${LEM_T_BOOTSTRAP_ONLY:-}" != 1 ] || { bad "the prod cases need systemd"; continue; }; case_prod ;;
    *) bad "unknown section $s" ;;
  esac
done
[ "$fails" = 0 ] || [ "$diagged" = 1 ] || diag
echo "installer-test: $passes passed, $fails failed"
[ "$fails" = 0 ]
