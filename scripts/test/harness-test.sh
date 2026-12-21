#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Tests of the harness scripts' guards. CONTAINER ONLY: it plants dangerous
# values (HOME, /, .., a symlink to HOME) and runs e2e-clean.sh for real
# against a fake `docker`. Run it through scripts/harness-test.sh.
#
# A new guard goes in a NEW numbered file under harness/, never appended to
# an existing one, so pull requests adding guards do not conflict.
#
#   scripts/test/harness-test.sh [PATTERN...]   runs the sections whose file name contains any PATTERN
#   (with the sections whose helpers they use: 12- and 13- define not and is_all)

set -uo pipefail

if [ "${LEM_HARNESS_TEST_CONTAINER:-}" != 1 ] || [ ! -f /.dockerenv ] || [ "$(id -u)" = 0 ]; then
  echo "harness-test: runs only in its container, as a non-root user (scripts/harness-test.sh)" >&2
  exit 2
fi

patterns=("${@:-}")
# shellcheck source=harness/lib.sh
. /work/repo/scripts/test/harness/lib.sh

for section in /work/repo/scripts/test/harness/[0-9][0-9]-*.sh; do
  hit=0
  for p in "${patterns[@]}"; do case "$(basename "$section")" in *"$p"*) hit=1 ;; esac; done
  [ "$hit" = 1 ] || continue
  # shellcheck source=/dev/null
  . "$section"
done

echo "harness-test: $fails failed"
[ "$fails" = 0 ]
