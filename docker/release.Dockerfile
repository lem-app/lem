# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Every base image is pinned by digest, so the maintainer's build and CI's
# (release-check.yml) run the same toolchain, git and GNU tar. Built by
# scripts/release-build.sh.

# The digest docker/go.Dockerfile pins.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS src
ARG LEM_VERSION
ARG LEM_COMMIT
ENV GOTOOLCHAIN=local GOFLAGS=-mod=mod LC_ALL=C TZ=UTC
COPY repo.bundle /in/repo.bundle
# git archive inside the pinned image: its output has changed between git
# versions.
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

# Their reproducibility is informational until proven.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS dashboard
RUN npm install -g --silent pnpm@10.34.9
COPY --from=src /w/src /w/src
WORKDIR /w/src/web/dashboard
RUN pnpm install --frozen-lockfile --silent --filter lem-dashboard... && pnpm exec vite build && pnpm exec vite build --config vite.admin.config.ts

FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS package
ARG LEM_VERSION
ARG LEM_COMMIT
RUN : >/etc/lem-release-builder
ENV LEM_RELEASE_CONTAINER=1 LEM_BUILD_TAGS=
COPY --from=src /w /w
COPY --from=dashboard /w/src/web/dashboard/dist /w/dashboard
COPY --from=dashboard /w/src/web/dashboard/dist-admin /w/admin
RUN --network=none set -e; mkdir /out; \
    bash /w/src/scripts/release/package.sh /w/src /out "$LEM_VERSION" "$LEM_COMMIT" \
      "$(cat /w/date)" "$(cat /w/epoch)" /w/dashboard /w/admin

FROM scratch
COPY --from=package /out/ /
