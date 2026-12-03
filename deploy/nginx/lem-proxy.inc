# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The proxy hop to lem-control (templates/lem.conf.template includes it in
# every location; $lem_control is set per server). Each proxy_set_header
# here replaces nginx's defaults for that location, so all of them are
# listed together.
proxy_pass $lem_control;
proxy_http_version 1.1;
# The whole Host, port included: the CP matches all of it (ADR-0006 §4.3).
proxy_set_header Host $http_host;
# Overwritten with the peer's address, whatever the client sent: the CP
# trusts it for rate limits and enrollment networks (trust_proxy_headers).
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For "";
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $connection_upgrade;
# Engine control channels and signaling sockets live up to 24 h; the CP's
# own pings keep them busy, and this is the ceiling for a silent one.
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;
# Server-sent events and long responses go out as they come.
proxy_buffering off;
proxy_redirect off;
