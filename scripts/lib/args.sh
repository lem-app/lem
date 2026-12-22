# shellcheck shell=bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Sourced by the scripts that start a run of minutes, before they do anything:
# an argument nobody reads must not start one.
#
#   lem_args none "$@"    # takes no argument
#   lem_args files "$@"   # file names, no option
#   lem_args probe "$@"   # a Go test binary's options (-test.*) and their values
#   lem_args passed "$@"  # handed on to what refuses the ones it does not know
#
# -h or --help prints the calls named in the script's head and exits 0;
# anything else refused exits 2.

lem_usage() { sed -n '/^$/q; s/^#   //p' "scripts/${0##*/}"; }
lem_args() {
  local rule="$1" a last=""
  shift
  for a in "$@"; do
    case "$a" in -h | --help) lem_usage; exit 0 ;; esac
  done
  for a in "$@"; do
    case "$rule" in
      passed) continue ;;
      files) [[ "$a" == -* ]] || continue ;;
      probe) if [[ "$a" == -test.* || ("$a" != -* && "$last" =~ ^-test\.[a-z]+$) ]]; then last="$a"; continue; fi ;;
    esac
    echo "scripts/${0##*/}: does not take '$a'" >&2
    lem_usage >&2
    exit 2
  done
}
