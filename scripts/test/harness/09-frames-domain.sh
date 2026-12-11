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
# Harness tests, section 9: frames-domain.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 9. the frames' domain: lem.env checks (review frame-domain-move-1 S3-2, S3-8) ----------
# LEM_ORIGIN_ACME_CNAME: lego's key may replace the whole TXT set at that
# name, so only a name kept for the challenge is taken.
cname() { # VALUE: lem_check_acme_cname's verdict, with the hosted names around it
  (LEM_NO_SYSLOG=1 && . deploy/bin/lem-common.sh && LEM_ENV=lem.env LEM_APP_HOST="${APP:-app.lem.gg}" \
    LEM_TURN_HOST=turn.lem.gg LEM_ORIGIN_SUFFIX=lemhost.app LEM_ORIGIN_ACME_CNAME="$1" && lem_check_acme_cname) 2>/dev/null
}
cname_refused() { ! cname "$1"; }
for v in "" lemhost-app.acme.lem.gg frames.acme.example.co.uk; do
  check "acme cname: \"$v\" taken" cname "$v"
done
for v in lem.gg _dmarc.lem.gg _acme-challenge.app.lem.gg s1._domainkey.lem.gg app.lem.gg turn.lem.gg \
  www.lem.gg x.acme.gg acme.lem.gg x.acme.lemhost.app _x.acme.lem.gg X.acme.lem.gg; do
  check "acme cname: \"$v\" refused" cname_refused "$v"
done
APP=app.acme.lem.gg check "acme cname: the dashboard's own name refused, even in the shape" cname_refused app.acme.lem.gg
# lem_cert_missing (lem-up's and lem-renew's certificate guard) fails
# closed on a host without openssl.
nossl() {
  (. deploy/bin/lem-common.sh && LEM_ROLE=cp LEM_APP_HOST=app.lem.gg LEM_ORIGIN_SUFFIX=lemhost.app &&
    PATH=/nonexistent && lem_cert_missing "-----BEGIN CERTIFICATE-----")
}
out="$(nossl)"
check "certificate guard: without openssl, not covered" bash -c '[ "$1" != 0 ] && [ "$2" = "cannot be checked: openssl is not installed on this host" ]' _ "$?" "$out"
# lem_stun_problem (lem-up's warning and the self-check's): the probe's exit
# 3 is a warning quoting its line and saying what breaks; any other exit
# (Docker, an image from before the probe) says nothing, and so does the
# TURN instance, which asks nothing. The probe is faked: EXIT and LINE.
stun() { # ROLE EXIT LINE
  (. deploy/bin/lem-common.sh && LEM_ROLE="$1" && LEM_TURN_HOST=turn.example.org &&
    LEM_COMPOSE=(bash -c 'printf "%s\n" "$2"; exit "$1"' _ "$2" "$3") && lem_stun_problem)
}
check "stun: no answer is a warning naming it and what breaks" bash -c '[ "$1" = "$2" ]' _ \
  "$(stun cp 3 'the name does not resolve')" \
  "STUN at turn.example.org:3478: the name does not resolve: no terminal or app can connect from outside the machine's own network. Run the relay at that name, or fix LEM_TURN_HOST (docs/operations/self-host.md, \"Relay and STUN\")"
check "stun: an answer says nothing" test -z "$(stun cp 0 '192.0.2.1:3478 answered: this host is 198.51.100.4:4242')"
check "stun: the probe not running (exit 1) says nothing" test -z "$(stun cp 1 'no configuration')"
check "stun: the TURN instance asks nothing" test -z "$(stun turn 3 'the name does not resolve')"
out="$(stun cp 3 $'no answer from 192.0.2.1\e[2J;x\nsecond line')"
check "stun: the probe's line, one, without control characters or ;" \
  bash -c '[[ "$1" == "STUN at turn.example.org:3478: no answer from 192.0.2.12Jx: no terminal"* ]]' _ "$out"

