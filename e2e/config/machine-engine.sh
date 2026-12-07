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
# A machine's engine container. On its first start it enrols through the
# real flow, then it runs lem-engine.service under lem-e2e-userd (the stand-in
# for systemd --user); a restart of the container finds the state directory
# and goes straight to the engine.
#
#   ENROLL=interactive  lem enroll runs on a terminal (script(1)); its output
#                       goes to /logs/<M>-enroll.log and its input comes from
#                       the FIFO /logs/<M>-enroll.answer, where the harness
#                       types the person's "yes" after reading the approver
#   ENROLL=unattended   lem enroll --expect-issuer --expect-account
set -euo pipefail
: "${MACHINE:?}" "${ENROLL:?}" "${CP:?}"
log=/logs/${MACHINE}-enroll.log

if [ ! -e "$XDG_STATE_HOME/lem/enrollment.json" ]; then
  # The name the approval page must show (lem enroll's hostname hint).
  echo "machine hostname: $(hostname)" >"/logs/${MACHINE}-hostname"
  case "$ENROLL" in
    interactive)
      fifo=/logs/${MACHINE}-enroll.answer
      rm -f "$fifo"
      mkfifo -m 0622 "$fifo"
      # script gives lem enroll a terminal for its prompt; it echoes the
      # session to the log. The FIFO is held open for writing by this shell
      # too, so script does not see end of input before the answer comes.
      exec 3<>"$fifo"
      script -qfec "lem enroll --cp $CP" "$log" <"$fifo" >/dev/null
      exec 3>&-
      ;;
    unattended)
      lem enroll --cp "$CP" --expect-issuer "${EXPECT_ISSUER:?}" --expect-account "${EXPECT_ACCOUNT:?}" >"$log" 2>&1
      ;;
    *)
      echo "ENROLL=$ENROLL" >&2
      exit 2
      ;;
  esac
fi
# An engine session below control version 4 (ADR-0013 §10.1): while the
# protocol suite's flag file is there, the engine is lem-proto3 (this
# checkout's engine offering versions 1 to 3, e2e/images/Dockerfile), as an
# engine from before sharing apps (v0.1.8) would. The suite sets the flag
# and restarts this container, then removes it and restarts it again.
if [ -e "/logs/${MACHINE}-engine-proto3" ]; then
  echo "machine-engine.sh: $(date -u +%FT%TZ): lem-proto3 (control versions 1 to 3)" >>"/logs/${MACHINE}-engine.log"
  export LEM_BIN=/usr/local/bin/lem-proto3
else
  echo "machine-engine.sh: $(date -u +%FT%TZ): lem (control versions 1 to 4)" >>"/logs/${MACHINE}-engine.log"
fi
exec lem-e2e-userd lem-engine.service >>"/logs/${MACHINE}-engine.log" 2>&1
