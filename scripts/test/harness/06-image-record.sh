#!/usr/bin/env bash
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
# ---------------------------------------------------------------------------
# Harness tests, section 6: image-record.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 6. the image record comes from the build -------------------------------
fake_reset
cat >"$FAKE/metadata" <<'EOF'
{
  "a-tmux": {
    "buildx.build.ref": "lem/lem0/x",
    "containerimage.config.digest": "sha256:cfg1",
    "containerimage.descriptor": {
      "mediaType": "application/vnd.oci.image.manifest.v1+json",
      "digest": "sha256:man1"
    },
    "containerimage.digest": "sha256:man1",
    "image.name": "docker.io/lem-e2e/machine:t"
  },
  "dns": {
    "containerimage.config.digest": "sha256:cfg2",
    "containerimage.digest": "sha256:man2",
    "image.name": "docker.io/lem-e2e/dns:t,docker.io/lem-e2e/dns:u"
  }
}
EOF
printf 'sha256:cfg1\nsha256:man2\n' >"$FAKE/digests"
printf 'lem-e2e/machine:t sha256:cfg1\nlem-e2e/dns:t sha256:man2\nlem-e2e/dns:u sha256:man2\n' >"$FAKE/tagmap"
rec="$(lem_compose_build docker compose -f x 2>/dev/null)"
check "build: IDs from the metadata (config digest, or manifest digest), every tag, in the short form compose uses" \
  test "$rec" = "$(printf 'lem-e2e/machine:t sha256:cfg1\nlem-e2e/dns:t sha256:man2\nlem-e2e/dns:u sha256:man2')"
printf 'lem-e2e/machine:t sha256:other\nlem-e2e/dns:t sha256:man2\nlem-e2e/dns:u sha256:man2\n' >"$FAKE/tagmap"
check "build: a tag moved right after the build fails it" bash -c '. scripts/lib/build.sh; ! lem_compose_build docker compose -f x >/dev/null 2>&1'
# The runner check: a container made from a moved tag fails the guard.
fake_reset
printf 'c1\n' >"$FAKE/ps_ids"
printf 'c1 /p-run lem-e2e/playwright:t sha256:old\n' >"$FAKE/containers"
printf 'lem-e2e/playwright:t sha256:new\n' >"$FAKE/tagmap"
check "guard: a runner of another image fails it" \
  bash -c '. scripts/lib/build.sh; ! lem_check_images "lem-e2e/playwright:t sha256:new" p 2>/dev/null'

# The builder: the daemon's own on a GitHub runner, Lem's everywhere else
# and for a release's assets.
builder_of() { env -u LEM_BUILDER "$@" bash -c '. scripts/lib/build.sh; echo "$LEM_BUILDER $LEM_BUILDER_DAEMON"'; }
check "build: on a GitHub runner, the daemon's own builder" test "$(builder_of GITHUB_ACTIONS=true)" = "default 1"
check "build: off a runner, Lem's builder" test "$(builder_of GITHUB_ACTIONS=)" = "lem 0"
check "build: a release's assets keep Lem's builder on a runner" test "$(builder_of GITHUB_ACTIONS=true LEM_BUILDER_OWN=1)" = "lem 0"
check "build: a LEM_BUILDER set wins on a runner" test "$(GITHUB_ACTIONS=true LEM_BUILDER=x bash -c '. scripts/lib/build.sh; echo "$LEM_BUILDER $LEM_BUILDER_DAEMON"')" = "x 0"
check "build: the daemon's builder refused when docker cannot show it is the docker driver" \
  bash -c 'unset LEM_BUILDER; GITHUB_ACTIONS=true; . scripts/lib/build.sh; ! lem_builder 2>/dev/null'
for f in scripts/release-build.sh scripts/release-publish.sh scripts/e2e-clean-test.sh; do
  check "build: $f keeps Lem's builder (LEM_BUILDER_OWN=1 before lib/build.sh)" \
    bash -c 'awk "/LEM_BUILDER_OWN=1\$/ {o = NR} /\\. \"\\\$REPO_ROOT\\/scripts\\/lib\\/build.sh\"/ {b = NR} END {exit !(o && b && o < b)}" "$1"' _ "$f"
done
