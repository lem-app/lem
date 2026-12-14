# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Every image of the end-to-end topology (e2e/compose.yaml), one target
# each. Build context: the repository root, narrowed by
# Dockerfile.dockerignore beside this file. The Go binaries are built from
# this checkout. The network is used only while images are built (module,
# apt/apk and npm downloads); the topology runs on an internal network with
# no route out.

# The coturn image, from the pin file deploy/pins.env, which
# the deployment bundle reads too; e2e/compose.yaml passes it to every build.
ARG COTURN_IMAGE

# golang:1.27-bookworm, the same digest as docker/go.Dockerfile.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS go-deps
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify

FROM go-deps AS go-build
COPY cmd ./cmd
COPY internal ./internal
COPY e2e/probe ./e2e/probe
COPY e2e/userd ./e2e/userd
# The compiler cache lives in Lem's builder (bounded with it), so a source change
# recompiles only what changed.
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build \
    go build -trimpath -o /out/lem ./cmd/lem \
 && go build -trimpath -o /out/lem-control ./cmd/lem-control \
 && go build -trimpath -o /out/fakeoidc ./internal/cp/oidctest/fakeoidc \
 && go build -trimpath -o /out/lem-e2e-userd ./e2e/userd \
 && go test -c -tags e2e -trimpath -o /out/probe.test ./e2e/probe
# An engine that offers control versions 1 to 3 only, as v0.1.8 does: this
# checkout's engine with hello.proto cut below sharing apps
# and the ICE restart, by a build overlay (the tree is
# not changed). The protocol suite runs a machine on it (config/machine-engine.sh) to check what the control
# plane does with an engine session below 4. The sed must change exactly
# the one line, or the build fails.
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build \
    f=internal/engine/host/control.go \
 && [ "$(grep -c '^var supportedProto = \[\]int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart}$' "$f")" = 1 ] \
 && sed 's/^\(var supportedProto = \[\]int{wire.Version, wire.VersionSharing, wire.VersionDiscovery\), wire.VersionAppSharing, wire.VersionRestart}$/\1}/' "$f" >/tmp/control-proto3.go \
 && [ "$(diff "$f" /tmp/control-proto3.go | grep -c '^[<>]')" = 2 ] \
 && printf '{"Replace":{"%s":"/tmp/control-proto3.go"}}' "$PWD/$f" >/tmp/proto3.json \
 && go build -trimpath -overlay /tmp/proto3.json -o /out/lem-proto3 ./cmd/lem
COPY e2e/testapp /testapp
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build \
    cd /testapp && go build -trimpath -o /out/testapp .

# --- the dashboard, built as web/dashboard/Dockerfile builds it ----------------
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS dash-deps
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web/dashboard
COPY web/dashboard/package.json web/dashboard/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

FROM dash-deps AS dashboard
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY protocol ./protocol
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard
RUN pnpm exec vite build && pnpm exec vite build --config vite.admin.config.ts

# --- control plane ------------------------------------------------------------
# lem-control with a real configuration (e2e/config/control.json): the
# public origin under the run's CA, wildcard resource hosts, SQLite, the
# fake OIDC issuer, coturn REST credentials. It serves plain HTTP behind
# the edge (nginx), as a deployment does.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS control
COPY --from=go-build /out/lem-control /usr/local/bin/lem-control
COPY internal/control/web /usr/share/lem-control/runtime
COPY --from=dashboard /src/web/dashboard/dist /usr/share/lem-control/dashboard
# The admin dashboard's own build, served only on its socket.
COPY --from=dashboard /src/web/dashboard/dist-admin /usr/share/lem-control/admin
COPY e2e/config/control.json e2e/config/control-ttl1m.json e2e/config/control-allowance.json e2e/config/control-samesite.json /etc/lem-control/
RUN install -d -o 10001 -g 10001 -m 0700 /var/lib/lem-control
USER 10001:10001
ENV LEM_CONFIG=/etc/lem-control/control.json SSL_CERT_FILE=/certs/ca.crt
CMD ["lem-control"]

# --- fake OpenID provider (tests only) ----------------------------------------
FROM scratch AS fakeoidc
COPY --from=go-build /out/fakeoidc /fakeoidc
USER 10001:10001
ENTRYPOINT ["/fakeoidc"]

# --- machine c's home router (config/nat.sh), and its route ----------------------
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS nat
RUN apk add --no-cache iptables iproute2 conntrack-tools >/dev/null
COPY e2e/config/nat.sh /usr/local/bin/nat.sh
ENTRYPOINT ["sh", "/usr/local/bin/nat.sh"]
CMD ["router"]

# --- a machine: the engine, tmux, and the userd stand-in for systemd --user ----
# One image for the three containers of a machine (tmux, engine, app): the
# shells tmux starts live in the tmux container, so it has the user's tools.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS machine
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates bash tmux procps >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home --home-dir /data --shell /bin/bash lem \
 && install -d -o 10001 -g 10001 -m 0700 /run/user/10001
COPY --from=go-build /out/lem /usr/local/bin/lem
COPY --from=go-build /out/lem-proto3 /usr/local/bin/lem-proto3
COPY --from=go-build /out/lem-e2e-userd /usr/local/bin/lem-e2e-userd
COPY --from=go-build /out/testapp /usr/local/bin/testapp
COPY e2e/config/machine-engine.sh /usr/local/bin/machine-engine.sh
USER lem
WORKDIR /data
ENV XDG_RUNTIME_DIR=/run/user/10001 XDG_CONFIG_HOME=/data/.config XDG_STATE_HOME=/data/.local/state \
    LEM_CA_FILE=/certs/ca.crt LANG=C.UTF-8
# No SSL_CERT_FILE: the engine puts LEM_CA_FILE into its system pool itself,
# for pion's turns: client (tlstrust.ExportToSystemPool).
CMD ["lem", "--help"]

# --- wildcard DNS, no upstream -------------------------------------------------
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS dns
RUN apk add --no-cache dnsmasq >/dev/null
COPY e2e/config/dns.sh /usr/local/bin/dns.sh
CMD ["sh", "/usr/local/bin/dns.sh"]

# --- one-shot: throwaway CA and leaf, and writable shared directories ----------
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS certs
RUN apk add --no-cache openssl >/dev/null
COPY e2e/config/gen-certs.sh /usr/local/bin/gen-certs.sh
CMD ["sh", "-c", "gen-certs.sh && mkdir -p /logs/ctl && chmod 1777 /logs /logs/ctl"]

# --- the edges (TLS terminators) and the hostile evil.test origin --------------
FROM nginx:1.29-bookworm@sha256:8adbdcb969e2676478ee2c7ad333956f0c8e0e4c5a7463f4611d7a2e7a7ff5dc AS nginx
COPY e2e/config/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY e2e/config/evil /srv/evil
RUN rm -f /etc/nginx/conf.d/default.conf

# --- TURN: the shipped template, filled in for the run -------------------------
FROM ${COTURN_IMAGE} AS coturn
COPY deploy/coturn/turnserver.conf /etc/coturn/turnserver.conf.template
COPY e2e/config/coturn.sh /usr/local/bin/coturn.sh
ENTRYPOINT ["sh", "/usr/local/bin/coturn.sh"]

# --- Playwright: the browser suite and its browsers -----------------------------
# The image bundles the browsers for exactly this Playwright version, so
# @playwright/test in e2e/tests/package.json must match it.
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe AS playwright-deps
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends libnss3-tools >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --silent pnpm@10.34.9
WORKDIR /e2e/tests
COPY e2e/tests/package.json e2e/tests/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

FROM playwright-deps AS playwright
COPY e2e/tests ./
COPY e2e/known-failing.txt /e2e/known-failing.txt
# The label derivation, for computing resource origins in the specs.
COPY internal/control/web/lem-label.js internal/control/web/lem-protocol.js /e2e/runtime/
COPY e2e/config/playwright-entry.sh /usr/local/bin/playwright-entry.sh
RUN pnpm exec tsc --noEmit -p .
ENTRYPOINT ["playwright-entry.sh"]
CMD ["pnpm", "exec", "playwright", "test"]

# --- the protocol-level suite (e2e/probe) --------------------------------------
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS probe
COPY --from=go-build /out/probe.test /usr/local/bin/probe.test
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/probe.test"]
CMD ["-test.v", "-test.timeout", "40m"]
