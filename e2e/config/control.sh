#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Which control plane this container runs: the one that ships, unless a file names another (scripts/e2e.sh,
# control-is). lem-control itself knows nothing of the file: the others are programs of their own, which this
# image's build alone makes (e2e/images/Dockerfile).
set -eu
file=/etc/lem-control/program
[ -e "$file" ] || exec lem-control
exec "lem-control-$(cat "$file")"
