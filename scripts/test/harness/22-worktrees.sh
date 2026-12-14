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
# Harness tests, section 22: worktrees.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 22. each git worktree is a checkout of its own --------------------------
# Several agents work at once, each in a worktree of one repository
# (.claude/worktrees/agent-*). A real repository and two real worktrees
# here (real git, the fake docker): each gets an id of its own, from its own
# directory, and e2e-clean.sh --mine in one never chooses the other's
# projects, containers, networks or images; once a worktree is removed,
# --stale chooses its leftovers and nothing of the others.
WT=/tmp/wt
M="$WT/main"
A="$M/.claude/worktrees/agent-a"
B="$M/.claude/worktrees/agent-b"
wgit() { /usr/bin/git -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null 2>&1; }
mkdir -p "$M"
cp -r /work/repo/scripts "$M/scripts"
wgit -C "$M" init -q
wgit -C "$M" add -A
wgit -C "$M" commit -q -m base
wgit -C "$M" worktree add -q "$A"
wgit -C "$M" worktree add -q "$B"
# Only the fake docker: git is the real one here.
WB=/tmp/wt-bin
mkdir -p "$WB"
ln -sf "$BIN/docker" "$WB/docker"
# The id the harness scripts compute in a directory (build.sh, with
# REPO_ROOT from `git rev-parse --show-toplevel` as every script sets it).
id_in() {
  (cd "$1" && PATH="$WB:/usr/bin:/bin" bash -c \
    'REPO_ROOT="$(git rev-parse --show-toplevel)" && . "$REPO_ROOT/scripts/lib/build.sh" && echo "$LEM_CHECKOUT_ID"')
}
idM="$(id_in "$M")"
idA="$(id_in "$A")"
idB="$(id_in "$B")"
check "worktrees: the main checkout and two worktrees have three ids" \
  bash -c '[ ${#1} = 8 ] && [ ${#2} = 8 ] && [ ${#3} = 8 ] && [ "$1" != "$2" ] && [ "$2" != "$3" ] && [ "$1" != "$3" ]' _ "$idM" "$idA" "$idB"
check "worktrees: an id is stable (the same again, and from a subdirectory)" \
  bash -c '[ "$1" = "$2" ] && [ "$1" = "$3" ]' _ "$idA" "$(id_in "$A")" "$(id_in "$A/scripts/lib")"
check "worktrees: the main checkout's id is its path's, as before" \
  test "$idM" = "$(printf '%s' "$M" | sha256sum | cut -c1-8)"

# Leftovers of all three (exited: nothing live), as the harnesses label
# them: compose projects named for the id and made from the checkout's e2e/
# or web/tests-runtime/, go-test.sh's container and network by label, and
# images by label.
wt_fixture() {
  fake_reset
  cat >"$FAKE/ps" <<FIX
lem-e2e-$idA-aa1111-smoke-control-1|exited|lem-e2e-$idA-aa1111-smoke|$A/e2e||e2e
lem-e2e-$idB-bb2222-smoke-control-1|exited|lem-e2e-$idB-bb2222-smoke|$B/e2e||e2e
lem-e2e-$idM-cc3333-smoke-control-1|exited|lem-e2e-$idM-cc3333-smoke|$M/e2e||e2e
lem-rt-dns-1|exited|lem-rt|$B/web/tests-runtime||runtime
lem-rt-$idA-dd4444-1-dns-1|exited|lem-rt-$idA-dd4444-1|$A/web/tests-runtime||runtime
lem-go-test-11|exited|||$A|go-test
lem-go-test-22|exited|||$B|go-test
FIX
  printf '%s\n' "lem-e2e-$idA-aa1111-smoke" "lem-e2e-$idB-bb2222-smoke" "lem-e2e-$idM-cc3333-smoke" lem-rt "lem-rt-$idA-dd4444-1" "lem-rt-$idB-ee5555-2" >"$FAKE/volumes"
  cp "$FAKE/volumes" "$FAKE/networks"
  printf '%s\n' "lem-go-test-11|$A" "lem-go-test-22|$B" >"$FAKE/hnetworks"
  printf 'sha256:aa\nsha256:bb\nsha256:mm\n' >"$FAKE/image_ids"
  cat >"$FAKE/images" <<FIX
sha256:aa|$A|lem-e2e/control:dev-$idA lem-dashboard:local-$idA
sha256:bb|$B|lem-e2e/control:dev-$idB lem-rt-dns:local-$idB
sha256:mm|$M|lem-e2e/control:dev-$idM
FIX
}
clean_in() {
  local d="$1"
  shift
  (cd "$d" && PATH="$WB:/usr/bin:/bin" bash scripts/e2e-clean.sh "$@" </dev/null 2>&1)
}
# The names of a checkout's leftovers, for the checks below.
names_of() {
  case "$1" in
    A) printf '%s\n' "lem-e2e-$idA-aa1111-smoke" "lem-rt-$idA-dd4444-1" lem-go-test-11 "lem-e2e/control:dev-$idA" "lem-dashboard:local-$idA" ;;
    B) printf '%s\n' "lem-e2e-$idB-bb2222-smoke" lem-rt "lem-rt-$idB-ee5555-2" lem-go-test-22 "lem-e2e/control:dev-$idB" "lem-rt-dns:local-$idB" ;;
    M) printf '%s\n' "lem-e2e-$idM-cc3333-smoke" "lem-e2e/control:dev-$idM" ;;
  esac
}
# has OUT WHO: each of WHO's names is a listed item; lacks OUT WHO: none is,
# and no line names WHO's id.
has() {
  local n
  while read -r n; do grep -qxF -- "  $n" <<<"$1" || return 1; done < <(names_of "$2")
}
lacks() {
  local n id
  while read -r n; do ! grep -qxF -- "  $n" <<<"$1" || return 1; done < <(names_of "$2")
  case "$2" in A) id="$idA" ;; B) id="$idB" ;; M) id="$idM" ;; esac
  ! grep -qF -- "$id" <<<"$1"
}

wt_fixture
out="$(clean_in "$A" --mine --dry-run)"
if grep -qF "id $idA)" <<<"$out" && has "$out" A && lacks "$out" B && lacks "$out" M; then
  ok "worktrees: --mine in a worktree chooses its own leftovers, none of the other worktree's or the main checkout's"
else
  bad "worktrees: --mine in a worktree chooses its own leftovers, none of the other worktree's or the main checkout's"
  echo "$out" >&2
fi
out="$(clean_in "$B" --mine --dry-run)"
if grep -qF "id $idB)" <<<"$out" && has "$out" B && lacks "$out" A && lacks "$out" M; then
  ok "worktrees: --mine in the other worktree, the same the other way round"
else
  bad "worktrees: --mine in the other worktree, the same the other way round"
  echo "$out" >&2
fi
out="$(clean_in "$M" --mine --dry-run)"
if has "$out" M && lacks "$out" A && lacks "$out" B; then
  ok "worktrees: --mine in the main checkout chooses none of its worktrees'"
else
  bad "worktrees: --mine in the main checkout chooses none of its worktrees'"
  echo "$out" >&2
fi
# --mine --yes in a worktree, for real against the fake: it removes, and no
# removal names the other worktree's or the main checkout's.
wt_fixture
clean_in "$A" --mine --yes >/dev/null
check "worktrees: --mine --yes in a worktree removes its own, nothing of the other's" \
  bash -c 'r="$(grep "^REMOVAL" "$1/calls")" && grep -qF -- "lem-rt-$4-dd4444-1" <<<"$r" && ! grep -qF -- "$2" <<<"$r" && ! grep -qF -- "$3" <<<"$r" && ! grep -qE "lem-rt( |\$)|lem-rt-$2|lem-go-test-22" <<<"$r"' \
  _ "$FAKE" "$idB" "$idM" "$idA"

# A worktree removed: its leftovers are stale, nothing of the others is.
wgit -C "$M" worktree remove --force "$B"
wt_fixture
out="$(clean_in "$A" --stale --dry-run)"
if [ ! -e "$B" ] && grep -A3 '^stale checkouts' <<<"$out" | grep -qxF "  $B" &&
  has "$out" B && lacks "$out" A && lacks "$out" M; then
  ok "worktrees: a removed worktree's leftovers are stale; the live checkouts' are not"
else
  bad "worktrees: a removed worktree's leftovers are stale; the live checkouts' are not"
  echo "$out" >&2
fi
