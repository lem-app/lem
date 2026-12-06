# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The purpose-built image of ADR-0005 §11.1 and §11.5: a distribution of
# the floor (Debian 12, Ubuntu 22.04, AlmaLinux 9: BASE) with systemd as
# PID 1, a real user manager and logind, in which `install.sh`, `lem
# install`, `lem update` and `lem uninstall` run for real against TEST
# releases (test key A only) served over HTTPS from inside the container.
# scripts/installer-test.sh builds and runs it; the tests run only through
# the entry point lem-installer-test-entry, which carries the guard. The
# container is never --privileged and has no network.
#
# Build context: the repository root, narrowed by the .dockerignore beside
# this file. The network is used only while it builds (apt/dnf, go mod).

ARG BASE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# ---- the test releases and fixtures, built by the real pipeline ------------------
# golang:1.25-bookworm, the digest docker/release.Dockerfile pins.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS releases
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends minisign >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && : >/etc/lem-release-builder && : >/etc/lem-installer-test
ENV GOTOOLCHAIN=local LEM_RELEASE_CONTAINER=1 CGO_ENABLED=0
WORKDIR /src
# The source of v0.1.3, the last release before the engine's rename, for
# the "legacy" cases (a machine installed by it, upgraded by this tree's
# installer): its published source tarball (vendor/ included), pinned by
# its SHA-256. Removes the pre-v0.1.4 names; delete after v0.2.
ARG LEGACY_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.1.3/lem-0.1.3-src.tar.gz
ARG LEGACY_SRC_SHA256=4dec3b870b02397af8eaef2ea2a5414ddcce91a811736f53f897b37b8056303c
RUN curl -fsSL --proto '=https' -o /legacy-src.tar.gz "$LEGACY_SRC_URL" \
 && echo "$LEGACY_SRC_SHA256  /legacy-src.tar.gz" | sha256sum -c - >/dev/null
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY . ./
RUN go mod vendor
ENV GOPROXY=off GOFLAGS=-mod=vendor
RUN --mount=type=cache,id=lem-installer-go-build,target=/root/.cache/go-build \
    bash e2e/installer/make-releases.sh /src /releases /legacy-src.tar.gz \
 && go build -trimpath -o /fixtures/lem-installer-fixture ./e2e/installer/fixture \
 && mkdir -p /fixtures/tls && /fixtures/lem-installer-fixture gen-cert -dir /fixtures/tls

# ---- the distribution under test ----------------------------------------------------
FROM ${BASE}
ARG BASE
# systemd, logind and the user manager; polkit for loginctl enable-linger;
# what install.sh and lem need (curl or wget, OpenSSL 3, coreutils, tar,
# gzip, tmux >= 3.2); minisign where the distribution has it (install.sh's
# manual path).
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
    # Units that have no place in a container: they would only fail.
    systemctl mask systemd-udevd.service systemd-udevd-control.socket systemd-udevd-kernel.socket \
      getty.target console-getty.service systemd-firstboot.service systemd-resolved.service \
      systemd-networkd.service systemd-timesyncd.service >/dev/null 2>&1 || true; \
    # logind is what the harness tests sessions and linger with; the
    # almalinux:9 image ships it masked (a container image's default, not
    # the distribution's: a real AlmaLinux 9 host runs it).
    systemctl unmask systemd-logind.service >/dev/null 2>&1 || true; \
    test ! -L /etc/systemd/system/systemd-logind.service; \
    # The marker the entry point's guard requires (ADR-0005 §11.1), root-owned.
    printf 'Lem installer test image (%s). Installer runs only here.\n' "$BASE" >/etc/lem-installer-test; \
    chmod 0644 /etc/lem-installer-test
COPY --from=releases /releases /srv/releases
COPY --from=releases /fixtures/lem-installer-fixture /usr/local/bin/lem-installer-fixture
COPY --from=releases /fixtures/tls /etc/lem-installer-test.tls
# The test CA, trusted system-wide, so install.sh's curl and wget verify
# the local release server as they would github.com.
RUN set -e; \
    if [ -d /usr/local/share/ca-certificates ]; then \
      cp /etc/lem-installer-test.tls/ca.crt /usr/local/share/ca-certificates/lem-installer-test.crt; update-ca-certificates >/dev/null; \
    else \
      cp /etc/lem-installer-test.tls/ca.crt /etc/pki/ca-trust/source/anchors/lem-installer-test.crt; update-ca-trust; \
    fi
COPY e2e/installer/lem-release-server.service /etc/systemd/system/lem-release-server.service
COPY e2e/installer/entry.sh /usr/local/sbin/lem-installer-test-entry
COPY e2e/installer/cases.sh /usr/local/share/lem-installer-test/cases.sh
# PID 1 in bootstrap-only mode (scripts/installer-test.sh --bootstrap-only).
COPY e2e/installer/init.sh /usr/local/sbin/lem-installer-test-init
RUN chmod 0755 /usr/local/sbin/lem-installer-test-entry /usr/local/sbin/lem-installer-test-init \
 && systemctl enable lem-release-server.service >/dev/null 2>&1
LABEL org.lem.harness=installer-test
STOPSIGNAL SIGRTMIN+3
ENV container=docker
CMD ["/sbin/init"]
