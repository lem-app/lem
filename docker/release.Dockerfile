# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The pinned release builder (ADR-0005 §4.3, §5.4). scripts/release-build.sh
# builds it with a build context holding only repo.bundle (a `git bundle` of
# the commit) and exports the assets with --output type=local; no image is
# kept. Every base image is pinned by digest, so the maintainer's build and
# CI's (release-check.yml) run the same toolchain, git and GNU tar.
#
# The network is used only by the steps that download (go mod download,
# pnpm install); packaging runs with --network=none from the vendored tree.
#
#   docker buildx build --builder lem --build-arg LEM_VERSION=X.Y.Z \
#     --build-arg LEM_COMMIT=<sha> --output type=local,dest=DIR \
#     --file docker/release.Dockerfile CONTEXT

# golang:1.25-bookworm, the digest docker/go.Dockerfile pins: Go, git, GNU
# tar and gzip.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS src
ARG LEM_VERSION
ARG LEM_COMMIT
ENV GOTOOLCHAIN=local GOFLAGS=-mod=mod LC_ALL=C TZ=UTC
COPY repo.bundle /in/repo.bundle
# git archive inside the pinned image: its output has changed between git
# versions (ADR-0005 §4.3).
RUN set -e; \
    case "$LEM_COMMIT" in [0-9a-f]*) ;; *) echo "LEM_COMMIT is required" >&2; exit 1 ;; esac; \
    git clone --quiet --no-checkout /in/repo.bundle /w/repo; \
    test "$(git -C /w/repo rev-parse "$LEM_COMMIT^{commit}")" = "$LEM_COMMIT"; \
    mkdir -p /w/src; \
    git -C /w/repo archive --format=tar "$LEM_COMMIT" | tar -x -C /w/src; \
    git -C /w/repo log -1 --format=%ct "$LEM_COMMIT" >/w/epoch; \
    git -C /w/repo log -1 --format=%cd --date=format-local:%Y-%m-%d "$LEM_COMMIT" >/w/date; \
    rm -rf /w/repo
WORKDIR /w/src
RUN go mod download && go mod verify && go mod vendor

# The dashboard, as web/dashboard/Dockerfile builds it (its reproducibility
# is informational until proven, ADR-0005 §13).
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS dashboard
RUN npm install -g --silent pnpm@10.34.9
COPY --from=src /w/src /w/src
WORKDIR /w/src/web/dashboard
RUN pnpm install --frozen-lockfile --silent && pnpm exec vite build

FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS package
ARG LEM_VERSION
ARG LEM_COMMIT
RUN : >/etc/lem-release-builder
ENV LEM_RELEASE_CONTAINER=1 LEM_BUILD_TAGS=
COPY --from=src /w /w
COPY --from=dashboard /w/src/web/dashboard/dist /w/dashboard
RUN --network=none set -e; mkdir /out; \
    bash /w/src/scripts/release/package.sh /w/src /out "$LEM_VERSION" "$LEM_COMMIT" \
      "$(cat /w/date)" "$(cat /w/epoch)" /w/dashboard

FROM scratch
COPY --from=package /out/ /
