# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Captures `list-keys` of a distribution's stock tmux with Lem's tmux.conf
# loaded, after the engine's viewer hardening (viewerKeys in provider.go),
# for TestViewerUnsafeStockBindings. Output only, no image is kept: from a
# directory holding this file (as Dockerfile) and a copy of units/tmux.conf,
#
#   docker buildx build --builder lem --build-arg BASE=ubuntu:22.04 \
#     --output type=local,dest=. .
#
# and again with debian:12, ubuntu:24.04 and debian:trixie (3.2a, 3.3a,
# 3.4, 3.5a).
ARG BASE
FROM ${BASE} AS cap
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends tmux >/dev/null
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
