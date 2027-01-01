#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 49-lock-
# The relay started where in a second a probe asks for: at its edge or in its middle, nowhere else.

check "coturn edge: a second relay is started in coturn's container" ll_says ok probe "coturn-edge 0"
check "... at a second's edge" grep -qx "exec -T coturn sh /usr/local/bin/coturn-edge.sh 0" "$LL/ran"
check "coturn edge: another place in the second is refused" ll_says "refused: not on the list" probe "coturn-edge 250"
check "... and nothing ran" test ! -e "$LL/ran"
