#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# LEM_RETRIED_PASS for this run, as `retried_pass=<value>` for $GITHUB_OUTPUT:
# whether a browser test that passes only on its retry fails it.
#
#   EVENT=<github.event_name> REF=<github.ref> [GIVEN=<the caller's word>] scripts/retried-pass.sh
#
# `report` in the merge queue, on a push to main and in main's nightly run: a
# flake there would only throw out the queue's group, stall staging or shut the
# queue, and scripts/flake-issues.sh opens an issue for it. A suite gate.yml
# calls gets GIVEN from the gate; an empty or missing word is strict.

set -euo pipefail

v=strict
case "${EVENT:-}:${REF:-}" in
  merge_group:*) if [ -z "${GIVEN+set}" ] || [ "$GIVEN" = report ]; then v=report; fi ;;
  push:refs/heads/main) v=report ;;
  schedule:refs/heads/main) v=report ;;
esac
echo "retried_pass=$v"
