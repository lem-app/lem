#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 49-lock-
# What a test left on the relay is cancelled there, by the sessions' ids and nothing else.

S1=001000000000000012 S2=028000000000000001
check "relay cancel: the sessions a test left are cancelled in coturn's container" ll_says ok chromium "relay-cancel $S1 $S2"
check "... by their ids" grep -qx "exec -T coturn bash /usr/local/bin/relay-cancel.sh $S1 $S2" "$LL/ran"
check "relay cancel: what is no session's id is refused" ll_says failed chromium "relay-cancel $S1 all"
check "... and nothing ran" test ! -e "$LL/ran"
