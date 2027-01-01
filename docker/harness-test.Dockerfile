# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The tests plant dangerous values (HOME, /, a symlink to HOME) on purpose:
# they never run on the host.

# scripts/check-lost-status.sh builds and runs this stage alone.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS lost-status-build
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=readonly
WORKDIR /src
COPY scripts/lost-status/go.mod scripts/lost-status/go.sum ./
RUN go mod download && go mod verify
COPY scripts/lost-status ./
RUN go vet . && go build -trimpath -o /lost-status .

FROM scratch AS lost-status
COPY --from=lost-status-build /lost-status /lost-status
USER 10001:10001
ENTRYPOINT ["/lost-status"]

# The version CI's runners and the hosts have, Ubuntu 24.04's. Debian 12's 1.6
# takes ten times as long to start, and the sections start it thousands of times.
FROM ghcr.io/jqlang/jq:1.7.1@sha256:096b83865ad59b5b02841f103f83f45c51318394331bf1995e187ea3be937432 AS jq

# The digest e2e/images/Dockerfile pins.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home --home-dir /home/t t \
 && install -d -o 10001 -g 10001 /work /work/repo /work/repo/.git /work/repo/.claude
COPY --chown=10001:10001 scripts /work/repo/scripts
COPY --chown=10001:10001 .github/workflows /work/repo/.github/workflows
# Outside the repository's tree, which other sections plant.
COPY --chown=10001:10001 web/tests-runtime/compose.yaml /work/carriers/web/tests-runtime/compose.yaml
COPY --chown=10001:10001 web/tests-runtime/tests/playwright.config.ts /work/carriers/web/tests-runtime/tests/playwright.config.ts
COPY --chown=10001:10001 web/tests-runtime/tests/lib/retry-reporter.ts /work/carriers/web/tests-runtime/tests/lib/retry-reporter.ts
COPY --chown=10001:10001 deploy/test/world.yaml deploy/test/peers.yaml /work/carriers/deploy/test/
COPY --chown=10001:10001 docker/agents /work/carriers/docker/agents
COPY --chown=10001:10001 e2e/compose.yaml /work/carriers/e2e/compose.yaml
COPY --chown=10001:10001 e2e/tests/playwright.config.ts /work/carriers/e2e/tests/playwright.config.ts
COPY --chown=10001:10001 e2e/tests/lib/retry-reporter.ts /work/carriers/e2e/tests/lib/retry-reporter.ts
# What E2E_FULL enlarges, read as text (scripts/test/harness/48-main-only.sh).
COPY --chown=10001:10001 e2e /work/e2e-src
COPY --chown=10001:10001 deploy/bin /work/repo/deploy/bin
COPY --chown=10001:10001 deploy/control/control.json.template /work/repo/deploy/control/
COPY --chown=10001:10001 deploy/control/issuers /work/repo/deploy/control/issuers
COPY --chown=10001:10001 web/dashboard/scripts/check-rules.mjs /work/repo/web/dashboard/scripts/check-rules.mjs
COPY --chown=10001:10001 web/dashboard/faults /work/repo/web/dashboard/faults
# What installer-plant.sh changes (scripts/test/harness/70-installer-plants.sh).
COPY --chown=10001:10001 install.sh /work/plants/
COPY --chown=10001:10001 internal/install/*.go /work/plants/internal/install/
COPY --chown=10001:10001 internal/units/lem-engine.service /work/plants/internal/units/
COPY --chown=10001:10001 e2e/installer/entry.sh /work/plants/e2e/installer/
COPY --chown=10001:10001 .claude/settings.json /work/repo/.claude/settings.json
# Outside the repository's tree.
COPY --chown=10001:10001 docker/go.Dockerfile docker/go.Dockerfile.dockerignore /work/deps/docker/
COPY --chown=10001:10001 docker/harness-test.Dockerfile.dockerignore docker/installer-test.Dockerfile.dockerignore docker/release-test.Dockerfile.dockerignore /work/deps/docker/
COPY --chown=10001:10001 deploy/control/Dockerfile.dockerignore /work/deps/deploy/control/
COPY --chown=10001:10001 deploy/test/Dockerfile.dockerignore deploy/test/release.Dockerfile.dockerignore /work/deps/deploy/test/
COPY --chown=10001:10001 web/tests-runtime/images/Dockerfile web/tests-runtime/images/Dockerfile.dockerignore /work/deps/web/tests-runtime/images/
COPY --chown=10001:10001 e2e/images/Dockerfile e2e/images/Dockerfile.dockerignore /work/deps/e2e/images/
COPY --chown=10001:10001 go.mod go.sum /work/deps/
COPY --chown=10001:10001 web/package.json web/pnpm-workspace.yaml web/pnpm-lock.yaml /work/deps/web/
COPY --chown=10001:10001 web/dashboard/package.json /work/deps/web/dashboard/
COPY --chown=10001:10001 web/design-system/package.json /work/deps/web/design-system/
COPY --chown=10001:10001 web/tests-runtime/tests/package.json web/tests-runtime/tests/pnpm-lock.yaml /work/deps/web/tests-runtime/tests/
COPY --chown=10001:10001 e2e/tests/package.json e2e/tests/pnpm-lock.yaml /work/deps/e2e/tests/
COPY --chown=10001:10001 deploy/pins.env /work/deps/deploy/pins.env
COPY --chown=10001:10001 deploy/coturn/build-turnserver.sh deploy/coturn/bandwidth-counters.patch /work/deps/deploy/coturn/
# What is copied above, before a section plants more (scripts/test/harness/79-harness-asked.sh).
RUN find /work -type f >/copied
COPY --from=jq /jq /usr/bin/jq
COPY --from=lost-status /lost-status /usr/local/bin/lost-status
USER 10001:10001
ENV HOME=/home/t LEM_HARNESS_TEST_CONTAINER=1
WORKDIR /work/repo
CMD ["bash", "scripts/test/harness-test.sh"]
