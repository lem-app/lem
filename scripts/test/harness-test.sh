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
# Tests of the harness scripts' guards. CONTAINER ONLY: it plants dangerous
# values (HOME, /, .., a symlink to HOME) for the output-directory guard,
# and runs e2e-clean.sh for real against a fake `docker`. Run it through
# scripts/harness-test.sh (docker/harness-test.Dockerfile), never directly.
#
# This file is only the runner. The shared helpers and fakes are in
# scripts/test/harness/lib.sh; each section of tests is its own file,
# scripts/test/harness/NN-<name>.sh, sourced here in sorted order. A new
# guard goes in a NEW numbered file (the next free number), never appended
# to an existing one, so pull requests adding guards do not conflict.
#
# Sections: 01 output directories (lem_out_check, lem_out_dir,
# lem_fresh_out); 02 --stale's evidence; 03 Docker listings fail closed;
# 04 --stale picks only checkouts shown to be gone; 05 --mine --force and
# another checkout's container; 06 the image record comes from the build;
# 07 coturn's log rotation; 08 check-terms.sh; 09 lem.env's frame domain;
# 10 the host guard hook; 12 licence headers;
# 13 ci-paths.sh; 14 gate.sh's Ctrl-C; 15 e2e.sh's shards; 16 ci-reuse.sh
# and the reused suites; 17 gate.yml; 18 gate.sh --quick; 19 rt-box.sh;
# 20 the staging and promotion scripts (scripts/test/staging-test.sh); 21
# the relay host's reserved ports (lem_reserved_ports_merge); 22 each git
# worktree a checkout of its own (ids, --mine, --stale); 23 subnet
# reservations (lem_pick_subnet); 25 the migration-pins check; 26
# check-citations.sh; 27 the runtime suite's runner count (lem_runners);
# 28 who may make a pass only on retry not fatal (scripts/retried-pass.sh,
# the workflows that set LEM_RETRIED_PASS); 29 the CI dependency images
# (lem_deps_*: their hash, and the signature a job requires).
#
#   scripts/test/harness-test.sh [PATTERN]   (inside the container)
#
# An optional PATTERN runs only the section files whose name contains it
# (e.g. host-guard or 10).
# ---------------------------------------------------------------------------

set -uo pipefail

if [ "${LEM_HARNESS_TEST_CONTAINER:-}" != 1 ] || [ ! -f /.dockerenv ] || [ "$(id -u)" = 0 ]; then
  echo "harness-test: runs only in its container, as a non-root user (scripts/harness-test.sh)" >&2
  exit 2
fi

pattern="${1:-}"
# shellcheck source=harness/lib.sh
. /work/repo/scripts/test/harness/lib.sh

for section in /work/repo/scripts/test/harness/[0-9][0-9]-*.sh; do
  case "$(basename "$section")" in *"$pattern"*) ;; *) continue ;; esac
  # shellcheck source=/dev/null
  . "$section"
done

echo "harness-test: $fails failed"
[ "$fails" = 0 ]
