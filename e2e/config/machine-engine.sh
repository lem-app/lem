#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A machine's engine container. On its first start it enrols through the
# real flow, then it runs lem-engine.service under lem-e2e-userd (the stand-in
# for systemd --user); a restart of the container finds the state directory
# and goes straight to the engine.
#
#   ENROLL=interactive  lem enroll --cp runs on a terminal (script(1)) and shows
#                       its link there; the session goes to /logs/<M>-enroll.log,
#                       where the harness reads the link and opens it signed in
#   ENROLL=unattended   lem enroll runs with a line's token and no terminal, as
#                       CI runs it: the harness writes the token of a line the
#                       dashboard made into the FIFO /logs/<M>-enroll.line
set -euo pipefail
: "${MACHINE:?}" "${ENROLL:?}" "${CP:?}"
log=/logs/${MACHINE}-enroll.log

enrolled() { [ -e "$XDG_STATE_HOME/lem/enrollment.json" ]; }

if ! enrolled; then
  # The name the page must show (the machine's hostname, sealed in its hello).
  echo "machine hostname: $(hostname)" >"/logs/${MACHINE}-hostname"
  case "$ENROLL" in
    interactive)
      # script gives lem enroll a terminal for its link and echoes the session
      # to the log. Its input is a FIFO this shell holds open and never writes,
      # so script does not see end of input while the link waits.
      in="$(mktemp -d)/in"
      mkfifo "$in"
      exec 3<>"$in"
      script -qfec "lem enroll --cp $CP" "$log" <"$in" >/dev/null
      exec 3>&-
      ;;
    unattended)
      # The FIFO exists only while this waits for a line, so a writer that
      # finds it finds a reader. A line that fails (expired, used) is
      # logged, and the next one is waited for.
      fifo=/logs/${MACHINE}-enroll.line
      while ! enrolled; do
        rm -f "$fifo"
        mkfifo -m 0622 "$fifo"
        echo "machine-engine.sh: $(date -u +%FT%TZ): waiting for a line" >"$log"
        token=""
        read -r token <"$fifo" || true
        rm -f "$fifo"
        # In the environment, not the arguments: an argument shows in every
        # process listing. Never echoed: the log gets lem enroll's words only.
        LEM_TOKEN="$token" lem enroll --cp "$CP" </dev/null >>"$log" 2>&1 ||
          echo "machine-engine.sh: $(date -u +%FT%TZ): lem enroll failed ($?)" >>"$log"
      done
      ;;
    *)
      echo "ENROLL=$ENROLL" >&2
      exit 2
      ;;
  esac
fi
# What lock-cli.sh write-state left for this start.
if [ -e "$XDG_STATE_HOME/next-state.json" ]; then
  mv "$XDG_STATE_HOME/next-state.json" "$XDG_STATE_HOME/lem/state.json"
  rm -f "$XDG_STATE_HOME/lem/lock.json" "$XDG_STATE_HOME/lem/lock.exists"
fi
# An engine session below control version 4: while the
# protocol suite's flag file is there, the engine is lem-proto3 (this
# checkout's engine offering versions 1 to 3, e2e/images/Dockerfile), as an
# engine from before sharing apps (v0.1.8) would. The suite sets the flag
# and restarts this container, then removes it and restarts it again.
# Likewise the flag -engine-v023 runs v0.2.3's engine (built from its
# published source, e2e/images/Dockerfile), the release machines ran before
# operations were sealed, on the same state directory.
if [ -e "/logs/${MACHINE}-engine-proto3" ]; then
  echo "machine-engine.sh: $(date -u +%FT%TZ): lem-proto3 (control versions 1 to 3)" >>"/logs/${MACHINE}-engine.log"
  export LEM_BIN=/usr/local/bin/lem-proto3
elif [ -e "/logs/${MACHINE}-engine-proto12" ]; then
  echo "machine-engine.sh: $(date -u +%FT%TZ): lem-proto12 (control versions up to 12)" >>"/logs/${MACHINE}-engine.log"
  export LEM_BIN=/usr/local/bin/lem-proto12
elif [ -e "/logs/${MACHINE}-engine-proto15" ]; then
  echo "machine-engine.sh: $(date -u +%FT%TZ): lem-proto15 (control versions up to 15)" >>"/logs/${MACHINE}-engine.log"
  export LEM_BIN=/usr/local/bin/lem-proto15
elif [ -e "/logs/${MACHINE}-engine-proto16" ]; then
  echo "machine-engine.sh: $(date -u +%FT%TZ): lem-proto16 (control versions up to 16)" >>"/logs/${MACHINE}-engine.log"
  export LEM_BIN=/usr/local/bin/lem-proto16
elif [ -e "/logs/${MACHINE}-engine-v023" ]; then
  echo "machine-engine.sh: $(date -u +%FT%TZ): lem v0.2.3 (control versions 1 to 7)" >>"/logs/${MACHINE}-engine.log"
  export LEM_BIN=/usr/local/bin/lem-v0.2.3
else
  echo "machine-engine.sh: $(date -u +%FT%TZ): lem (this checkout's engine)" >>"/logs/${MACHINE}-engine.log"
fi
exec lem-e2e-userd lem-engine.service >>"/logs/${MACHINE}-engine.log" 2>&1
