#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Styled output, a line a row: 16-colour, 256-colour and truecolour text,
# bold, underline and inverse; every 50th line wide characters and emoji,
# every 97th a line three screens wide.
#
#   lines.sh COUNT
awk -v n="${1:-100}" 'BEGIN {
  for (i = 1; i <= n; i++) {
    tail = (i % 50 == 0) ? "中文 한국어 🎉 👍🏽 é" : "plain text plain text"
    printf "\033[3%dm%05d\033[0m \033[38;5;%dmline\033[0m \033[38;2;%d;%d;%dmtruecolor\033[0m \033[1mbold\033[0m \033[4munder\033[0m \033[7minv\033[0m %s\n",
      i % 8, i, i % 256, i % 256, (i * 7) % 256, (i * 13) % 256, tail
    if (i % 97 == 0) {
      for (k = 0; k < 33; k++) printf "\033[3%dmwrap%05d \033[0m", k % 8, i
      printf "\n"
    }
  }
}'
