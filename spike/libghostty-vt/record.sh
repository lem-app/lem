#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# THROWAWAY SPIKE: records terminal sessions (in the container) into DIR:
#   a.rec     shell: coloured ls, 5,000 coloured lines, wide/emoji, a soft
#             wrapped line, htop and vim entering and leaving the alternate
#             screen, then a prompt with bracketed paste on.
#   b.rec     a.rec, then vim with mouse=a, cut while vim is on screen.
#   c.rec     a.rec, then a probe of state: scroll region, DECCKM, mouse
#             1002+1006, title, hyperlink, hidden cursor, tab stops, palette,
#             line-drawing charset, cursor position.
set -euo pipefail
DIR="$1"
mkdir -p "$DIR"
export TERM=xterm-256color LANG=C.UTF-8 LC_ALL=C.UTF-8

cat >/tmp/session.sh <<'EOF'
stty cols 120 rows 40
p() { printf '\033[1;32muser@box\033[0m:\033[1;34m~/w\033[0m$ %s\r\n' "$1"; }
p 'ls -la /usr/bin | head -60'; ls --color=always -la /usr/bin | head -60
p 'ls /etc'; ls --color=always /etc
p 'gen 5000'
awk 'BEGIN{for(i=1;i<=5000;i++){ printf "\033[3%dm%05d\033[0m \033[38;5;%dmline\033[0m \033[38;2;%d;%d;%dmtruecolor\033[0m \033[1mbold\033[0m \033[4munder\033[0m \033[7minv\033[0m %s\n", i%8, i, i%256, i%256, (i*7)%256, (i*13)%256, (i%50==0 ? "中文 한국어 🎉 👍🏽 é" : "plain text plain text")}}'
printf '%0300d\n' 0 | tr 0 x
printf 'wide: 你好世界 emoji: 🎉🚀 zwj: 👨‍👩‍👧 vs16: ❤️ flag: 🇩🇪 combining: e\xcc\x81 \033[41m red bg \033[0m\n'
p 'htop'; timeout -s TERM 1.5 htop -d 5 || true
p 'vim /etc/services'
vim -u NONE -N -i NONE -c 'set mouse=a number' -c 'redraw!' -c 'sleep 400m' -c 'qa!' /etc/services
printf 'after vim\n'
printf '\033[?2004h\033[1;32muser@box\033[0m:\033[1;34m~/w\033[0m$ '
EOF

script -q -E never -T "$DIR/a.tim" -c 'bash /tmp/session.sh' "$DIR/a.raw" </dev/null >/dev/null
script -q -E never -T "$DIR/v.tim" -c "stty cols 120 rows 40; vim -u NONE -N -i NONE -c 'set mouse=a number' -c 'redraw!' -c 'sleep 1500m' -c 'qa!' /etc/services" "$DIR/v.raw" </dev/null >/dev/null

# Strip script's own header and trailer lines.
strip() { python3 -I - "$1" "$2" "${3:-}" <<'PY'
import sys
raw = open(sys.argv[1], 'rb').read()
if raw.startswith(b'Script started'):
    raw = raw[raw.index(b'\n') + 1:]
i = raw.rfind(b'\nScript done')
if i >= 0:
    raw = raw[:i + 1]
tim = sys.argv[3]
if tim:
    # Cut at the first pause of 0.5 s or more (vim sleeping on screen).
    off = 0
    for line in open(tim):
        d, n = line.split()[:2]
        if float(d) >= 0.5:
            break
        off += int(n)
    raw = raw[:off]
open(sys.argv[2], 'wb').write(raw)
PY
}
strip "$DIR/a.raw" "$DIR/a.rec"
strip "$DIR/v.raw" "$DIR/v.cut" "$DIR/v.tim"
cat "$DIR/a.rec" "$DIR/v.cut" >"$DIR/b.rec"
{
  cat "$DIR/a.rec"
  printf '\033[5;30r'                        # scroll region rows 5..30
  printf '\033[?1h'                          # DECCKM
  printf '\033[?1002h\033[?1006h'            # button-event mouse, SGR encoding
  printf '\033]0;probe title\007'
  printf '\033[3g\033[1;10H\033H\033[1;25H\033H'   # tab stops at 10 and 25 only
  printf '\033]4;1;rgb:12/34/56\007'         # palette colour 1 changed
  printf '\033]8;;https://example.com\007LINK\033]8;;\007'
  printf '\033[?25l'                         # hide cursor
  printf '\033(0'                            # line-drawing charset active
  printf '\033[12;34H'                       # cursor at row 12, col 34
} >"$DIR/c.rec"
ls -l "$DIR"
