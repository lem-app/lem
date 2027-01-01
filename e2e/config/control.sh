#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Which control plane this container runs: the one that ships, but for lem-control-proto17 while the file is
# there (scripts/e2e.sh, offer-version). lem-control itself knows nothing of the file: the other is a program of
# its own, which this image's build alone makes (e2e/images/Dockerfile).
set -eu
bin=lem-control
[ ! -e /etc/lem-control/proto17 ] || bin=lem-control-proto17
exec "$bin"
