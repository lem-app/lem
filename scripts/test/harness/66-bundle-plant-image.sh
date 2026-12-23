#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.
# needs: 03-
# needs: 12-
#
# The image the bundle test plants a secret in has no tag: a run that was
# killed leaves it, and e2e-clean.sh --mine finds it by its labels alone.

bi_labels() { # bundle-test.sh: the labels the planted image is made with, one a line
  bash -c '
    . scripts/lib/build.sh
    docker() { [ "$1" != commit ] || printf "%s\n" "$3" >/tmp/bi-change; }
    P=lem-e2e-x-bundle-1 NGINX_IMAGE=nginx TURN_SECRET=s
    eval "$(sed -n "/^p_secret_img() {\$/,/^}\$/p" "$1")"
    p_secret_img' _ "$1"
  sed -n 's/^LABEL //p' /tmp/bi-change | xargs -n1
}
bi_found() { # bundle-test.sh: the clean-up of this checkout finds it, and so does the run's own
  local l
  l="$(bi_labels "$1")"
  grep -qxF "$LEM_LABEL=bundle" <<<"$l" && grep -qxF "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" <<<"$l" && grep -qxF org.lem.bundle-plant=lem-e2e-x-bundle-1 <<<"$l"
}
check "bundle's planted image: it carries what the clean-ups find it by" bi_found scripts/bundle-test.sh
sed 's/ \$LEM_CHECKOUT_LABEL=\\"\$LEM_CHECKOUT\\""/"/' scripts/bundle-test.sh >/tmp/bi-planted.sh
check "bundle's planted image guard: one that names no checkout is caught" eval '! cmp -s scripts/bundle-test.sh /tmp/bi-planted.sh && ! bi_found /tmp/bi-planted.sh'

fake_reset
printf 'sha256:b1\n' >"$FAKE/untagged_ids"
printf 'sha256:b1|%s|\n' "$LEM_CHECKOUT" >"$FAKE/images"
bi_out="$(clean --mine --dry-run)"
check "clean --mine: an untagged image of this checkout is found where Docker lists it only with -a" grep -qx '  sha256:b1' <<<"$bi_out"
check "bundle: its own clean-up asks for the untagged ones too" grep -qF 'image ls -aq --filter "label=org.lem.bundle-plant=$P"' scripts/bundle-test.sh

# Of every checkout's untagged images it takes its own, or the gone ones', and
# leaves to Docker those a container still uses.
BI_G="$(mktemp -d /tmp/ht-bi.XXXXXX)"
mkdir -p "$BI_G/live/.git"
bi_removes() { # --mine|--stale, IMAGE: it removes that one alone, unforced
  fake_reset
  printf 'sha256:%s|%s|\n' mine "$LEM_CHECKOUT" live "$BI_G/live" unlabelled "" gone "$BI_G/gone" unsure "$BI_G/no-such-parent/wt" >"$FAKE/images"
  cut -d'|' -f1 "$FAKE/images" >"$FAKE/untagged_ids"
  bash "${BI_CLEAN:-scripts/e2e-clean.sh}" "$1" --yes </dev/null >/dev/null 2>&1
  [ "$(grep '^REMOVAL' "$FAKE/calls")" = "REMOVAL: image rm sha256:$2" ]
}
check "clean --mine: of five untagged images it removes this checkout's alone, unforced" bi_removes --mine mine
check "clean --stale: ... and the gone checkout's alone" bi_removes --stale gone
bi_plant() { # NAME SED
  local BI_CLEAN=/tmp/bi-clean.sh m
  sed "$2" scripts/e2e-clean.sh >"$BI_CLEAN"
  if cmp -s scripts/e2e-clean.sh "$BI_CLEAN"; then bad "clean guard: $1 (the plant changed nothing)"; return; fi
  for m in "--mine mine" "--stale gone"; do
    # shellcheck disable=SC2086 # two words
    check "clean ${m% *} guard: $1 fails" not bi_removes $m
  done
}
bi_plant "untagged images taken from every checkout" '/^  untagged="$(awk /s/<<<"$chosen"/<<<"$all_images"/'
bi_plant "an untagged image removed by force" 's/^  docker image rm "$id"/  docker image rm -f "$id"/'
