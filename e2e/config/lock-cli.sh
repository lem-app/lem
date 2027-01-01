#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What the person at a machine does about its lock, run in the engine's
# container by scripts/e2e.sh when a spec asks. What lem said goes to
# /logs/<M>-lock.txt, its exit status in the last line, for the spec to judge:
# this script fails only when it could not ask.
#
#   lock-cli.sh lock-status   lem lock status
#   lock-cli.sh lock-off      lem lock off, on a terminal, its question answered yes
#   lock-cli.sh damage-lock   a lock file that cannot be read, as a failing disk
#                             leaves it
#   lock-cli.sh make-old-lock a lock from before names, in /logs (e2e/oldlock)
#   lock-cli.sh old-lock      the machine is locked with that one
#   lock-cli.sh read-state    what the machine keeps, in /logs
#   lock-cli.sh write-state   it keeps what is there and never had a lock, once its engine starts anew
set -euo pipefail
: "${MACHINE:?}" "${XDG_STATE_HOME:?}"
out=/logs/${MACHINE}-lock.txt
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
said="$work/said"
rc=0

case "${1:-}" in
  lock-status) lem lock status >"$said" 2>&1 </dev/null || rc=$? ;;
  lock-off)
    # lem lock off asks only on a terminal, which script gives it, and drops
    # whatever was typed before its question: the answer waits for that.
    mkfifo "$work/in"
    exec 3<>"$work/in"
    script -qfec "lem lock off" "$said" <"$work/in" >/dev/null &
    pid=$!
    while kill -0 "$pid" 2>/dev/null && ! grep -qF '[y/N]' "$said" 2>/dev/null; do sleep 0.1; done
    printf 'y\n' >&3
    wait "$pid" || rc=$?
    exec 3>&-
    ;;
  damage-lock)
    # Renamed into place, as the engine writes it: it looks for a new file.
    (umask 077 && echo 'not a lock' >"$XDG_STATE_HOME/lem/lock.json.damaged")
    mv "$XDG_STATE_HOME/lem/lock.json.damaged" "$XDG_STATE_HOME/lem/lock.json"
    echo "lock.json damaged" >"$said"
    ;;
  old-lock)
    (umask 077 && cp /logs/old-lock.json "$XDG_STATE_HOME/lem/lock.json.old" && : >"$XDG_STATE_HOME/lem/lock.exists")
    mv "$XDG_STATE_HOME/lem/lock.json.old" "$XDG_STATE_HOME/lem/lock.json"
    echo "old lock taken" >"$said"
    ;;
  make-old-lock)
    lem-oldlock "$XDG_STATE_HOME/lem/enrollment.json" /logs
    echo "old lock made" >"$said"
    ;;
  read-state)
    cp "$XDG_STATE_HOME/lem/state.json" "/logs/${MACHINE}-state.json"
    echo "state read" >"$said"
    ;;
  write-state)
    (umask 077 && cp "/logs/${MACHINE}-state.json" "$XDG_STATE_HOME/lem/state.json.new")
    mv "$XDG_STATE_HOME/lem/state.json.new" "$XDG_STATE_HOME/lem/state.json"
    rm -f "$XDG_STATE_HOME/lem/lock.json" "$XDG_STATE_HOME/lem/lock.exists"
    echo "state written" >"$said"
    ;;
  *)
    echo "lock-cli.sh: lock-status, lock-off, damage-lock, make-old-lock, old-lock, read-state or write-state" >&2
    exit 2
    ;;
esac
{ tr -d '\r' <"$said"; echo "exit $rc"; } >"$out.tmp"
mv "$out.tmp" "$out"
