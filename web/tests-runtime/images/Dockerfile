# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Every image of the browser runtime harness (web/tests-runtime/compose.yaml),
# one target each. Build context: the repository root, narrowed by
# Dockerfile.dockerignore beside this file. The network is used only while
# images are built; the harness runs on an internal network.

# Same pins as docker/go.Dockerfile and e2e/images/Dockerfile.
FROM golang:1.25-bookworm@sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437 AS go-build
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY internal ./internal
COPY web/tests-runtime/fakehost ./web/tests-runtime/fakehost
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build \
    go build -trimpath -o /out/fakehost ./web/tests-runtime/fakehost

# --- the fake host: pion peers, TURN, the hostile test app ------------------
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS fakehost
COPY --from=go-build /out/fakehost /usr/local/bin/fakehost
USER 10001:10001
CMD ["fakehost"]

# --- the dashboard, built unminified so mutations can name its code ---------
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS dash-build
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web/dashboard
COPY web/dashboard/package.json web/dashboard/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard
RUN LEM_DASHBOARD_MINIFY=0 pnpm exec vite build

# --- the fake control plane: no npm packages --------------------------------
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS fakecp
COPY internal/control/web /srv/runtime
COPY internal/protocol/wire/schema.json /srv/schema.json
COPY --from=dash-build /src/web/dashboard/dist /srv/dashboard
COPY web/tests-runtime/fakecp /srv/fakecp
USER 10001:10001
CMD ["node", "/srv/fakecp/server.mjs"]

FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS dns
RUN apk add --no-cache dnsmasq >/dev/null
COPY web/tests-runtime/config/dnsmasq.conf /etc/dnsmasq.conf
CMD ["dnsmasq", "--keep-in-foreground", "--user=root", "--conf-file=/etc/dnsmasq.conf"]

FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS certs
RUN apk add --no-cache openssl >/dev/null
COPY web/tests-runtime/config/gen-certs.sh /usr/local/bin/gen-certs.sh
CMD ["gen-certs.sh"]

# --- Playwright: the runner and its browsers --------------------------------
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe AS playwright
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends libnss3-tools >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --silent pnpm@10.34.9
WORKDIR /rt/tests
COPY web/tests-runtime/tests/package.json web/tests-runtime/tests/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent
COPY web/tests-runtime/tests ./
# The label derivation, for computing resource origins in the specs.
COPY internal/control/web/lem-label.js internal/control/web/lem-protocol.js /rt/runtime/
COPY web/tests-runtime/config/playwright-entry.sh /usr/local/bin/playwright-entry.sh
RUN pnpm exec tsc --noEmit -p .
# The retry guard (lib/retry-reporter.ts) is tested on every build: meta/run.sh.
RUN sh meta/run.sh
ENTRYPOINT ["playwright-entry.sh"]
CMD ["pnpm", "exec", "playwright", "test"]
