#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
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
