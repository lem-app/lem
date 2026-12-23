#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Installs the coding agents of pnpm-lock.yaml in this folder, each program as the lockfile's sha512
# has it, and links them in bin/. OpenCode's program is a package for each kind of machine, optional
# to it: pnpm leaves out one whose hash is wrong and says nothing, and OpenCode's own postinstall
# would then fetch it with no hash at all. So no package's script runs, and a program that is missing
# ends the install.

set -eu

pnpm install --frozen-lockfile --ignore-scripts
case "$(uname -m)" in
  x86_64) machine=linux-x64 ;;
  aarch64) machine=linux-arm64 ;;
  *) echo "install.sh: no agents for $(uname -m)" >&2; exit 1 ;;
esac
opencode="node_modules/.pnpm/node_modules/@opencode/cli-$machine/bin/opencode"
if [ ! -f "$opencode" ]; then
  echo "install.sh: no $opencode: pnpm left it out, as it does when its sha512 is not pnpm-lock.yaml's" >&2
  exit 1
fi
mkdir bin
ln -s "../$opencode" bin/opencode
