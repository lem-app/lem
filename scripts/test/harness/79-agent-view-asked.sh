#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 49-lock-
# A spec that needs an account without the Agent view names it, and scripts/e2e.sh turns it off there.

ID=u_01JDX5Q0Z8K3M4N5P6R7S8T9AB
check "agent view: turned off for the account a spec names" ll_says ok chromium "agent-view off $ID"
check "... as an operator does it" grep -q "^exec -T control lem-control admin entitle $ID agent_view=off --note " "$LL/ran"
check "agent view: ... and as for every other account again" ll_says ok chromium "agent-view default $ID"
check "... by taking the override away" grep -qx "exec -T control lem-control admin entitle $ID agent_view=default" "$LL/ran"
check "agent view: what is no account's ID is refused" ll_says failed chromium "agent-view off $ID plan=pro"
check "... and nothing ran" test ! -e "$LL/ran"
