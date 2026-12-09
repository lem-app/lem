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

# node:26-bookworm-slim, the same digest as docker/go.Dockerfile.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS deps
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
# The admin dashboard (ADR-0012 §4) is its own bundle, dist-admin;
# check-admin-bundle proves the user dashboard's dist carries none of it.
# check-rules: CLAUDE.md's dashboard rules (no hand-written CSS, a reason on
# any disabled `any` or `!` rule, tsc -b only, no external origin in dist),
# each first shown to fail on a planted tree.
CMD ["sh", "-c", "set -e; pnpm exec tsc -b --noEmit; pnpm exec eslint .; pnpm exec prettier --check .; pnpm exec vitest run; pnpm exec vite build; pnpm exec vite build --config vite.admin.config.ts; node scripts/check-admin-bundle.mjs; node scripts/check-rules.mjs --self-test; node scripts/check-rules.mjs"]

# The built dashboard (dist) and admin dashboard (dist-admin), for the
# runtime test harness (web/tests-runtime) and the release images.
FROM check AS build
ARG LEM_DASHBOARD_MINIFY=1
RUN LEM_DASHBOARD_MINIFY=$LEM_DASHBOARD_MINIFY pnpm exec vite build \
 && LEM_DASHBOARD_MINIFY=$LEM_DASHBOARD_MINIFY pnpm exec vite build --config vite.admin.config.ts
