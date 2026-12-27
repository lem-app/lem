#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 49-lock-
# The end-to-end suites' accounts have the Agent view: a spec names the account, scripts/e2e.sh switches it on.

ID=u_01JDX5Q0Z8K3M4N5P6R7S8T9AB
check "agent view: switched on for the account a spec names" ll_says ok chromium "agent-view $ID"
check "... as an operator does it" grep -q "^exec -T control lem-control admin entitle $ID agent_view=on --note " "$LL/ran"
check "agent view: what is no account's ID is refused" ll_says failed chromium "agent-view $ID plan=pro"
check "... and nothing ran" test ! -e "$LL/ran"
