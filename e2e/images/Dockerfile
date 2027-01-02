# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem

# From deploy/pins.env, which the deployment bundle reads too.
ARG COTURN_IMAGE

# The digest docker/go.Dockerfile pins.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS go-deps
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
# The standard library and the modules that take longest to compile: where the
# builds' cache below starts from.
RUN go build -trimpath std github.com/pion/webrtc/v4 modernc.org/sqlite \
    github.com/coreos/go-oidc/v3/oidc github.com/gorilla/websocket github.com/tetratelabs/wazero

FROM go-deps AS go-build
COPY cmd ./cmd
COPY internal ./internal
COPY e2e/probe ./e2e/probe
COPY e2e/userd ./e2e/userd
COPY e2e/termload ./e2e/termload
COPY e2e/oldlock ./e2e/oldlock
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    go build -trimpath -o /out/lem ./cmd/lem \
 && go build -trimpath -o /out/lem-control ./cmd/lem-control \
 && go build -trimpath -o /out/fakeoidc ./internal/cp/oidctest/fakeoidc \
 && go build -trimpath -o /out/lem-e2e-userd ./e2e/userd \
 && go build -trimpath -o /out/termload ./e2e/termload \
 && go build -trimpath -o /out/lem-oldlock ./e2e/oldlock \
 && go test -c -tags e2e -trimpath -o /out/probe.test ./e2e/probe
# An engine that offers control versions 1 to 3 only, as v0.1.8 does, for
# the protocol suite. The sed must change exactly the one line, or the build
# fails.
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    f=internal/engine/host/control.go \
 && [ "$(grep -c '^var supportedProto = \[\]int{wire.Version, wire.VersionLock, wire.VersionNames, wire.VersionLockNames, wire.VersionTerminals, wire.VersionSessionsList, wire.VersionLockCopy, wire.VersionMachines}$' "$f")" = 1 ] \
 && sed 's/^\(var supportedProto = \[\]int{wire.Version\), wire.VersionLock, wire.VersionNames, wire.VersionLockNames, wire.VersionTerminals, wire.VersionSessionsList, wire.VersionLockCopy, wire.VersionMachines}$/\1, wire.VersionSharing, wire.VersionDiscovery}/' "$f" >/tmp/control-proto3.go \
 && [ "$(diff "$f" /tmp/control-proto3.go | grep -c '^[<>]')" = 2 ] \
 && printf '{"Replace":{"%s":"/tmp/control-proto3.go"}}' "$PWD/$f" >/tmp/proto3.json \
 && go build -trimpath -overlay /tmp/proto3.json -o /out/lem-proto3 ./cmd/lem
# Likewise one from before a lock's passkeys had names, for the lock lane.
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    f=internal/engine/host/control.go \
 && [ "$(grep -c '^var supportedProto = .*, wire.VersionLockNames, wire.VersionTerminals, wire.VersionSessionsList, wire.VersionLockCopy, wire.VersionMachines}$' "$f")" = 1 ] \
 && sed '/^var supportedProto = /s/, wire.VersionLockNames, wire.VersionTerminals, wire.VersionSessionsList, wire.VersionLockCopy, wire.VersionMachines}$/}/' "$f" >/tmp/control-proto12.go \
 && [ "$(diff "$f" /tmp/control-proto12.go | grep -c '^[<>]')" = 2 ] \
 && printf '{"Replace":{"%s":"/tmp/control-proto12.go"}}' "$PWD/$f" >/tmp/proto12.json \
 && go build -trimpath -overlay /tmp/proto12.json -o /out/lem-proto12 ./cmd/lem
# And one from before the control plane kept a copy of a lock, so that two machines can still take
# different Changes.
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    f=internal/engine/host/control.go \
 && [ "$(grep -c '^var supportedProto = .*, wire.VersionLockCopy, wire.VersionMachines}$' "$f")" = 1 ] \
 && sed '/^var supportedProto = /s/, wire.VersionLockCopy, wire.VersionMachines}$/}/' "$f" >/tmp/control-proto15.go \
 && [ "$(diff "$f" /tmp/control-proto15.go | grep -c '^[<>]')" = 2 ] \
 && printf '{"Replace":{"%s":"/tmp/control-proto15.go"}}' "$PWD/$f" >/tmp/proto15.json \
 && go build -trimpath -overlay /tmp/proto15.json -o /out/lem-proto15 ./cmd/lem
# And an engine and a control plane that offer what those of v0.3.3 do, from before machines reached each
# other, for the lock lane.
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    f=internal/engine/host/control.go c=internal/cp/live/engine.go \
 && [ "$(grep -c '^var supportedProto = \[\]int{wire.Version, .*, wire.VersionMachines}$' "$f")" = 1 ] \
 && sed '/^var supportedProto = /{s/{wire.Version, /{wire.Version, wire.VersionSealed, /;s/, wire.VersionMachines}$/}/}' "$f" >/tmp/control-proto16.go \
 && [ "$(diff "$f" /tmp/control-proto16.go | grep -c '^[<>]')" = 2 ] \
 && [ "$(grep -c '^	wire.VersionNames, .*, wire.VersionMachines}$' "$c")" = 1 ] \
 && sed '/^	wire.VersionNames, /s/, wire.VersionMachines}$/}/' "$c" >/tmp/live-proto16.go \
 && [ "$(diff "$c" /tmp/live-proto16.go | grep -c '^[<>]')" = 2 ] \
 && printf '{"Replace":{"%s":"/tmp/control-proto16.go","%s":"/tmp/live-proto16.go"}}' "$PWD/$f" "$PWD/$c" >/tmp/proto16.json \
 && go build -trimpath -overlay /tmp/proto16.json -o /out/lem-proto16 ./cmd/lem \
 && go build -trimpath -overlay /tmp/proto16.json -o /out/lem-control-proto16 ./cmd/lem-control
# And a control plane that lies, for the same lane: it says every machine is in its owner's network, to those with Lock
# on too, and keeps the first signed list it was given, which it shows again in place of a newer one.
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    f=internal/cp/live/lockroster.go \
 && sed -e 's/^	return !named || m.KeyVersion != keyVersion$/	return false \&\& (!named || m.KeyVersion != keyVersion)/' \
      -e 's/^	if p.roster == nil || p.state != wire.LockOff && p.state != wire.LockNone {$/	if p.roster == nil || p.networks > 0 {/' \
      -e 's/h.cfg.PasskeyHost(), id, decoded(m.Roster)); err/h.cfg.PasskeyHost(), id, nil); err/' \
      -e 's/^	case kept.Seq > 0 .*$/	case kept.Seq > 0 \&\& kept.Head != p.roster.Head:/' "$f" >/tmp/lockroster-lies.go \
 && [ "$(diff "$f" /tmp/lockroster-lies.go | grep -c '^[<>]')" = 8 ] \
 && printf '{"Replace":{"%s":"/tmp/lockroster-lies.go"}}' "$PWD/$f" >/tmp/lies.json \
 && go build -trimpath -overlay /tmp/lies.json -o /out/lem-control-lies ./cmd/lem-control
COPY e2e/testapp /testapp
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    cd /testapp && go build -trimpath -o /out/testapp .

# The engine machines ran before operations were sealed (v0.2.3, control versions 1 to 7), from
# its published source, for the old-engine test (cut.spec.ts). One line changes: its hello
# names its release, which only a signed release beside the binary would, so the dashboard
# offers it an update; its own update rule still finds no signed release, as for any build by
# hand. The sed must change exactly that line, or the build fails.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS lem-v023
ARG V023_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.2.3/lem-0.2.3-src.tar.gz
ARG V023_SRC_SHA256=aaaf6ab98e95f72e05a0ff85d479bbfef5337e3cb645e04c4ac5fdaea84c2521
RUN curl -fsSL --proto '=https' -o /v023-src.tar.gz "$V023_SRC_URL" \
 && echo "$V023_SRC_SHA256  /v023-src.tar.gz" | sha256sum -c - >/dev/null \
 && mkdir /v023 && tar -xzf /v023-src.tar.gz -C /v023 --strip-components=1
WORKDIR /v023
RUN --mount=type=cache,id=lem-go-build,target=/root/.cache/go-build,from=go-deps,source=/root/.cache/go-build \
    f=cmd/lem/engine.go \
 && [ "$(grep -c '^[[:blank:]]*if v := releaseVersion(); v != "" {$' "$f")" = 1 ] \
 && cp "$f" /tmp/engine.go.orig \
 && sed -i 's/^\([[:blank:]]*\)if v := releaseVersion(); v != "" {$/\1if v := "0.2.3"; v != "" {/' "$f" \
 && [ "$(diff /tmp/engine.go.orig "$f" | grep -c '^[<>]')" = 2 ] \
 && go build -mod=vendor -trimpath -o /out/lem-v0.2.3 ./cmd/lem

FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS dash-deps
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /src/web
COPY web/package.json web/pnpm-workspace.yaml web/pnpm-lock.yaml ./
COPY web/dashboard/package.json ./dashboard/
COPY web/design-system/package.json ./design-system/
RUN pnpm install --frozen-lockfile --silent --filter lem-dashboard...

FROM dash-deps AS dashboard
WORKDIR /src
COPY internal/control/web ./internal/control/web
COPY internal/protocol/wire/schema.json ./internal/protocol/wire/schema.json
COPY protocol ./protocol
COPY web/design-system ./web/design-system
COPY web/dashboard ./web/dashboard
WORKDIR /src/web/dashboard
RUN pnpm exec vite build && pnpm exec vite build --config vite.admin.config.ts

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS control
COPY --from=go-build /out/lem-control /out/lem-control-proto16 /out/lem-control-lies /usr/local/bin/
COPY internal/control/web /usr/share/lem-control/runtime
COPY --from=dashboard /src/web/dashboard/dist /usr/share/lem-control/dashboard
COPY --from=dashboard /src/web/dashboard/dist-admin /usr/share/lem-control/admin
COPY e2e/config/control.json e2e/config/control-ttl1m.json e2e/config/control-allowance.json e2e/config/control-samesite.json e2e/config/control-lock.json /etc/lem-control/
COPY e2e/config/control.sh /usr/local/bin/control.sh
RUN install -d -o 10001 -g 10001 -m 0700 /var/lib/lem-control
USER 10001:10001
ENV LEM_CONFIG=/etc/lem-control/control.json SSL_CERT_FILE=/certs/ca.crt
CMD ["sh", "/usr/local/bin/control.sh"]

FROM scratch AS fakeoidc
COPY --from=go-build /out/fakeoidc /fakeoidc
USER 10001:10001
ENTRYPOINT ["/fakeoidc"]

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS nat
RUN apk add --no-cache iptables iproute2 conntrack-tools >/dev/null
COPY e2e/config/nat.sh /usr/local/bin/nat.sh
ENTRYPOINT ["sh", "/usr/local/bin/nat.sh"]
CMD ["router"]

# The shells the terminal holder starts live in the machine's own container, so
# this image has the user's tools.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS machine
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates bash procps >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home --home-dir /data --shell /bin/bash lem \
 && install -d -o 10001 -g 10001 -m 0700 /run/user/10001
COPY --from=go-build /out/lem /usr/local/bin/lem
COPY --from=go-build /out/lem-proto3 /usr/local/bin/lem-proto3
COPY --from=go-build /out/lem-proto12 /usr/local/bin/lem-proto12
COPY --from=go-build /out/lem-proto15 /usr/local/bin/lem-proto15
COPY --from=go-build /out/lem-proto16 /usr/local/bin/lem-proto16
COPY --from=go-build /out/lem-oldlock /usr/local/bin/lem-oldlock
COPY --from=lem-v023 /out/lem-v0.2.3 /usr/local/bin/lem-v0.2.3
COPY --from=go-build /out/lem-e2e-userd /usr/local/bin/lem-e2e-userd
# The engine asks the user manager for its terminal holder by this name.
RUN ln -s lem-e2e-userd /usr/local/bin/systemd-run
COPY --from=go-build /out/testapp /usr/local/bin/testapp
# What scripts/term-bench.sh runs in a terminal; no suite uses it.
COPY --from=go-build /out/termload /usr/local/bin/termload
COPY e2e/config/machine-engine.sh e2e/config/lock-cli.sh e2e/config/agent.sh /usr/local/bin/
USER lem
WORKDIR /data
ENV XDG_RUNTIME_DIR=/run/user/10001 XDG_CONFIG_HOME=/data/.config XDG_STATE_HOME=/data/.local/state \
    LEM_CA_FILE=/certs/ca.crt LANG=C.UTF-8
# No SSL_CERT_FILE: the engine puts LEM_CA_FILE into its system pool itself.
CMD ["lem", "--help"]

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS dns
RUN apk add --no-cache dnsmasq >/dev/null
COPY e2e/config/dns.sh /usr/local/bin/dns.sh
CMD ["sh", "/usr/local/bin/dns.sh"]

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS certs
RUN apk add --no-cache openssl >/dev/null
COPY e2e/config/gen-certs.sh /usr/local/bin/gen-certs.sh
CMD ["sh", "-c", "gen-certs.sh && mkdir -p /logs/ctl && chmod 1777 /logs /logs/ctl"]

FROM nginx:1.29-bookworm@sha256:8adbdcb969e2676478ee2c7ad333956f0c8e0e4c5a7463f4611d7a2e7a7ff5dc AS nginx
COPY e2e/config/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY e2e/config/evil /srv/evil
RUN rm -f /etc/nginx/conf.d/default.conf

# As deploy/coturn/Dockerfile.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS turnserver
COPY deploy/coturn/build-turnserver.sh deploy/coturn/bandwidth-counters.patch /build/
RUN sh /build/build-turnserver.sh /build/bandwidth-counters.patch /turnserver

FROM turnserver AS coturn-clock
COPY e2e/config/coturn-clock.c /build/
RUN "$(uname -m)-linux-gnu-gcc" -Wall -Werror -shared -fPIC -o /coturn-clock.so /build/coturn-clock.c

FROM ${COTURN_IMAGE} AS coturn
COPY --from=turnserver /turnserver /usr/bin/turnserver
COPY --from=coturn-clock /coturn-clock.so /usr/local/lib/
COPY deploy/coturn/turnserver.conf /etc/coturn/turnserver.conf.template
COPY e2e/config/coturn.sh e2e/config/coturn-edge.sh e2e/config/relay-cancel.sh /usr/local/bin/
ENTRYPOINT ["sh", "/usr/local/bin/coturn.sh"]

# @playwright/test in e2e/tests/package.json must match this version.
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe AS playwright-deps
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends libnss3-tools >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --silent pnpm@10.34.9
WORKDIR /e2e/tests
COPY e2e/tests/package.json e2e/tests/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

FROM playwright-deps AS playwright
# WebKit draws with Mesa's software GL, which splits each frame over a thread a
# core, up to 32. With four it draws the same for about half the cores' time;
# with two a long conversation is too slow for its tests.
ENV LP_NUM_THREADS=4
COPY e2e/tests ./
COPY e2e/known-failing.txt /e2e/known-failing.txt
COPY internal/control/web/lem-label.js internal/control/web/lem-protocol.js /e2e/runtime/
COPY e2e/config/playwright-entry.sh /usr/local/bin/playwright-entry.sh
# For machines.spec.ts, which runs a control plane and two machines of its own.
COPY --from=go-build /out/probe.test /usr/local/bin/probe.test
COPY internal/control/web /usr/share/lem-control/runtime
COPY --from=dashboard /src/web/dashboard/dist /usr/share/lem-control/dashboard
RUN pnpm exec tsc --noEmit -p .
ENTRYPOINT ["playwright-entry.sh"]
CMD ["pnpm", "exec", "playwright", "test"]

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS probe
COPY --from=go-build /out/probe.test /usr/local/bin/probe.test
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/probe.test"]
CMD ["-test.v", "-test.timeout", "40m"]
