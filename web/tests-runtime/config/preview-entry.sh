#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Entry point of the preview container (scripts/preview.sh): a box
# (config/box-entry.sh) running Playwright on Chromium with RT_SCREENS=1.
set -eu
export RT_SCREENS=1
exec sh /usr/local/bin/box-entry.sh --project=chromium "$@"
