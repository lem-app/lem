# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Every image of the end-to-end topology (e2e/compose.yaml), one target
# each. Build context: the repository root, narrowed by
# Dockerfile.dockerignore beside this file. The Go binaries are built from
# this checkout, never from upstream. The network is used only while images
# are built (module, apk/apt and npm downloads); the topology runs on an
# internal network with no route out.

# golang:1.25-bookworm, the same digest as docker/go.Dockerfile.
FROM golang:1.25-bookworm@sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437 AS go-build
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY cmd ./cmd
COPY internal ./internal
RUN go build -trimpath -o /out/lem ./cmd/lem \
 && go build -trimpath -o /out/lem-control ./cmd/lem-control
COPY e2e/testapp /testapp
RUN cd /testapp && go build -trimpath -o /out/testapp .

# --- control plane: signaling plus the browser runtime it serves ------------
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS control
COPY --from=go-build /out/lem-control /usr/local/bin/lem-control
COPY internal/control/web /web
ENV STATIC_DIR=/web BITBANG_SERVER_PORT=8082
USER 10001:10001
WORKDIR /web
CMD ["lem-control"]

# --- agent: the host agent, and the `lem connect` connector ------------------
# Verifies TLS against Debian's store plus LEM_CA_FILE, which compose.yaml
# points at the run's CA for every agent but agent-untrusted.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS agent
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates bash >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home --home-dir /data lem
COPY --from=go-build /out/lem /usr/local/bin/lem
COPY e2e/config/connector.sh /usr/local/bin/connector.sh
USER lem
WORKDIR /data
CMD ["lem", "--help"]

# --- test app: a static binary and nothing else -----------------------------
FROM scratch AS testapp
COPY --from=go-build /out/testapp /testapp
USER 10001:10001
ENTRYPOINT ["/testapp"]

# --- wildcard DNS, no upstream ----------------------------------------------
FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS dns
RUN apk add --no-cache dnsmasq >/dev/null
COPY e2e/config/dnsmasq.conf /etc/dnsmasq.conf
CMD ["dnsmasq", "--keep-in-foreground", "--user=root", "--conf-file=/etc/dnsmasq.conf"]

# --- one-shot: throwaway CA and leaf, and a writable /logs ------------------
FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS certs
RUN apk add --no-cache openssl >/dev/null
COPY e2e/config/gen-certs.sh /usr/local/bin/gen-certs.sh
CMD ["sh", "-c", "gen-certs.sh && chmod 1777 /logs"]

# --- TLS terminator, and the hostile evil.test origin -----------------------
FROM nginx:1.27-bookworm@sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d AS nginx
COPY e2e/config/nginx.conf /etc/nginx/nginx.conf
COPY e2e/config/evil /srv/evil

# --- TURN --------------------------------------------------------------------
FROM coturn/coturn:4.6.2@sha256:4873c54f213ec81f6b4c4c4938b69c922f50b2293ded427f5191472b9a127227 AS coturn
COPY e2e/config/turnserver.conf /etc/coturn/turnserver.conf
CMD ["-c", "/etc/coturn/turnserver.conf"]

# --- Playwright: the test runner and its browsers ---------------------------
# The image bundles the browsers for exactly this Playwright version, so
# @playwright/test in e2e/tests/package.json must match it.
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe AS playwright
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends libnss3-tools >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --silent pnpm@10.34.9
WORKDIR /e2e/tests
COPY e2e/tests/package.json e2e/tests/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent
COPY e2e/tests ./
COPY e2e/known-failing.txt /e2e/known-failing.txt
COPY e2e/config/playwright-entry.sh /usr/local/bin/playwright-entry.sh
RUN pnpm exec tsc --noEmit -p .
ENTRYPOINT ["playwright-entry.sh"]
CMD ["pnpm", "exec", "playwright", "test"]
