# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The production lem-control image (ADR-0006 R-1; ADR-0005 §4.1's
# ghcr.io/lem-app/lem-control:V until that is published): the binary, the
# dashboard build and the resource-frame runtime, as an unprivileged user,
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

# `lem-control version` is ADR-0005 §11's, not built yet: the version and
# commit are the image's labels for now.
FROM ${GO_IMAGE} AS go-build
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY cmd ./cmd
COPY internal ./internal
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build \
    go build -trimpath -buildvcs=false -ldflags "-s -w" -o /out/lem-control ./cmd/lem-control

FROM ${NODE_IMAGE} AS dashboard
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web/dashboard
COPY web/dashboard/package.json web/dashboard/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY protocol ./protocol
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard
RUN pnpm exec vite build

FROM ${DEBIAN_IMAGE}
ARG LEM_VERSION=dev
ARG LEM_COMMIT=unknown
LABEL org.opencontainers.image.title="lem-control" \
      org.opencontainers.image.version="${LEM_VERSION}" \
      org.opencontainers.image.revision="${LEM_COMMIT}" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.source="https://github.com/lem-app/lem"
# The public roots, for the sign-in providers' TLS (accounts.google.com,
# github.com): the slim image has none.
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY --from=go-build /out/lem-control /usr/local/bin/lem-control
COPY internal/control/web /usr/share/lem-control/runtime
COPY --from=dashboard /src/web/dashboard/dist /usr/share/lem-control/dashboard
COPY LICENSE THIRD_PARTY_NOTICES.md /usr/share/doc/lem-control/
# The data directory is a mount; it exists in the image only so that an
# unconfigured run fails on the missing configuration, not on the path.
RUN install -d -o 10001 -g 10001 -m 0700 /var/lib/lem-control
USER 10001:10001
ENV LEM_CONFIG=/etc/lem-control/control.json
STOPSIGNAL SIGTERM
CMD ["lem-control"]
