#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# Runs inside the generator image (Dockerfile beside it), never on a host:
# makes two unencrypted TEST keys and real-minisign signatures over
# manifest.txt, for internal/release's vector tests.
set -eu
out=$1
mkdir -p "$out"
cd "$out"
minisign -v >minisign-version.txt 2>&1 || true
minisign -G -W -p test-a.pub -s test-a.key
minisign -G -W -p test-b.pub -s test-b.key
cp /gen/manifest.txt manifest.txt
minisign -S -s test-a.key -m manifest.txt -x ok.minisig -t "lem-release v1 0.1.0"
minisign -S -s test-a.key -m manifest.txt -x wrong-comment.minisig -t "lem-release v1 0.2.0"
minisign -S -s test-b.key -m manifest.txt -x other-key.minisig -t "lem-release v1 0.1.0"
if ! minisign -S -l -s test-a.key -m manifest.txt -x legacy.minisig -t "lem-release v1 0.1.0"; then
  echo "this minisign cannot make a legacy signature" >legacy.unavailable
fi
minisign -V -p test-a.pub -m manifest.txt -x ok.minisig
