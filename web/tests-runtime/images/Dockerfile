# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Every image of the browser runtime harness (web/tests-runtime/compose.yaml),
# one target each. Build context: the repository root, narrowed by
# Dockerfile.dockerignore beside this file. The network is used only while
# images are built; the harness runs on an internal network.

# Same pins as docker/go.Dockerfile and e2e/images/Dockerfile.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS go-deps
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify

FROM go-deps AS go-build
COPY internal ./internal
COPY web/tests-runtime/fakehost ./web/tests-runtime/fakehost
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build \
    go build -trimpath -o /out/fakehost ./web/tests-runtime/fakehost

# --- the fake host: pion peers, TURN, the hostile test app ------------------
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS fakehost
COPY --from=go-build /out/fakehost /usr/local/bin/fakehost
USER 10001:10001
CMD ["fakehost"]

# --- the dashboard ----------------------------------------------------------
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS dash-deps
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web/dashboard
COPY web/dashboard/package.json web/dashboard/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

FROM dash-deps AS dash-build
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard
RUN pnpm exec vite build

# --- the fake control plane: no npm packages --------------------------------
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS fakecp
COPY internal/control/web /srv/runtime
COPY internal/protocol/wire/schema.json /srv/schema.json
COPY protocol/vectors/wire/workspace-v2.json /srv/workspace-v2.json
COPY --from=dash-build /src/web/dashboard/dist /srv/dashboard
COPY web/tests-runtime/fakecp /srv/fakecp
USER 10001:10001
CMD ["node", "/srv/fakecp/server.mjs"]

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS dns
RUN apk add --no-cache dnsmasq >/dev/null
COPY web/tests-runtime/config/dnsmasq.conf /etc/dnsmasq.conf
CMD ["dnsmasq", "--keep-in-foreground", "--user=root", "--conf-file=/etc/dnsmasq.conf"]

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS certs
RUN apk add --no-cache openssl >/dev/null
COPY web/tests-runtime/config/gen-certs.sh /usr/local/bin/gen-certs.sh
CMD ["gen-certs.sh"]

# --- Playwright: the runner and its browsers --------------------------------
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe AS playwright-deps
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends libnss3-tools >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --silent pnpm@10.34.9
WORKDIR /rt/tests
COPY web/tests-runtime/tests/package.json web/tests-runtime/tests/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

FROM playwright-deps AS playwright
# The label derivation, for computing resource origins in the specs.
COPY internal/control/web/lem-label.js internal/control/web/lem-protocol.js /rt/runtime/
COPY web/tests-runtime/config/playwright-entry.sh /usr/local/bin/playwright-entry.sh
# The retry guard (lib/retry-reporter.ts) is tested on every build that
# changes it or what its test reads (lib/, meta/): meta/run.sh. Before the
# specs are copied, so a change to a spec alone does not run it again.
COPY web/tests-runtime/tests/lib ./lib
COPY web/tests-runtime/tests/meta ./meta
RUN sh meta/run.sh
COPY web/tests-runtime/tests ./
RUN pnpm exec tsc --noEmit -p .
ENTRYPOINT ["playwright-entry.sh"]
CMD ["pnpm", "exec", "playwright", "test"]

# --- a box (scripts/rt-box.sh, scripts/preview.sh): the fakes, the dashboard
# and the runner in one container with its own resolver, on a network of its
# own; not part of the merge gate. The entry scripts last: a change to them
# rebuilds nothing else -
FROM playwright AS box
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends dnsmasq-base >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY --from=go-build /out/fakehost /usr/local/bin/fakehost
COPY internal/control/web /srv/runtime
COPY internal/protocol/wire/schema.json /srv/schema.json
COPY protocol/vectors/wire/workspace-v2.json /srv/workspace-v2.json
COPY --from=dash-build /src/web/dashboard/dist /srv/dashboard
COPY web/tests-runtime/fakecp /srv/fakecp
COPY web/tests-runtime/config/box-entry.sh web/tests-runtime/config/preview-entry.sh /usr/local/bin/
ENTRYPOINT []

# --- The panes measurements (scripts/panes-measure.sh): the fakes,
# the dashboard and the runner in one container, with a resolver, Xvfb and
# xdotool (real X input, beside Playwright's injected input); not part of
# the harness's topology or the merge gate ---------------------------------
FROM playwright AS panes-measure
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends dnsmasq-base xvfb xdotool >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY --from=go-build /out/fakehost /usr/local/bin/fakehost
COPY internal/control/web /srv/runtime
COPY internal/protocol/wire/schema.json /srv/schema.json
COPY protocol/vectors/wire/workspace-v2.json /srv/workspace-v2.json
COPY --from=dash-build /src/web/dashboard/dist /srv/dashboard
COPY web/tests-runtime/fakecp /srv/fakecp
ENTRYPOINT []
