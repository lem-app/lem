#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Mode changes a full-screen program makes, left set at the end: cursor keys,
# keypad, bracketed paste, mouse reporting, focus reports, origin mode inside
# a scroll region, insert mode, wraparound off, tab stops, the line-drawing
# character set, a cursor style, a saved cursor, a title, a hidden cursor.
printf 'a line of 200 columns, wrapped while wraparound was still on: %0138d\n' 0
for i in $(seq 1 30); do printf 'row %02d before the modes\n' "$i"; done
printf '\033]0;a title\007'
printf '\033[?1h'                     # application cursor keys
printf '\033='                        # application keypad
printf '\033[?2004h'                  # bracketed paste
printf '\033[?1002h\033[?1006h'       # mouse: button events, SGR encoding
printf '\033[?1004h'                  # focus reports
printf '\033[3g\033[1;9H\033H\033[1;21H\033H\033[1;41H\033H'   # tab stops at 9, 21, 41
printf '\033[2;1Htab\tstops\tthree\tend'
printf '\033[5;20r'                   # scroll region rows 5 to 20
printf '\033[?6h'                     # origin mode: rows count from the region
printf '\033[1;1Hregion top\033[16;1Hregion bottom'
for i in 1 2 3; do printf '\nscrolled inside the region %d' "$i"; done
printf '\033[3;10H\033[4h<ins>\033[4l'        # insert mode on and off again
printf '\033[8;1H0123456789\033[8;4H\033[4hINSERTED'   # insert mode left on
printf '\033[10;1H\033[?7l'           # wraparound off
printf 'no wrap: %0120d' 0
printf '\033[12;1H\033(0lqqqqk\033[13;1Hx    x\033[14;1Hmqqqqj'   # line drawing left active
printf '\033)0'                       # line drawing designated as G1 too, not invoked
printf '\033[4 q'                     # cursor style: a steady underline
printf '\033[7;40H\033[35m\0337\033[39m'   # cursor saved at row 7 (of the region), column 40, in colour 5
printf '\033[?25l'                    # cursor hidden
printf '\033[9;30H'
