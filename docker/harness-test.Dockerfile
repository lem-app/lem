# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The image scripts/harness-test.sh runs the harness scripts' own tests in
# (scripts/test/harness-test.sh): the deletion guards (output directories,
# --stale) and the fail-closed Docker listings, against a fake `docker` and
# `git`, as an unprivileged user, with no network and no Docker socket. The
# tests plant dangerous values (HOME, /, a symlink to HOME) on purpose: they
# never run on the host.
#
# Build context: the repository root, narrowed to scripts/ by
# docker/harness-test.Dockerfile.dockerignore.

# debian:bookworm-slim, the digest e2e/images/Dockerfile pins: bash,
# coreutils (realpath, sha256sum), util-linux (flock), awk, grep, sed; and
# git, for scripts/check-license-headers.sh's and scripts/ci-paths.sh's
# scratch repositories (everything else gets the fake git first on PATH);
# jq, for the deploy scripts' tests (scripts/test/staging-test.sh).
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
 && apt-get install -y --no-install-recommends git jq \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home --home-dir /home/t t \
 && install -d -o 10001 -g 10001 /work /work/repo /work/repo/.git /work/repo/.claude
COPY --chown=10001:10001 scripts /work/repo/scripts
# The workflows' guards: the reused suites behave the same on a pull request
# as on main (section 16); every gate.yml event runs the whole gate (17).
COPY --chown=10001:10001 .github/workflows /work/repo/.github/workflows
# What carries LEM_RETRIED_PASS into the browser suites' runners and reads
# it there: the compose files, the Playwright configs, the two
# retry-reporter.ts copies (section 28). Outside the repository's tree,
# which other sections plant.
COPY --chown=10001:10001 web/tests-runtime/compose.yaml /work/carriers/web/tests-runtime/compose.yaml
COPY --chown=10001:10001 web/tests-runtime/tests/playwright.config.ts /work/carriers/web/tests-runtime/tests/playwright.config.ts
COPY --chown=10001:10001 web/tests-runtime/tests/lib/retry-reporter.ts /work/carriers/web/tests-runtime/tests/lib/retry-reporter.ts
COPY --chown=10001:10001 e2e/compose.yaml /work/carriers/e2e/compose.yaml
COPY --chown=10001:10001 e2e/tests/playwright.config.ts /work/carriers/e2e/tests/playwright.config.ts
COPY --chown=10001:10001 e2e/tests/lib/retry-reporter.ts /work/carriers/e2e/tests/lib/retry-reporter.ts
# lem_rotate_coturn_log (deploy/bin/lem-common.sh): the coturn log's size bound.
COPY --chown=10001:10001 deploy/bin /work/repo/deploy/bin
# The dashboard's test-only pattern, which section 13 compares with
# scripts/ci-paths.sh's.
COPY --chown=10001:10001 web/dashboard/scripts/check-rules.mjs /work/repo/web/dashboard/scripts/check-rules.mjs
# The host guard hook's wiring (scripts/hooks/host-guard.sh).
COPY --chown=10001:10001 .claude/settings.json /work/repo/.claude/settings.json
# The test Dockerfiles and what their dependency stages copy, for the
# dependency images' hash and trust (section 29). Outside the repository's tree.
COPY --chown=10001:10001 docker/go.Dockerfile docker/go.Dockerfile.dockerignore /work/deps/docker/
COPY --chown=10001:10001 web/tests-runtime/images/Dockerfile web/tests-runtime/images/Dockerfile.dockerignore /work/deps/web/tests-runtime/images/
COPY --chown=10001:10001 e2e/images/Dockerfile e2e/images/Dockerfile.dockerignore /work/deps/e2e/images/
COPY --chown=10001:10001 go.mod go.sum /work/deps/
COPY --chown=10001:10001 web/dashboard/package.json web/dashboard/pnpm-lock.yaml /work/deps/web/dashboard/
COPY --chown=10001:10001 web/tests-runtime/tests/package.json web/tests-runtime/tests/pnpm-lock.yaml /work/deps/web/tests-runtime/tests/
COPY --chown=10001:10001 e2e/tests/package.json e2e/tests/pnpm-lock.yaml /work/deps/e2e/tests/
COPY --chown=10001:10001 deploy/pins.env /work/deps/deploy/pins.env
USER 10001:10001
ENV HOME=/home/t LEM_HARNESS_TEST_CONTAINER=1
WORKDIR /work/repo
CMD ["bash", "scripts/test/harness-test.sh"]
