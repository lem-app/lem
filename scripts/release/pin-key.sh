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
# ---------------------------------------------------------------------------
# Replaces the release key a file pins with another, for TEST releases and
# test trees only (never a production release: package.sh honours it only
# for a lem_testkeys build, and release-build.sh refuses any build tag).
#
#   pin-key.sh install-sh FILE KEY   install.sh's one pinned-key line
#   pin-key.sh tree DIR KEY          DIR's install.sh and the binary's
#                                    production set (internal/release/
#                                    keys_production.go): a ceremony tree
#                                    of the throwaway key KEY
#
# KEY is a minisign public key as `minisign -P` prints it. Whatever key the
# file pins now (none, or the production key) is replaced. It fails closed:
# a file without exactly one pinned-key line (install.sh) or one key set
# (keys_production.go) is refused, and the result is checked.
# ---------------------------------------------------------------------------

set -euo pipefail

die() { echo "pin-key: $*" >&2; exit 1; }

[ $# = 3 ] || die "usage: pin-key.sh (install-sh FILE | tree DIR) KEY"
mode="$1" path="$2" key="$3"
[[ "$key" =~ ^RW[A-Za-z0-9+/]{54}$ ]] || die "not a minisign public key: $key"

install_sh() { # FILE
  local n
  [ -f "$1" ] || die "no file $1"
  n="$(grep -c $'^\trelease_key=\x27[^\x27]*\x27$' "$1" || true)"
  [ "$n" = 1 ] || die "$1 has $n pinned-key lines (<tab>release_key='...'), not one"
  sed -i "s|^\trelease_key='[^']*'\$|\trelease_key='$key'|" "$1"
  [ "$(grep -c $'^\trelease_key=\x27'"$key"$'\x27$' "$1")" = 1 ] || die "$1: the key was not pinned"
}

production_set() { # FILE: the one `var pinnedKeys = [...]string{...}`, as a one-liner or a block
  local n out
  [ -f "$1" ] || die "no file $1"
  n="$(grep -c '^var pinnedKeys = \[\.\.\.\]string{' "$1" || true)"
  [ "$n" = 1 ] || die "$1 has $n pinnedKeys declarations, not one"
  out="$(awk -v k="$key" '
    skip { if ($0 == "}") skip = 0; next }
    /^var pinnedKeys = \[\.\.\.\]string\{/ {
      if ($0 !~ /\}$/) skip = 1
      print "var pinnedKeys = [...]string{\"" k "\"}"
      next
    }
    { print }
    END { if (skip) exit 1 }' "$1")" || die "$1: the pinnedKeys block does not end in a line \"}\""
  printf '%s\n' "$out" >"$1"
  [ "$(grep -c '"RW[A-Za-z0-9+/]*"' "$1")" = 1 ] && grep -qxF "var pinnedKeys = [...]string{\"$key\"}" "$1" ||
    die "$1: the key was not pinned alone"
}

case "$mode" in
  install-sh) install_sh "$path" ;;
  tree)
    install_sh "$path/install.sh"
    production_set "$path/internal/release/keys_production.go"
    ;;
  *) die "usage: pin-key.sh (install-sh FILE | tree DIR) KEY" ;;
esac
