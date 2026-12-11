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
# ---------------------------------------------------------------------------
# Harness tests, section 1: output-dirs.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 1. output directories --------------------------------------------------
T=/tmp/ht
mkdir -p "$T"
# A sentinel in each place a refused value names: it must survive.
plant() { mkdir -p "$1" && : >"$1/sentinel-$2"; }
plant "$HOME" home
plant "$REPO/e2e" checkout
plant "$T/unmarked" unmarked
ln -sfn "$HOME" "$T/to-home"
ln -sfn "$HOME" "$REPO/e2e/to-home"
ln -sfn / "$T/to-root"
mkdir -p /work/srv && : >/work/srv/sentinel-outside
refused() { # name, value
  local out
  if out="$(lem_fresh_out "$2" 2>&1)"; then bad "out: $1 ($2) refused  [accepted: $out]"; else ok "out: $1 ($2) refused"; fi
}
refused "HOME" "$HOME"
refused "HOME, with a trailing slash" "$HOME/"
refused "/" /
refused "the checkout" "$REPO"
refused ".. from the checkout" ..
refused "the checkout's parent" /work
refused "HOME's parent" /home
refused "/tmp itself" /tmp
refused "an empty value" ""
refused "a symlink to HOME under /tmp" "$T/to-home"
refused "a symlink to HOME inside the checkout" "$REPO/e2e/to-home"
refused "a symlink to /" "$T/to-root"
refused "a path through a symlink to HOME" "$T/to-home/sub"
refused "outside the checkout and temp" /work/srv
refused "an unmarked, non-empty directory" "$T/unmarked"
check "out: nothing refused was deleted" \
  test -f "$HOME/sentinel-home" -a -f "$REPO/e2e/sentinel-checkout" -a -f "$T/unmarked/sentinel-unmarked" -a -f /work/srv/sentinel-outside -a -L "$T/to-home"
# HOME inside /tmp: /tmp/h and its parents are refused.
(
  HOME=/tmp/hh
  plant "$HOME" h
  lem_fresh_out /tmp/hh >/dev/null 2>&1 && exit 1
  lem_fresh_out /tmp/hh/.. >/dev/null 2>&1 && exit 1
  test -f /tmp/hh/sentinel-h
) && ok "out: HOME under /tmp, and its parent, refused" || bad "out: HOME under /tmp, and its parent, refused"
# The refusal of HOME, the checkout and their parents, reached: each of these
# carries the marker and lies under /tmp, so only that refusal stands
# between it and deletion.
(
  HOME=/tmp/b1h
  plant "$HOME" h && : >"$HOME/$LEM_OUT_MARKER"
  ! lem_fresh_out /tmp/b1h >/dev/null 2>&1 && test -f /tmp/b1h/sentinel-h
) && ok "out: a MARKED HOME under /tmp is refused, contents kept" || bad "out: a MARKED HOME under /tmp is refused, contents kept"
(
  HOME=/tmp/b1hp/h
  plant /tmp/b1hp p && : >/tmp/b1hp/$LEM_OUT_MARKER && plant "$HOME" h
  ! lem_fresh_out /tmp/b1hp >/dev/null 2>&1 && test -f /tmp/b1hp/sentinel-p -a -f /tmp/b1hp/h/sentinel-h
) && ok "out: a MARKED parent of HOME under /tmp is refused, contents kept" || bad "out: a MARKED parent of HOME under /tmp is refused, contents kept"
(
  LEM_CHECKOUT=/tmp/runs/co
  plant /tmp/runs p && : >/tmp/runs/$LEM_OUT_MARKER
  plant /tmp/runs/co c && : >/tmp/runs/co/$LEM_OUT_MARKER
  ! lem_fresh_out /tmp/runs/co >/dev/null 2>&1 && test -f /tmp/runs/co/sentinel-c
) && ok "out: a MARKED checkout under /tmp is refused, contents kept" || bad "out: a MARKED checkout under /tmp is refused, contents kept"
(
  LEM_CHECKOUT=/tmp/runs/co
  ! lem_fresh_out /tmp/runs >/dev/null 2>&1 && test -f /tmp/runs/sentinel-p -a -f /tmp/runs/co/sentinel-c
) && ok "out: a MARKED parent of a checkout under /tmp is refused, contents kept" || bad "out: a MARKED parent of a checkout under /tmp is refused, contents kept"
# Accepted: a new directory is made and marked, its new parents are not; a
# marked one is emptied; an empty unmarked one is adopted.
d="$(lem_fresh_out "$T/new/a/b")"
check "out: a new directory is made and marked; the parents it made are not" \
  test "$d" = "$T/new/a/b" -a -f "$T/new/a/b/$LEM_OUT_MARKER" -a ! -e "$T/new/a/$LEM_OUT_MARKER" -a ! -e "$T/new/$LEM_OUT_MARKER"
: >"$T/new/a/user-notes"
check "out: a parent it made, given a file since, named as output: refused, file kept" \
  bash -c '. scripts/lib/build.sh; ! lem_fresh_out /tmp/ht/new/a >/dev/null 2>&1 && test -f /tmp/ht/new/a/user-notes'
: >"$T/new/a/b/old-log"
d="$(lem_fresh_out "$T/new/a/b")"
check "out: a marked directory is emptied and marked again" test ! -e "$T/new/a/b/old-log" -a -f "$T/new/a/b/$LEM_OUT_MARKER"
mkdir -p "$T/empty"
check "out: an empty unmarked directory is adopted" bash -c '. scripts/lib/build.sh && lem_fresh_out /tmp/ht/empty >/dev/null && test -f /tmp/ht/empty/.lem-harness-out'
(cd "$REPO" && d="$(lem_fresh_out e2e/out)" && test "$d" = "$REPO/e2e/out" -a -f "$REPO/e2e/out/$LEM_OUT_MARKER") &&
  ok "out: a relative path inside the checkout" || bad "out: a relative path inside the checkout"
# The default directory left unmarked by an older harness: moved aside, not
# deleted, and the run goes on; the same directory named as a non-default
# output is refused.
mkdir -p "$REPO/web/tests-runtime/out/playwright" && : >"$REPO/web/tests-runtime/out/playwright/trace"
check "out: an unmarked non-default directory is still refused" \
  bash -c '. scripts/lib/build.sh; ! lem_fresh_out /work/repo/web/tests-runtime/out /work/repo/e2e/out >/dev/null 2>&1 && test -f /work/repo/web/tests-runtime/out/playwright/trace'
mig="$(lem_fresh_out "$REPO/web/tests-runtime/out" "$REPO/web/tests-runtime/out" 2>&1 >/dev/null)"
old="$(ls -d "$REPO"/web/tests-runtime/out.old-* 2>/dev/null)"
check "out: the default directory, unmarked: moved aside (contents kept), said in one line, made afresh" \
  test -n "$old" -a -f "$old/playwright/trace" -a -f "$REPO/web/tests-runtime/out/$LEM_OUT_MARKER" -a "$(grep -c 'moved to' <<<"$mig")" = 1
lem_fresh_out "$REPO/web/tests-runtime/out" "$REPO/web/tests-runtime/out" >/dev/null 2>&1
check "out: the moved-aside directory is never deleted by a later run" test -f "$old/playwright/trace"
check "out: lem_out_dir deletes nothing" bash -c ': >/tmp/ht/new/a/b/keep && . scripts/lib/build.sh && lem_out_dir /tmp/ht/new/a/b >/dev/null && test -f /tmp/ht/new/a/b/keep'

