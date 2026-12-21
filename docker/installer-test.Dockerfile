# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The installer runs for real here, against TEST releases (test key A only),
# and only through lem-installer-test-entry, which carries the guard. The
# container is never --privileged and has no network.

ARG BASE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# The digest docker/release.Dockerfile pins.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS releases
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends minisign >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && : >/etc/lem-release-builder && : >/etc/lem-installer-test
ENV GOTOOLCHAIN=local LEM_RELEASE_CONTAINER=1 CGO_ENABLED=0
WORKDIR /src
# v0.1.3, the last release before the engine's rename, for the legacy
# upgrade cases; delete after v0.2.
ARG LEGACY_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.1.3/lem-0.1.3-src.tar.gz
ARG LEGACY_SRC_SHA256=4dec3b870b02397af8eaef2ea2a5414ddcce91a811736f53f897b37b8056303c
RUN curl -fsSL --proto '=https' -o /legacy-src.tar.gz "$LEGACY_SRC_URL" \
 && echo "$LEGACY_SRC_SHA256  /legacy-src.tar.gz" | sha256sum -c - >/dev/null
# The last release that kept its terminals in tmux, built from its own published source: its own
# updater and installer are what a machine updating from it runs.
ARG TMUX_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.1.11/lem-0.1.11-src.tar.gz
ARG TMUX_SRC_SHA256=fee917fd1bdb1fb5b8e3514f2f7aadb491ae345a884662bff417a0ed5a625e98
RUN curl -fsSL --proto '=https' -o /tmux-src.tar.gz "$TMUX_SRC_URL" \
 && echo "$TMUX_SRC_SHA256  /tmux-src.tar.gz" | sha256sum -c - >/dev/null
# The first release with the terminal holder, which still shipped the tmux unit (lem-release v2).
ARG RC_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.2.0-rc.1/lem-0.2.0-rc.1-src.tar.gz
ARG RC_SRC_SHA256=6dbe5d6814493e9053ba2f6c1d2fa005c5c95c64b484920b4323d551645ee6eb
RUN curl -fsSL --proto '=https' -o /rc-src.tar.gz "$RC_SRC_URL" \
 && echo "$RC_SRC_SHA256  /rc-src.tar.gz" | sha256sum -c - >/dev/null
# The release machines run before operations were sealed (control version 7): it updates
# itself to this tree's release when asked, in the clear.
ARG PROD_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.2.3/lem-0.2.3-src.tar.gz
ARG PROD_SRC_SHA256=aaaf6ab98e95f72e05a0ff85d479bbfef5337e3cb645e04c4ac5fdaea84c2521
RUN curl -fsSL --proto '=https' -o /prod-src.tar.gz "$PROD_SRC_URL" \
 && echo "$PROD_SRC_SHA256  /prod-src.tar.gz" | sha256sum -c - >/dev/null
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY . ./
RUN go mod vendor
ENV GOPROXY=off GOFLAGS=-mod=vendor
RUN --mount=type=cache,id=lem-installer-go-build,target=/root/.cache/go-build \
    bash e2e/installer/make-releases.sh /src /releases /legacy-src.tar.gz /tmux-src.tar.gz /rc-src.tar.gz /prod-src.tar.gz \
 && go build -trimpath -o /fixtures/lem-installer-fixture ./e2e/installer/fixture \
 && mkdir -p /fixtures/tls && /fixtures/lem-installer-fixture gen-cert -dir /fixtures/tls

FROM ${BASE}
ARG BASE
# tmux is for the releases from before the terminal holder that the legacy and tmuxera cases
# install, and for the rollback to one: this tree's releases need none.
RUN set -e; \
    if command -v apt-get >/dev/null; then \
      export DEBIAN_FRONTEND=noninteractive; apt-get update -qq; \
      apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus libpam-systemd \
        policykit-1 tmux openssl curl wget ca-certificates procps passwd findutils util-linux \
        tar gzip >/dev/null; \
      apt-get install -y -qq --no-install-recommends minisign >/dev/null 2>&1 || echo "no minisign package here"; \
      rm -rf /var/lib/apt/lists/*; \
    else \
      dnf -y -q install systemd dbus polkit tmux openssl wget ca-certificates procps-ng \
        shadow-utils findutils util-linux tar gzip systemd-pam >/dev/null; \
      dnf -q clean all; \
    fi; \
    systemctl mask systemd-udevd.service systemd-udevd-control.socket systemd-udevd-kernel.socket \
      getty.target console-getty.service systemd-firstboot.service systemd-resolved.service \
      systemd-networkd.service systemd-timesyncd.service >/dev/null 2>&1 || true; \
    # The almalinux:9 image ships logind masked; a real host runs it.
    systemctl unmask systemd-logind.service >/dev/null 2>&1 || true; \
    test ! -L /etc/systemd/system/systemd-logind.service; \
    printf 'Lem installer test image (%s). Installer runs only here.\n' "$BASE" >/etc/lem-installer-test; \
    chmod 0644 /etc/lem-installer-test
COPY --from=releases /releases /srv/releases
COPY --from=releases /fixtures/lem-installer-fixture /usr/local/bin/lem-installer-fixture
COPY --from=releases /fixtures/tls /etc/lem-installer-test.tls
RUN set -e; \
    if [ -d /usr/local/share/ca-certificates ]; then \
      cp /etc/lem-installer-test.tls/ca.crt /usr/local/share/ca-certificates/lem-installer-test.crt; update-ca-certificates >/dev/null; \
    else \
      cp /etc/lem-installer-test.tls/ca.crt /etc/pki/ca-trust/source/anchors/lem-installer-test.crt; update-ca-trust; \
    fi
COPY e2e/installer/lem-release-server.service /etc/systemd/system/lem-release-server.service
COPY e2e/installer/entry.sh /usr/local/sbin/lem-installer-test-entry
COPY e2e/installer/cases.sh /usr/local/share/lem-installer-test/cases.sh
COPY e2e/installer/init.sh /usr/local/sbin/lem-installer-test-init
RUN chmod 0755 /usr/local/sbin/lem-installer-test-entry /usr/local/sbin/lem-installer-test-init \
 && systemctl enable lem-release-server.service >/dev/null 2>&1
LABEL org.lem.harness=installer-test
STOPSIGNAL SIGRTMIN+3
ENV container=docker
CMD ["/sbin/init"]
