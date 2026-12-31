# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The lem-control image BUILT FROM SOURCE: the documented fallback. The
# production path is deploy/control/Dockerfile.release, the signed
# release's own tarball, verified (`lem-build-image --release`); this one
# is not the signed artifact. The same layout: the binary, the
# dashboard build, the admin pages' build and the
# resource-frame runtime, as an unprivileged user,
# with no configuration, no key and no secret. The configuration, the
# secrets and the data directory are mounted at run time
# (deploy/control/compose.yaml).
#
# Built from a tagged commit with deploy/bin/lem-build-image (docker buildx
# build, in containers), never on the production instance. Build context:
# the repository root, narrowed by Dockerfile.dockerignore beside this file.
# The base images come from deploy/pins.env (passed as build arguments):
#
#   docker buildx build --file deploy/control/Dockerfile \
#     --build-arg GO_IMAGE=... --build-arg NODE_IMAGE=... --build-arg DEBIAN_IMAGE=... \
#     --build-arg LEM_VERSION=v0.1.0 --build-arg LEM_COMMIT=$(git rev-parse HEAD) .

ARG GO_IMAGE
ARG NODE_IMAGE
ARG DEBIAN_IMAGE

# The image is for the target platform (lem-build-image: linux/amd64, the
# instances'); every RUN is in a stage on the build machine's own platform
# (Go cross-compiles), and the image itself runs nothing while it is built,
# so an arm64 workstation needs no emulation.

# `lem-control version` prints "unknown": the version and commit are the
# image's labels (the signed release's image keeps its manifest beside the
# binary, where lem-control reads its version: Dockerfile.release).
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS go-build
ARG TARGETARCH
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY cmd ./cmd
COPY internal ./internal
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build \
    GOARCH="$TARGETARCH" go build -trimpath -buildvcs=false -ldflags "-s -w" -o /out/lem-control ./cmd/lem-control \
 && install -d -o 10001 -g 10001 -m 0700 /data/var/lib/lem-control

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS dashboard
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web
COPY web/package.json web/pnpm-workspace.yaml web/pnpm-lock.yaml ./
COPY web/dashboard/package.json ./dashboard/
COPY web/design-system/package.json ./design-system/
RUN pnpm install --frozen-lockfile --silent --filter lem-dashboard...
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY protocol ./protocol
COPY web/design-system ./web/design-system
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard
# The dashboard (dist/), then the admin pages (dist-admin/): two
# builds, two directories; the public origin never serves the second.
RUN pnpm exec vite build && pnpm exec vite build --config vite.admin.config.ts

# The public roots, for the sign-in providers' TLS (accounts.google.com,
# github.com): the slim image has none.
FROM --platform=$BUILDPLATFORM ${DEBIAN_IMAGE} AS certs
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates >/dev/null \
 && rm -rf /var/lib/apt/lists/*

FROM ${DEBIAN_IMAGE}
ARG LEM_VERSION=dev
ARG LEM_COMMIT=unknown
LABEL org.opencontainers.image.title="lem-control" \
      org.opencontainers.image.version="${LEM_VERSION}" \
      org.opencontainers.image.revision="${LEM_COMMIT}" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.source="https://github.com/lem-app/lem" \
      org.lem.release.signed="no: built from source" \
      org.lem.control.engine-release-file="yes"
COPY --from=certs /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=go-build /out/lem-control /usr/local/bin/lem-control
COPY internal/control/web /usr/share/lem-control/runtime
COPY --from=dashboard /src/web/dashboard/dist /usr/share/lem-control/dashboard
COPY --from=dashboard /src/web/dashboard/dist-admin /usr/share/lem-control/admin
COPY LICENSE THIRD_PARTY_NOTICES.md /usr/share/doc/lem-control/
# The data directory is a mount; it exists in the image only so that an
# unconfigured run fails on the missing configuration, not on the path.
COPY --from=go-build /data/ /
USER 10001:10001
ENV LEM_CONFIG=/etc/lem-control/control.json
STOPSIGNAL SIGTERM
CMD ["lem-control"]
