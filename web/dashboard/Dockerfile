# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Build-and-check image for the dashboard (web/dashboard). Build context: the
# repository root, narrowed by Dockerfile.dockerignore beside this file: the
# dashboard imports internal/control/web's protocol modules and
# internal/protocol/wire/schema.json, and its tests read protocol/ vectors.
#
#   id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)"
#   docker run --rm --network none "$id"      # every check
#
# Run by the ID just built, not the tag: another checkout's build may move
# the tag meanwhile. The label lets the harness scripts remove what a
# rebuild leaves dangling (scripts/lib/build.sh, scripts/e2e-clean.sh).
#
# The network is used only while the image is built (pnpm install).

# node:24-bookworm-slim, the same digest as docker/go.Dockerfile.
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS deps
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web/dashboard
COPY web/dashboard/package.json web/dashboard/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

FROM deps AS check
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY protocol ./protocol
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard
CMD ["sh", "-c", "set -e; pnpm exec tsc -b --noEmit; pnpm exec eslint .; pnpm exec prettier --check .; pnpm exec vitest run; pnpm exec vite build"]

# The built dashboard, for the runtime test harness (web/tests-runtime).
FROM check AS build
ARG LEM_DASHBOARD_MINIFY=1
RUN LEM_DASHBOARD_MINIFY=$LEM_DASHBOARD_MINIFY pnpm exec vite build
