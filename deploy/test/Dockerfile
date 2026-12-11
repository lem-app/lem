# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The bundle test's own images (scripts/bundle-test.sh, deploy/test/):
# test infrastructure only, never deployed. The bundle's images themselves
# (nginx, coturn, lego from deploy/pins.env; lem-control from
# deploy/control/Dockerfile) run unchanged. Build context: the repository
# root, narrowed by Dockerfile.dockerignore beside this file. The network is
# used only while these are built.

ARG GO_IMAGE
ARG PEBBLE_IMAGE
ARG NGINX_IMAGE

# alpine:3.20, the digest e2e/images/Dockerfile pins.
FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS alpine

FROM ${GO_IMAGE} AS go-build
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY internal/deploytest ./internal/deploytest
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build \
    go build -trimpath -o /out/fakeaws ./internal/deploytest/fakeaws

# --- fake Route 53 (with the IAM policy), the zone's DNS, the echo backend ---
# On alpine, so that the harness can `exec` into it to read the logs volume.
FROM alpine AS fakeaws
COPY --from=go-build /out/fakeaws /usr/local/bin/fakeaws
USER 10001:10001
ENTRYPOINT ["fakeaws"]
CMD ["serve"]

# --- Let's Encrypt's test ACME server --------------------------------------------
# Its DNS server (-dnsserver, the fake's address) is given by compose.
FROM ${PEBBLE_IMAGE} AS pebble
COPY deploy/test/pebble-config.json /test/config/lem-pebble.json
USER 10001:10001
ENTRYPOINT ["/app", "-config", "/test/config/lem-pebble.json"]

# --- the world's throwaway CA, and a toolbox (openssl, curl) ----------------------
FROM alpine AS tools
# nftables: the host firewall's template, loaded in coturn's namespace (peers.yaml);
# bash and unshare (util-linux-misc): lem-common.sh's real namespace comparison.
RUN apk add --no-cache openssl curl jq nftables bash util-linux-misc >/dev/null
COPY deploy/test/world-certs.sh /usr/local/bin/world-certs.sh
CMD ["sh", "/usr/local/bin/world-certs.sh"]

# --- the fake IdP's TLS front (idp.<zone>), on the world's CA ---------------------
FROM ${NGINX_IMAGE} AS wedge
COPY deploy/test/wedge.conf /etc/nginx/conf.d/default.conf
