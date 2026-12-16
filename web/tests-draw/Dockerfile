# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem

# The row renderer's tests and bench (internal/control/web/draw*.js) in
# Chromium, WebKit and Firefox: scripts/draw-box.sh builds and runs it.
# Network only while it builds.

# Same pins as web/tests-runtime/images/Dockerfile.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS go-deps
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify

FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS corpus
COPY web/tests-draw/gen.mjs /gen.mjs
RUN node /gen.mjs /corpus

# The frames the machine would send for that output, made by the engine's
# own screen package.
FROM go-deps AS record
COPY internal ./internal
COPY web/tests-draw/record ./web/tests-draw/record
COPY --from=corpus /corpus /corpus
RUN go run ./web/tests-draw/record /corpus/manifest.json /corpus /rec \
 && go run ./web/tests-draw/record internal/vtfidelity/testdata/corpus/corpus.json internal/vtfidelity/testdata/corpus /rec \
 && mkdir -p /fidelity && cp internal/vtfidelity/testdata/corpus/*.rec internal/vtfidelity/testdata/corpus/corpus.json /fidelity/

FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe AS playwright-deps
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends libnss3-tools >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --silent pnpm@10.34.9
WORKDIR /rt/tests
COPY web/tests-runtime/tests/package.json web/tests-runtime/tests/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

FROM playwright-deps AS box
COPY --from=corpus /corpus /d/corpus
COPY --from=record /rec /d/rec
COPY --from=record /fidelity /d/fidelity
COPY protocol/vectors/rows-v1.json protocol/vectors/rows-history-v1.json /lem/protocol/vectors/
COPY protocol/vectors/wire/terminal-frames-copy.json /lem/protocol/vectors/wire/
COPY internal/control/web /lem/internal/control/web
COPY web/tests-draw /d/src
RUN ln -s /rt/tests/node_modules /d/src/node_modules
WORKDIR /d/src
CMD ["node", "run.mjs", "test"]
