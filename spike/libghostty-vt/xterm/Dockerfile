# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# THROWAWAY SPIKE: @xterm/headless 6.0.0 (the version Lem vendors) in node,
# to replay libghostty-vt's VT snapshots. Network only while this builds.
#
#   docker build --label org.lem.harness=spike -t lem-spike-xterm:dev spike/libghostty-vt/xterm

# The node:26-bookworm-slim digest docker/release.Dockerfile pins.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /x
COPY package.json .
RUN pnpm install --silent
COPY dump.mjs .
