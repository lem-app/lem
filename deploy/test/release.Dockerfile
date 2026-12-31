# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The bundle test's signed TEST release (scripts/bundle-test.sh, "the
# release image"). The real pipeline,
# scripts/release/package.sh, run on a ceremony tree: this tree with a
# THROWAWAY key, generated here, pinned in place of the production release
# key (internal/release/keys_production.go and install.sh, by
# scripts/release/pin-key.sh, as scripts/test/release-test.sh does), committed
# and tagged v0.1.0 in a git repository of its own, then signed with that
# key by the documented minisign commands. Never the production key; the
# throwaway keys' secret halves never leave this stage. One deviation: a
# release ships lem-control for amd64 only; on a build host of another
# architecture (an arm64 workstation) the control-plane tarball is built
# for that host instead (package.sh's section 6, edited in the copy it
# builds from), so the test's CP can run it, and the ceremony tree's
# lem-release admits that tarball in a release's closed set (closedSet's
# one lem-control line, edited before the tree is committed, since
# Dockerfile.release builds the verifier from the tree; otherwise verify
# refuses the release: "the manifest lists a file a release does not
# have"). On amd64 (CI) nothing changes.
#
# Exported with --output type=local (no image is kept):
#   src/        the ceremony tree, a git repository at the release's commit
#               (what an operator's clean checkout of the tag is)
#   good/       the signed release: lem-release.txt and .minisig, install.sh
#               and .minisig, the engine, source and control-plane tarballs
#   other-key/  lem-release.txt.minisig and install.sh.minisig made by a
#               second throwaway key (a release signed by another key)
#
# Build context: the repository root, narrowed by the .dockerignore beside
# this file. The network is used only while it builds (go mod, pnpm).

ARG GO_IMAGE
ARG NODE_IMAGE

# The dashboard, as deploy/control/Dockerfile builds it (the same steps, so
# the builder's cache serves both).
FROM ${NODE_IMAGE} AS dashboard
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
RUN pnpm exec vite build && pnpm exec vite build --config vite.admin.config.ts

FROM ${GO_IMAGE} AS release
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends minisign >/dev/null \
 && rm -rf /var/lib/apt/lists/* && : >/etc/lem-release-builder
ENV GOTOOLCHAIN=local LEM_RELEASE_CONTAINER=1 CGO_ENABLED=0 LC_ALL=C TZ=UTC
WORKDIR /w/src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY . ./
COPY --from=dashboard /src/web/dashboard/dist /w/dashboard
COPY --from=dashboard /src/web/dashboard/dist-admin /w/admin
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build set -eu; \
    mkdir -p /k /out/good /out/other-key; \
    minisign -G -W -p /k/test.pub -s /k/test.key >/dev/null; \
    minisign -G -W -p /k/other.pub -s /k/other.key >/dev/null; \
    key="$(sed -n 2p /k/test.pub)"; \
    bash scripts/release/pin-key.sh tree . "$key"; \
    grep -qF "\"$key\"" internal/release/keys_production.go; \
    grep -qF "release_key='$key'" install.sh; \
    host="$(go env GOHOSTARCH)"; \
    if [ "$host" != amd64 ]; then \
      sed -i 's/^\(\t*"lem-control_" + v + "_linux_\)amd64\(\.tar\.gz": *true,\)$/\1'"$host"'\2/' internal/release/cmd/lem-release/main.go; \
      [ "$(grep -c '"lem-control_" + v + "_linux_'"$host"'\.tar\.gz": *true,$' internal/release/cmd/lem-release/main.go)" = 1 ]; \
    fi; \
    git init -q -b main . && printf '/vendor/\n' >>.git/info/exclude; \
    git add -A; \
    GIT_AUTHOR_DATE=2025-11-29T00:00:00Z GIT_COMMITTER_DATE=2025-11-29T00:00:00Z \
      git -c user.name=bundle -c user.email=bundle@lem.test commit -q -m "bundle test: ceremony tree (throwaway key)"; \
    git -c user.name=bundle -c user.email=bundle@lem.test tag -a v0.1.0 -m "Lem 0.1.0 (bundle test)"; \
    commit="$(git rev-parse HEAD)"; epoch="$(git log -1 --format=%ct)"; \
    mkdir /w/pkg; git archive --format=tar HEAD | tar -x -C /w/pkg; \
    (cd /w/pkg && go mod vendor); \
    if [ "$host" != amd64 ]; then \
      sed -i '/^if \[ -n "\$DASH" \]; then$/,/^fi$/ s/amd64/'"$host"'/g' /w/pkg/scripts/release/package.sh; \
      grep -q "lem-control_\${V}_linux_$host.tar.gz" /w/pkg/scripts/release/package.sh; \
    fi; \
    GOFLAGS=-mod=vendor GOPROXY=off bash /w/pkg/scripts/release/package.sh /w/pkg /out/good 0.1.0 "$commit" 2025-11-29 "$epoch" /w/dashboard /w/admin >/w/package.log 2>&1 \
      || { cat /w/package.log >&2; exit 1; }; \
    rm -f /out/good/SHA256SUMS; \
    minisign -S -s /k/test.key -m /out/good/lem-release.txt -t "$(head -n 1 /out/good/lem-release.txt) 0.1.0" >/dev/null; \
    minisign -S -s /k/test.key -m /out/good/install.sh -t 'lem install.sh v1 0.1.0' >/dev/null; \
    cp /out/good/lem-release.txt /out/good/install.sh /k/; \
    minisign -S -s /k/other.key -m /k/lem-release.txt -t "$(head -n 1 /k/lem-release.txt) 0.1.0" >/dev/null; \
    minisign -S -s /k/other.key -m /k/install.sh -t 'lem install.sh v1 0.1.0' >/dev/null; \
    cp /k/lem-release.txt.minisig /k/install.sh.minisig /out/other-key/; \
    minisign -Vqm /out/good/lem-release.txt -p /k/test.pub; \
    cp -a /w/src /out/src; \
    ls -l /out/good

FROM scratch
COPY --from=release /out/ /
