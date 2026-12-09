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
# coreutils (realpath, sha256sum), util-linux (flock), awk, grep, sed.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
# git: scripts/ci-paths.sh's rename cases run a real `git diff` in a
# scratch repository (every other test keeps the fake `git` first on PATH).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
RUN useradd --uid 10001 --create-home --home-dir /home/t t \
 && install -d -o 10001 -g 10001 /work /work/repo /work/repo/.git
COPY --chown=10001:10001 scripts /work/repo/scripts
# lem_rotate_coturn_log (deploy/bin/lem-common.sh): the coturn log's size bound.
COPY --chown=10001:10001 deploy/bin /work/repo/deploy/bin
USER 10001:10001
ENV HOME=/home/t LEM_HARNESS_TEST_CONTAINER=1
WORKDIR /work/repo
CMD ["bash", "scripts/test/harness-test.sh"]
