#!/bin/sh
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
# lem-installer-test-init: PID 1 of the installer image in bootstrap-only
# mode (scripts/installer-test.sh --bootstrap-only), where systemd is not
# booted. It only waits; lem-installer-test-entry --bootstrap-only requires
# it to be PID 1, which no host's init is.
trap 'exit 0' TERM INT
while :; do
  sleep 3600 &
  wait $!
done
