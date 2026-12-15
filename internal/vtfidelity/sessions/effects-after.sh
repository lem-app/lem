#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Run after effects.sh: the program goes on, copies once more and reports
# that it is done.
printf '\n\033]52;c;%s\007' "$(printf 'copied after the pause' | base64)"
printf '\033]7501;state=done\033\\'
printf 'a last line after the effects\r\n'
