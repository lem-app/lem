#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Wide characters, emoji and combining sequences, in the open, at the right
# edge, soft-wrapped, and under a cursor that moves by columns afterwards.
printf 'cjk:        你好世界 こんにちは 한국어|\n'
printf 'emoji:      🎉🚀🔥 😀|\n'
printf 'skin tone:  👍🏽 👋🏻|\n'
printf 'zwj:        👨‍👩‍👧 👩‍💻 🏳️‍🌈|\n'
printf 'vs16:       ❤️ ☀️ ✔️|\n'
printf 'vs15:       ❤︎|\n'
printf 'flags:      🇩🇪 🇯🇵 🇧🇷|\n'
printf 'keycap:     1️⃣ #️⃣|\n'
printf 'combining:  e\xcc\x81 a\xcc\x88\xcc\x81 n\xcc\x83|\n'
printf 'hangul jamo: \xe1\x84\x92\xe1\x85\xa1\xe1\x86\xab|\n'
printf 'zero width: a\xe2\x80\x8bb a\xe2\x80\x8db a\xef\xbb\xbfb|\n'
printf 'ambiguous:  ±§°·×÷ ─│┌┐ αβγ|\n'
printf 'fullwidth:  ＡＢＣ１２３|\n'
# A wide character that does not fit the last column moves to the next row.
printf '%079d界|\n' 0
printf '%078d界|\n' 0
printf '%079d🎉|\n' 0
# Soft-wrapped runs of wide characters and of emoji.
for i in $(seq 1 3); do printf '你好世界こんにちは한국어'; done; printf '|\n'
for i in $(seq 1 30); do printf '🎉👍🏽'; done; printf '|\n'
for i in $(seq 1 12); do printf '👨‍👩‍👧🇩🇪❤️'; done; printf '|\n'
# Styled wide cells, and text placed by column after wide cells.
printf '\033[1;31m你好\033[0m \033[7m🎉🎉\033[0m \033[4;38;5;208m한국어\033[0m|\n'
printf '你好🎉👨‍👩‍👧\033[20Gcolumn 20|\n'
printf '🇩🇪🇩🇪🇩🇪\r\033[4Cover|\n'
printf 'erase: 你好世界\033[4D\033[K|\n'
printf 'half:  你好世界\033[3D\033[1X|\n'
