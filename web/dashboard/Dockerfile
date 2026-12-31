# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Build-and-check image for the dashboard (web/dashboard) and the design system
# (web/design-system). Build context: the repository root, narrowed by
# Dockerfile.dockerignore beside this file: the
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

# node:26-bookworm-slim, the same digest as docker/go.Dockerfile.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS deps
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web
COPY web/package.json web/pnpm-workspace.yaml web/pnpm-lock.yaml ./
COPY web/dashboard/package.json ./dashboard/
COPY web/design-system/package.json ./design-system/
COPY web/design-system/catalog/package.json ./design-system/catalog/
RUN pnpm install --frozen-lockfile --silent

# The sources over the installed packages: a source change re-runs only the
# COPYs below, never the install.
FROM deps AS src
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/cp/auth/outcome.go ./internal/cp/auth/outcome.go
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY protocol ./protocol
COPY web/design-system ./web/design-system
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard

# The built dashboard (dist) and admin dashboard (dist-admin), for the
# runtime test harness (web/tests-runtime) and the release images
# (--target build). Not built for the check: the check builds both itself.
FROM src AS build
RUN pnpm exec vite build && pnpm exec vite build --config vite.admin.config.ts

# The check, the last stage, so a plain `docker build` (no --target) makes
# this image and skips the build stage above. scripts/check.sh: tsc -b,
# eslint, prettier, vitest and the builds at once, then the admin-bundle
# check (the admin dashboard is its own bundle, dist-admin:
# the user dashboard's dist carries none of it) and check-rules (the
# dashboard rules: no hand-written CSS, a reason on any disabled `any` or `!`
# rule, tsc -b only, no external origin in dist; each first shown to fail on
# a planted tree). `--quick FILE...` is scripts/dev.sh's inner loop.
FROM src AS check
CMD ["sh", "scripts/check.sh"]
