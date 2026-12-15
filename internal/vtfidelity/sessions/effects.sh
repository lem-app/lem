#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What a program asks of the terminal besides drawing: a title, its status
# (OSC 7501: the terminal's own record, and one of a job inside it), and the
# clipboard (OSC 52: writes ended both ways, one in the middle of coloured
# text, and a query). None of it is on the screen; the text around it is.
for i in $(seq 1 40); do printf 'row %02d before the effects\n' "$i"; done
printf '\033]2;effects: a title\033\\'
printf '\033]7501;state=working:app=build:msg=%s\033\\' "$(printf 'compiling' | base64)"
printf '\033]7501;id=job1:state=blocked\007'      # a job's record, not the terminal's
printf 'before the clipboard writes\n'
printf '\033]52;c;%s\007' "$(printf 'copied, ended by BEL' | base64)"
printf 'between the clipboard writes\n'
printf '\033]52;c;%s\033\\' "$(printf 'copied, ended by ST' | base64)"
printf '\033]52;c;?\033\\'                        # a query: no terminal of ours answers it
printf '\033[31mred \033]52;;%s\007and still red\033[0m\n' "$(printf 'copied inside coloured text' | base64)"
printf 'after the clipboard writes'
