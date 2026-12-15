#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What a program does when it comes back to a cursor it saved earlier: the
# restore puts back the position, colour and character set of that moment,
# and text is written there. Run after modes.sh, which saved it.
printf '\0338'                        # restore the saved cursor
printf '\033(Brestored here\033[0m'
printf '\033[4l\033[?7h\033[?6l\033[r\033[?25h'   # insert, wraparound, origin, region, cursor: back to normal
printf '\033[22;1Ha last line after the modes were put back\r\n'
