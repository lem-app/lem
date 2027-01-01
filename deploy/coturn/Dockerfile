# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The pinned coturn (deploy/pins.env) with one file replaced: turnserver,
# built from the same source with bandwidth-counters.patch. How to build it
# and run it on an instance: docs/operations/coturn.md, "The patched relay".
ARG COTURN_IMAGE

# Built on the workstation's own processor, for the instance's.
FROM --platform=$BUILDPLATFORM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS turnserver
ARG TARGETARCH
COPY deploy/coturn/build-turnserver.sh deploy/coturn/bandwidth-counters.patch /build/
RUN sh /build/build-turnserver.sh /build/bandwidth-counters.patch /turnserver "$TARGETARCH"

FROM ${COTURN_IMAGE}
COPY --from=turnserver /turnserver /usr/bin/turnserver
