#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Resets: a soft reset (DECSTR) under set modes, a clear that erases the
# scrollback, a full reset (RIS) from the alternate screen with modes set,
# and output after each.
for i in $(seq 1 60); do printf '\033[3%dmbefore any reset %02d\033[0m\n' "$((i % 8))" "$i"; done
printf '\033[?1h\033[?2004h\033[?1000h\033[?6h\033[5;15r\033[4h\033[?25l\033[1;35m'
printf '\033[!p'                      # DECSTR
printf 'after the soft reset\n'
for i in $(seq 1 30); do printf 'between the resets %02d\n' "$i"; done
printf '\033[H\033[2J\033[3J'         # clear, scrollback too
for i in $(seq 1 40); do printf 'after the clear %02d\n' "$i"; done
printf '\033[?1049h\033[2J\033[Hon the alternate screen'
printf '\033[?1h\033[?2004h\033[?1002h\033[?1006h\033[3;10r\033[?7l\033[?25l\033(0\033[7m'
printf '\033c'                        # RIS
for i in $(seq 1 30); do printf 'after the full reset %02d\n' "$i"; done
printf '\033[33mstyled again\033[0m and a prompt-like end: $ '
