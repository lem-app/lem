#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

fake_reset
cat >"$FAKE/metadata" <<'EOF'
{
  "a-machine": {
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
# Two runs at once on one record file: one build, the same record for both.
BO=/tmp/build-once
mkdir -p "$BO"
cat >"$BO/build" <<'EOF2'
#!/usr/bin/env bash
echo built >>/tmp/build-once/builds
sleep 0.5
echo "lem-e2e/dns:t sha256:$(wc -l </tmp/build-once/builds | tr -d ' ')"
EOF2
chmod +x "$BO/build"
lem_build_once "$BO/rec" "$BO/build" >"$BO/a" &
lem_build_once "$BO/rec" "$BO/build" >"$BO/b" &
wait
check "build once: two runs at once build once" test "$(wc -l <"$BO/builds")" = 1
check "build once: both get the record of that build" \
  test "$(cat "$BO/a")|$(cat "$BO/b")" = "lem-e2e/dns:t sha256:1|lem-e2e/dns:t sha256:1"
check "build once: a later run with the file gets the same record, and no build" \
  test "$(lem_build_once "$BO/rec" "$BO/build")|$(wc -l <"$BO/builds")" = "lem-e2e/dns:t sha256:1|1"
check "build once: a failed build fails the run and leaves no record" \
  bash -c '. scripts/lib/build.sh; ! lem_build_once "$1/none" false 2>/dev/null && [ ! -e "$1/none" ]' _ "$BO"
check "build once: after a failed build, the next run builds" test "$(lem_build_once "$BO/none" echo x)" = x
# The gate: each pair of checks that builds the same images names one file,
# and a log directory used before does not hand on its records.
check "gate.sh: e2e and e2e_cp share one build" test "$(grep -c '^ *\(e2e) \)\?E2E_IMAGES_FILE="\$LOGS/e2e.images" ' scripts/gate.sh)" = 2
check "gate.sh: runtime and burn_in share one build" test "$(grep -c '^ *\(runtime) \)\?RT_IMAGES_FILE="\$LOGS/rt.images" ' scripts/gate.sh)" = 2
GL=/tmp/gate-records
mkdir -p "$GL"
echo stale >"$GL/e2e.images"
echo stale >"$GL/rt.images"
printf '#!/bin/sh\nexit 0\n' >"$GL/check"
chmod +x "$GL/check"
GATE_TEST_CHECK="$GL/check" GATE_LOGS="$GL" bash scripts/gate.sh --all >/dev/null 2>&1 || true
check "gate.sh: a log directory's old image records are removed before the checks" \
  bash -c '[ ! -e "$1/e2e.images" ] && [ ! -e "$1/rt.images" ]' _ "$GL"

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
