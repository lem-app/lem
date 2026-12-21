#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The hooks' input over a socket, as an agent's harness may give it: a socket
# is read through the open descriptor alone, never opened again by its path.
GS=/tmp/gs
mkdir -p "$GS"
cat >"$GS/over-socket.pl" <<'PL'
# over-socket.pl TEXT COMMAND...: COMMAND with TEXT on a socket as its stdin.
use strict;
use Socket;
my $text = shift;
socketpair(my $ours, my $theirs, AF_UNIX, SOCK_STREAM, PF_UNSPEC) or die "socketpair: $!";
my $pid = fork() // die "fork: $!";
if (!$pid) {
  close $ours;
  open(STDIN, '<&', $theirs) or die "stdin: $!";
  close $theirs;
  exec @ARGV or die "exec: $!";
}
close $theirs;
$SIG{PIPE} = 'IGNORE';
syswrite($ours, $text);
shutdown($ours, 1);
waitpid($pid, 0);
exit($? & 127 ? 128 : $? >> 8);
PL
gs() { # HOOK COMMAND: the hook's exit code, its input on a socket
  local hook="$1"
  perl "$GS/over-socket.pl" "$(jq -nc --arg c "$2" '{cwd: "/work/repo", tool_name: "Bash", tool_input: {command: $c}}')" \
    env PATH=/usr/bin:/bin bash "${GS_HOOKS:-scripts/hooks}/$hook.sh" 2>"$GS/err"
}
gs_is() { # EXIT CODE HOOK COMMAND
  local want="$1" rc=0
  shift
  gs "$@" || rc=$?
  [ "$rc" = "$want" ]
}
check "guards over a socket: the test's own input is a socket" \
  perl "$GS/over-socket.pl" x bash -c '[ -S /dev/stdin ]'
for h in host-guard pipeline-guard; do
  check "$h over a socket: an allowed command is read and allowed" gs_is 0 "$h" "ls -l"
done
check "host-guard over a socket: go test on the host is refused" gs_is 2 host-guard "go test ./..."
check "pipeline-guard over a socket: gh pr merge is refused" gs_is 2 pipeline-guard "gh pr merge 5"
# The input opened by its path, the case above fails: the hook reads nothing.
cp -r scripts/hooks "$GS/hooks"
sed -i 's|input="$(cat)"|input="$(</dev/stdin)"|' "$GS/hooks/guard-lib.sh"
check "guards over a socket: the planted copy differs" eval '! cmp -s scripts/hooks/guard-lib.sh "$GS/hooks/guard-lib.sh"'
for h in host-guard pipeline-guard; do
  check "$h over a socket: opened by its path, an allowed command fails (1)" eval 'GS_HOOKS="$GS/hooks" gs_is 1 "$h" "ls -l"'
done
# No other script opens its input by path.
gs_paths() { grep -rnE '<[[:space:]]*"?/(dev/(stdin|fd/0)|proc/self/fd/0)' "$1" --include='*.sh' | grep -v '/harness/51-'; }
check "no script opens /dev/stdin by its path" eval '! gs_paths scripts && ! gs_paths deploy/bin'
check "the /dev/stdin guard finds a planted one" eval 'gs_paths "$GS/hooks" >/dev/null'
