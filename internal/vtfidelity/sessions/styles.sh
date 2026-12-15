#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Colours and styles: the 16 colours, the 256, truecolour, every text
# attribute alone and stacked, underline styles and colours, a default
# colour restored inside a styled run, background erase, a hyperlink.
for i in 0 1 2 3 4 5 6 7; do printf '\033[3%dm fg%d \033[0m\033[4%dm bg%d \033[0m' "$i" "$i" "$i" "$i"; done; printf '\n'
for i in 0 1 2 3 4 5 6 7; do printf '\033[9%dm fg%d \033[0m\033[10%dm bg%d \033[0m' "$i" "$i" "$i" "$i"; done; printf '\n'
for i in $(seq 0 255); do printf '\033[48;5;%dm \033[0m' "$i"; done; printf '\n'
for i in $(seq 0 255); do printf '\033[38;5;%dm#\033[0m' "$i"; done; printf '\n'
for i in $(seq 0 4 255); do printf '\033[48;2;%d;%d;%dm \033[0m' "$i" "$((255 - i))" "$(((i * 3) % 256))"; done; printf '\n'
for i in $(seq 0 4 255); do printf '\033[38;2;%d;%d;%dm@\033[0m' "$i" "$(((i * 5) % 256))" "$((255 - i))"; done; printf '\n'
printf '\033[38:2::10:200:90mcolon rgb\033[0m \033[38:5:99mcolon 256\033[0m\n'
printf '\033[1mbold\033[0m \033[2mfaint\033[0m \033[3mitalic\033[0m \033[4munderline\033[0m \033[5mblink\033[0m '
printf '\033[7minverse\033[0m \033[8minvisible\033[0m \033[9mstrike\033[0m \033[53moverline\033[0m\n'
printf '\033[1;3;4;7mbold italic underline inverse\033[22mno bold\033[23mno italic\033[24mno underline\033[27mno inverse\033[0m\n'
printf '\033[1;2mbold and faint\033[22m neither\033[0m \033[5;9mblink strike\033[25;29m neither\033[0m\n'
printf '\033[4:1msingle\033[0m \033[4:2mdouble\033[0m \033[4:3mcurly\033[0m \033[4:4mdotted\033[0m \033[4:5mdashed\033[0m \033[21mdouble21\033[0m\n'
printf '\033[4;58;5;196mred underline\033[59m default underline\033[0m \033[4:3;58:2::0:128:255mrgb curly\033[0m\n'
printf '\033[31;42mred on green\033[39m default on green\033[49m default\033[0m\n'
printf '\033[1;38;5;208;48;2;20;20;60mstacked\033[0m plain \033[7;31minverse red\033[0m\n'
printf '\033[44mblue to the end of the row\033[K\033[0m\n'
printf '\033[41m\033[2Kwhole row red, then text\033[0m\n'
printf '\033[45m%085d\033[0m\n' 0
printf '\033]8;;https://example.com/a\033\\linked text\033]8;;\033\\ plain \033]8;id=x;https://example.com/b\007second link\033]8;;\007\n'
printf '\033[32mgreen left set at the end, with \033[1mbold'
