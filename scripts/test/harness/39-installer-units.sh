#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The installer suite runs each of its parts once, side by side: the
# bootstrap phase, and each section of cases.sh that needs systemd in a
# container of its own. A section cases.sh knows that the launcher does not
# run would go untested, and CI runs the launcher with no selection.
declare -F not >/dev/null || not() { ! "$@"; }
iu_sections() { # installer-test.sh: its SECTIONS
  sed -n 's/^SECTIONS=(\(.*\))$/\1/p' "$1" | tr ' ' '\n' | sort
}
iu_needs_systemd() { # cases.sh: the sections it refuses without systemd
  sed -n 's/^    \([a-z]*\)) \[ "\${LEM_T_BOOTSTRAP_ONLY:-}" != 1 \] .*/\1/p' "$1" | sort
}
iu_ok() { # installer-test.sh, cases.sh
  local a b
  a="$(iu_sections "$1")" b="$(iu_needs_systemd "$2")"
  [ -n "$a" ] && [ "$a" = "$b" ]
}
check "installer: the launcher runs every section of cases.sh that needs systemd" \
  iu_ok scripts/installer-test.sh e2e/installer/cases.sh
IUT=/tmp/iu
mkdir -p "$IUT"
sed 's/^SECTIONS=(lifecycle legacy tmuxera rc)$/SECTIONS=(lifecycle legacy rc)/' scripts/installer-test.sh >"$IUT/launcher.sh"
iu_left_out() { ! cmp -s scripts/installer-test.sh "$IUT/launcher.sh" && not iu_ok "$IUT/launcher.sh" e2e/installer/cases.sh; }
check "installer guard: a section left out of the launcher fails" iu_left_out
check "installer: with no selection, both phases" grep -qxF 'phases=(bootstrap lifecycle)' scripts/installer-test.sh
iu_yml_ok() { # installer.yml: one run of the launcher a distribution, with no phase selected
  local runs
  runs="$(grep -E '^ +run: \./scripts/installer-test\.sh' "$1")"
  [ "$runs" = '        run: ./scripts/installer-test.sh ${{ matrix.distro }}' ]
}
check "installer.yml: the launcher once a distribution, every phase" iu_yml_ok .github/workflows/installer.yml
sed 's|run: ./scripts/installer-test.sh \${{ matrix.distro }}|run: ./scripts/installer-test.sh --bootstrap-only ${{ matrix.distro }}|' \
  .github/workflows/installer.yml >"$IUT/installer.yml"
check "installer.yml guard: the bootstrap phase alone fails" not iu_yml_ok "$IUT/installer.yml"
