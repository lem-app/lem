#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Every network of the tests is made on a /24 of lem_pick_subnet's. A network
# with no subnet gets a whole /16 of the about 30 Docker has for every project
# on the machine, and one with a subnet written down meets another run's.
#
#   scripts/check-networks.sh
#
# Of every tracked file: `docker network create` is in lem_make_network
# (scripts/lib/build.sh) alone, outside the harness tests, which run no real
# one; and a compose file names a variable for the subnet of each network it
# makes. Exits 0, or 1 listing each.

set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# On a machine of their own Docker's default networks meet nobody's.
PRODUCTION=' deploy/control/compose.yaml deploy/turn/compose.yaml '

bad=0
say() { echo "check-networks: $*" >&2; bad=1; }

# Comments go, continued lines are joined.
made() { # FILE: how many networks it makes
  sed -e ':a' -e '/\\$/{N;s/\\\n//;ba' -e '}' "$1" | grep -vE '^[[:space:]]*(#|//)' |
    { grep -oE "docker[^;|&#]*[\"' ]network[\"', ]+create" || true; } | wc -l
}
while IFS= read -r f; do
  n="$(made "$f")"
  [ "$n" -gt "$([ "$f" = scripts/lib/build.sh ] && echo 1 || echo 0)" ] || continue
  say "$f makes a network itself: call lem_make_network (scripts/lib/build.sh), which gives it a /24 no other run has"
done < <(git grep -l --all-match -e network -e create -- '*.sh' '*.bash' '*.mjs' '*.js' '*.ts' '*.go' '*.py' '*.yml' '*.yaml' 'Makefile' 'deploy/bin' ':!scripts/test' ':!scripts/check-networks.sh' || true)

compose() { # FILE: its networks that name no variable for their subnet
  awk '
    function end() { if (n != "" && !s) print n; n = "" }
    /^[a-zA-Z]/ {end(); on = /^networks:/; in_services = /^services:/; if (on) any = 1; next}
    in_services && /^  [^ #]/ {services++}
    in_services && /^    network_mode: (bridge|host|none)$/ {off_default++}
    !on {next}
    /^  [^ #]/ {end(); n = $1; sub(/:$/, "", n); s = 0}
    /^ +external: *true/ || /[{,] *external: *true/ {s = 1}
    /^ +- subnet: *"?\$\{/ {s = 1}
    END {end(); if (!any && (!services || off_default != services)) print "default"}' "$1"
}
while IFS= read -r f; do
  [[ "$PRODUCTION" != *" $f "* ]] || continue
  for n in $(compose "$f"); do
    say "$f: Docker, or a subnet written down, places the network $n: give it \"- subnet: \${NAME:?}.0/24\" under ipam.config, and NAME from lem_pick_subnet (scripts/lib/build.sh)"
  done
done < <(git grep -lE '^services:' -- '*.yml' '*.yaml' || true)
exit "$bad"
