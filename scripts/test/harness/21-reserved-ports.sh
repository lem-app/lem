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
# Harness tests, section 21: reserved-ports.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- the relay host's reserved ports: merged, never replaced (review of #304, S3-14) ----
# lem_reserved_ports_merge, as provision.sh runs it on the TURN host: the
# relay range is always in the result (else a host socket could be given a
# relay port as its ephemeral port, which the host firewall lets the relay
# reach), and an operator's own reservations stay.
rpm() { (. deploy/bin/lem-common.sh && lem_reserved_ports_merge "$@"); }
check "SECURE: reserved ports: none yet, the relay range" test "$(rpm "" 49160-49999)" = 49160-49999
check "SECURE: reserved ports: an operator's own kept, the relay range added" \
  test "$(rpm "8080,9000-9100" 49160-49999)" = "8080,9000-9100,49160-49999"
check "reserved ports: already covered (the kernel merges adjacent spans), unchanged" \
  test "$(rpm "8080,49000-49999" 49160-49999)" = "8080,49000-49999"
check "SECURE: reserved ports: a partial overlap is not cover, the relay range added" \
  test "$(rpm "49000-49500" 49160-49999)" = "49000-49500,49160-49999"
check "SECURE: reserved ports: a single port inside the range is not cover" \
  test "$(rpm "49200" 49160-49999)" = "49200,49160-49999"
check "reserved ports: a malformed relay range refused" bash -c '! (. deploy/bin/lem-common.sh && lem_reserved_ports_merge "" 49160) >/dev/null'
