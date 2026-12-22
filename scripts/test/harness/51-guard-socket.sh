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
# Input that never came, or came in part, allows nothing: the start of a
# refused command can read as an allowed one.
gs_raw() { # HOOK INPUT: the hook's exit code, that input on a socket
  local rc=0
  perl "$GS/over-socket.pl" "$2" env PATH=/usr/bin:/bin bash "${GS_HOOKS:-scripts/hooks}/$1.sh" 2>"$GS/err" || rc=$?
  return "$rc"
}
gs_blocks() { local rc=0; gs_raw "$@" || rc=$?; [ "$rc" = 1 ] && grep -q "cannot read this command" "$GS/err"; }
for h in host-guard pipeline-guard; do
  check "$h: the whole input allows" gs_raw "$h" '{"tool_input":{"command":"ls"},"cwd":"/tmp"}'
  for i in '' '{}' '{"tool_input":{}}' '{"tool_input":{"command":""}}' '{"tool_input":{"command":"gh p' '{"tool_input":{"command":"gh pr"' '{"tool_input":{"command":"ls"},"cwd":"/x'; do
    check "$h: [$i] fails (1), not allows" gs_blocks "$h" "$i"
  done
done
gs_unruled() { ! cmp -s scripts/hooks/guard-lib.sh "$GS/m/guard-lib.sh" && GS_HOOKS="$GS/m" gs_raw pipeline-guard "$1"; }
gs_mutant() { # NAME SED INPUT: without its rule that input is allowed
  rm -rf "$GS/m" && cp -r scripts/hooks "$GS/m" && sed -i "$2" "$GS/m/guard-lib.sh"
  check "guards: without the rule ($1) it is allowed" gs_unruled "$3"
}
gs_mutant "no command" 's/^  \[ -n "\$cmd" \] || guard_broken .*/  [ -n "$cmd" ] || exit 0/' '{"tool_input":{}}'
gs_mutant "cut short" 's/^  if (!closed) exit$//' '{"tool_input":{"command":"gh p'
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
