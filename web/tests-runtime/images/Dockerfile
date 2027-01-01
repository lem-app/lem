# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem

# Same pins as docker/go.Dockerfile and e2e/images/Dockerfile.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS go-deps
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
# The standard library and the modules that take longest to compile: where the
# builds' cache below starts from.
RUN go build -trimpath std github.com/pion/webrtc/v4 github.com/tetratelabs/wazero

FROM go-deps AS go-build
COPY internal ./internal
COPY web/tests-runtime/fakehost ./web/tests-runtime/fakehost
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    go build -trimpath -o /out/fakehost ./web/tests-runtime/fakehost

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS fakehost
COPY --from=go-build /out/fakehost /usr/local/bin/fakehost
USER 10001:10001
CMD ["fakehost"]

FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS dash-deps
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web
COPY web/package.json web/pnpm-workspace.yaml web/pnpm-lock.yaml ./
COPY web/dashboard/package.json ./dashboard/
COPY web/design-system/package.json ./design-system/
RUN pnpm install --frozen-lockfile --silent --filter lem-dashboard...

FROM dash-deps AS dash-build
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY web/design-system ./web/design-system
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard
RUN pnpm exec vite build

# The dashboard's store of Lock alone, and what writes a pass, for lock-store.spec.ts.
FROM dash-deps AS lock-store
COPY internal/control/web/lem-protocol.js /src/internal/control/web/
WORKDIR /src/web/dashboard
COPY web/dashboard/src/lock ./src/lock
RUN echo "export * from './store'; export { signedStatement } from './passkey'; export { encodePass } from './statements';" > src/lock/for-spec.ts
RUN node --input-type=module -e "import { build } from 'vite'; await build({ configFile: false, logLevel: 'warn', \
  resolve: { alias: { '@lem/runtime': '/src/internal/control/web' } }, \
  build: { outDir: '/out', minify: false, lib: { entry: 'src/lock/for-spec.ts', formats: ['es'], fileName: () => 'store.js' } } })"

FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS fakecp
COPY internal/control/web /srv/runtime
COPY internal/protocol/wire/schema.json /srv/schema.json
COPY protocol/vectors/wire/workspace-v2.json protocol/vectors/return-to-v1.json /srv/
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

FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe AS playwright-deps
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends libnss3-tools >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --silent pnpm@10.34.9
WORKDIR /rt/tests
COPY web/tests-runtime/tests/package.json web/tests-runtime/tests/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

FROM playwright-deps AS playwright
# WebKit draws with Mesa's software GL, which splits each frame over a thread a
# core, up to 32. With four it draws the same for about half the cores' time;
# with two a long conversation is too slow for its tests.
ENV LP_NUM_THREADS=4
COPY internal/control/web/lem-label.js internal/control/web/lem-protocol.js /rt/runtime/
COPY --from=lock-store /out/store.js /rt/lock-store.js
COPY web/tests-runtime/config/playwright-entry.sh /usr/local/bin/playwright-entry.sh
# Before the specs are copied, so a change to a spec alone does not run the
# retry guard's test and the quarantine's again.
COPY web/tests-runtime/tests/lib ./lib
COPY web/tests-runtime/tests/meta ./meta
RUN sh meta/run.sh & retry=$! && { node --test meta/held.test.mjs >/tmp/held 2>&1 || { cat /tmp/held; echo "held.test.mjs failed:"; grep '✖' /tmp/held | sort -u; exit 1; }; } && wait "$retry"
COPY web/tests-runtime/tests ./
COPY quarantine.json ./
RUN pnpm exec tsc --noEmit -p . && node --test meta/deal.test.mjs
ENTRYPOINT ["playwright-entry.sh"]
CMD ["pnpm", "exec", "playwright", "test"]

# The entry scripts last: a change to them rebuilds nothing else.
FROM playwright AS box
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends dnsmasq-base >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY --from=go-build /out/fakehost /usr/local/bin/fakehost
COPY internal/control/web /srv/runtime
COPY internal/protocol/wire/schema.json /srv/schema.json
COPY protocol/vectors/wire/workspace-v2.json protocol/vectors/return-to-v1.json /srv/
COPY --from=dash-build /src/web/dashboard/dist /srv/dashboard
COPY web/tests-runtime/fakecp /srv/fakecp
COPY web/tests-runtime/config/box-entry.sh web/tests-runtime/config/preview-entry.sh /usr/local/bin/
ENTRYPOINT []

# xdotool: real X input, beside Playwright's injected input.
FROM playwright AS panes-measure
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends dnsmasq-base xvfb xdotool >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY --from=go-build /out/fakehost /usr/local/bin/fakehost
COPY internal/control/web /srv/runtime
COPY internal/protocol/wire/schema.json /srv/schema.json
COPY protocol/vectors/wire/workspace-v2.json protocol/vectors/return-to-v1.json /srv/
COPY --from=dash-build /src/web/dashboard/dist /srv/dashboard
COPY web/tests-runtime/fakecp /srv/fakecp
ENTRYPOINT []
