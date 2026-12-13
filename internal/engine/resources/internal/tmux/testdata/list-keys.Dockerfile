# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Captures `list-keys` of a tmux with Lem's tmux.conf loaded, after the
# engine's static viewer hardening (viewerKeys in provider.go), for
# TestViewerUnsafeStockBindings. Output only, no image is kept: from a
# directory holding this file (as Dockerfile) and a copy of units/tmux.conf,
#
#   docker buildx build --builder lem --build-arg BASE=ubuntu:22.04 \
#     --output type=local,dest=. .
#
# and again with debian:12, ubuntu:24.04 and debian:trixie (the
# distributions' tmux: 3.2a, 3.3a, 3.4, 3.5a). For a version no
# distribution Lem supports packages yet, build it from its release
# tarball instead (checked against the sha256 below):
#
#   docker buildx build --builder lem --build-arg BASE=debian:12 \
#     --build-arg TMUX=3.8 --output type=local,dest=. .
#
# (3.6a, 3.7a, 3.8, 3.8a). A 3.5a built so gives the same file as Debian
# 13's.
ARG BASE
FROM ${BASE} AS cap
ARG TMUX=
RUN set -e; apt-get update -qq; \
    if [ -z "$TMUX" ]; then \
      apt-get install -y -qq --no-install-recommends tmux >/dev/null; \
    else \
      apt-get install -y -qq --no-install-recommends build-essential libevent-dev libncurses-dev \
        bison pkg-config ca-certificates curl >/dev/null; \
      case "$TMUX" in \
        3.6a) sum=b6d8d9c76585db8ef5fa00d4931902fa4b8cbe8166f528f44fc403961a3f3759 ;; \
        3.7a) sum=8ee44ce951182845fd57ad12dd6f27fb677b1afb900e2e84df4798112ed0dbf0 ;; \
        3.8) sum=e79c699c7e949dccd0a4a125e17b8d1261e311b16979dbc8eb34542f3966d82e ;; \
        3.8a) sum=fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9 ;; \
        *) echo "no checksum for tmux $TMUX" >&2; exit 1 ;; \
      esac; \
      curl -fsSL -o /tmp/t.tar.gz "https://github.com/tmux/tmux/releases/download/$TMUX/tmux-$TMUX.tar.gz"; \
      echo "$sum  /tmp/t.tar.gz" | sha256sum -c -; \
      cd /tmp && tar xzf t.tar.gz && cd "tmux-$TMUX" && ./configure --prefix=/usr/local >/dev/null \
        && make -j4 >/dev/null && make install >/dev/null; \
    fi
COPY tmux.conf /tmp/tmux.conf
RUN set -e; mkdir /out; v="$(tmux -V | cut -d' ' -f2)"; \
    export TERM=xterm; tmux -u -f /tmp/tmux.conf -S /tmp/s new-session -d -s lem; \
    tmux -N -u -S /tmp/s bind-key -T prefix '(' if-shell -F 1 'switch-client -p' \; \
      bind-key -T prefix ')' if-shell -F 1 'switch-client -n' \; \
      bind-key -T prefix L if-shell -F 1 'switch-client -l'; \
    tmux -N -u -S /tmp/s list-keys > "/out/list-keys-$v.txt"; \
    tmux -N -u -S /tmp/s kill-server || true
FROM scratch
COPY --from=cap /out/ /
