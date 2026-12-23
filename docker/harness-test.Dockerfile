# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The tests plant dangerous values (HOME, /, a symlink to HOME) on purpose:
# they never run on the host.

# The digest e2e/images/Dockerfile pins.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
 && apt-get install -y --no-install-recommends git jq \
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
COPY --chown=10001:10001 web/dashboard/scripts/check-rules.mjs /work/repo/web/dashboard/scripts/check-rules.mjs
# What installer-plant.sh changes (scripts/test/harness/70-installer-plants.sh).
COPY --chown=10001:10001 install.sh /work/plants/
COPY --chown=10001:10001 internal/install/*.go /work/plants/internal/install/
COPY --chown=10001:10001 internal/units/lem-engine.service /work/plants/internal/units/
COPY --chown=10001:10001 e2e/installer/entry.sh /work/plants/e2e/installer/
COPY --chown=10001:10001 .claude/settings.json /work/repo/.claude/settings.json
# Outside the repository's tree.
COPY --chown=10001:10001 docker/go.Dockerfile docker/go.Dockerfile.dockerignore /work/deps/docker/
COPY --chown=10001:10001 web/tests-runtime/images/Dockerfile web/tests-runtime/images/Dockerfile.dockerignore /work/deps/web/tests-runtime/images/
COPY --chown=10001:10001 e2e/images/Dockerfile e2e/images/Dockerfile.dockerignore /work/deps/e2e/images/
COPY --chown=10001:10001 go.mod go.sum /work/deps/
COPY --chown=10001:10001 web/dashboard/package.json web/dashboard/pnpm-lock.yaml /work/deps/web/dashboard/
COPY --chown=10001:10001 web/tests-runtime/tests/package.json web/tests-runtime/tests/pnpm-lock.yaml /work/deps/web/tests-runtime/tests/
COPY --chown=10001:10001 e2e/tests/package.json e2e/tests/pnpm-lock.yaml /work/deps/e2e/tests/
COPY --chown=10001:10001 deploy/pins.env /work/deps/deploy/pins.env
# The limit that scripts/test/harness/49-lock-lane.sh deals the journeys by.
COPY --chown=10001:10001 internal/cp/enroll/enroll.go /work/deps/internal/cp/enroll/enroll.go
USER 10001:10001
ENV HOME=/home/t LEM_HARNESS_TEST_CONTAINER=1
WORKDIR /work/repo
CMD ["bash", "scripts/test/harness-test.sh"]
