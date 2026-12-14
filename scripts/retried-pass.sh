#!/usr/bin/env bash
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
# What a browser test that passes only on its retry does to this run: the
# value of LEM_RETRIED_PASS (retry-reporter.ts), printed as
# `retried_pass=<value>` for $GITHUB_OUTPUT.
#
#   EVENT=<github.event_name> REF=<github.ref> [GIVEN=<the caller's word>] scripts/retried-pass.sh
#
# `report` (named, recorded, not fatal) in the merge queue and on a push to
# main: there nobody can act on a red run, and a flake would only throw out
# the queue's group or stall staging. `strict` (the run fails) for every
# other event: a pull request, the schedule, a manual run, a push anywhere
# else. gate.yml's plan decides for the queue, with GIVEN unset; a suite it
# calls sees the gate's event and sets GIVEN to the input retried_pass the
# gate passed down (`strict` unless given): there the queue reports only if
# the gate said exactly `report`, and an empty or missing word is strict.
# A push is never such a call.
# ---------------------------------------------------------------------------

set -euo pipefail

v=strict
case "${EVENT:-}:${REF:-}" in
  merge_group:*) if [ -z "${GIVEN+set}" ] || [ "$GIVEN" = report ]; then v=report; fi ;;
  push:refs/heads/main) v=report ;;
esac
echo "retried_pass=$v"
