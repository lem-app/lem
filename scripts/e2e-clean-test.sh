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
#
# ---------------------------------------------------------------------------
# The guards of scripts/e2e-clean.sh, each with E2E_CLEAN_NOOP=1 so that even
# a broken guard removes nothing:
#   1. a running container of a lem-e2e-* project (as another checkout's
#      live topology would be): refused, even with --yes; and a runtime
#      project this checkout left (lem-rt-<checkout id>-*): --mine lists it;
#   2. a build running on the lem builder: refused, even with --yes;
#   3. nothing live but no --yes and no terminal: refused;
#   4. a container of a project that is not Lem's is never listed;
#   5. a non-Lem tag on a Lem image is kept (images go by Lem's tags);
#   6. a LEM_BUILDER naming a builder these scripts did not create is kept;
#   7. a harness run that starts after the answer is seen, and refused;
#   8. another checkout's live run: the full clean refuses, --mine ignores
#      it, --stale (its checkout gone) lists it and refuses while it runs;
#   9. a live run, and a `docker` (a shim in front of the real one) whose
#      `ps` or `volume ls` fails: every mode refuses, and plans nothing.
# It needs an image to run (any Lem harness image, e.g. after a run) and
# Lem's builder; it removes what it starts. The fuller fail-closed tests,
# against a fake docker, are in scripts/test/harness-test.sh (container).
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# Lem's builder, on a CI runner too (lib/build.sh builds there on the
# daemon's own): its guards are what this tests, here and in the
# e2e-clean.sh runs below.
export LEM_BUILDER_OWN=1
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

# The first harness image that has `sleep`: fakeoidc is FROM scratch and has none.
image=""
for candidate in $(docker image ls --filter "label=$LEM_LABEL" --format '{{.Repository}}:{{.Tag}}' | grep -v '<none>'); do
  if docker run --rm --network none --entrypoint sleep "$candidate" 0 >/dev/null 2>&1; then
    image="$candidate"
    break
  fi
done
if [ -z "$image" ]; then
  echo "clean-test: no Lem harness image with sleep to run; run a harness first" >&2
  exit 2
fi
suffix="$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
# The alpine the harness Dockerfiles pin: in Lem's builder cache after a run.
base='alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc'
buildkit='moby/buildkit:buildx-stable-1'
fake="lem-e2e-cleantest$suffix"
rtfake="lem-rt-$LEM_CHECKOUT_ID-cleantest$suffix-1"
other="notlem-cleantest$suffix"
rc=0
pass() { echo "clean-test: $1: ok"; }
fail() { echo "clean-test: $1: FAILED" >&2; rc=1; }
clean() { E2E_CLEAN_NOOP=1 scripts/e2e-clean.sh "$@" </dev/null 2>&1; }

real_docker="$(command -v docker)"
shim="$(mktemp -d)"
cat >"$shim/docker" <<EOF
#!/usr/bin/env bash
# A shim for test 9: fails the subcommand in SHIM_FAIL, passes the rest on.
case "\$1 \${2:-}" in "\$SHIM_FAIL "* | "\$SHIM_FAIL") echo "shim: docker \$* fails" >&2; exit 1 ;; esac
exec "$real_docker" "\$@"
EOF
chmod +x "$shim/docker"

cleanup() {
  docker rm -f "$fake-c" "$other-c" >/dev/null 2>&1
  docker volume rm "$rtfake-v" >/dev/null 2>&1
  [ -n "${build:-}" ] && kill "$build" 2>/dev/null
  # No recursive delete: the one file, then the empty directory.
  rm -f "$shim/docker" && rmdir "$shim"
}
trap cleanup EXIT

# 1. Another checkout's live topology.
docker run -d --name "$fake-c" --label "com.docker.compose.project=$fake" --entrypoint sleep "$image" 300 >/dev/null
out="$(clean --yes)"
code=$?
if [ "$code" -ne 0 ] && grep -q refusing <<<"$out" && grep -q "$fake-c" <<<"$out"; then pass "live harness container refused"; else fail "live harness container refused"; fi
docker rm -f "$fake-c" >/dev/null 2>&1
# 1b. A runtime topology this checkout left (a volume of its project, named
# per run, no container): --mine lists it.
docker volume create --label "com.docker.compose.project=$rtfake" "$rtfake-v" >/dev/null
out="$(clean --mine --dry-run)"
if grep -qxF "  $rtfake" <<<"$out"; then pass "--mine lists this checkout's runtime project"; else fail "--mine lists this checkout's runtime project"; fi
docker volume rm "$rtfake-v" >/dev/null 2>&1

# 4. A project that is not Lem's is never listed: a container of an image
# that is not Lem's (BuildKit's own, there once the builder runs).
lem_builder
if docker image inspect "$buildkit" >/dev/null 2>&1; then
  docker run -d --name "$other-c" --label "com.docker.compose.project=$other" --entrypoint sleep "$buildkit" 300 >/dev/null
  out="$(clean --dry-run)"
  if grep -q "$other" <<<"$out"; then fail "a non-Lem project is left alone"; else pass "a non-Lem project is left alone"; fi
  docker rm -f "$other-c" >/dev/null 2>&1
elif [ -n "${CI:-}" ]; then
  # On CI a skipped guard would read as a passed one.
  fail "a non-Lem project is left alone (no $buildkit image)"
else
  echo "clean-test: a non-Lem project: skipped, no $buildkit image"
fi

# 2. A build running on Lem's builder.
printf 'FROM %s\nRUN sleep 60\n' "$base" |
  docker buildx build --builder "$LEM_BUILDER" --no-cache --progress=quiet -t "lem-cleantest$suffix" - >/dev/null 2>&1 &
build=$!
for _ in $(seq 1 60); do
  docker buildx history ls --builder "$LEM_BUILDER" 2>/dev/null | grep -qw Running && break
  sleep 1
done
out="$(clean --yes)"
code=$?
if [ "$code" -ne 0 ] && grep -q refusing <<<"$out" && grep -q Running <<<"$out"; then pass "running build refused"; else fail "running build refused"; fi
kill "$build" 2>/dev/null
wait "$build" 2>/dev/null
build=

# 5. A tag that is not Lem's on a Lem image is kept, and the image with it:
# the plan removes Lem's tags only, and lists the other as kept.
docker tag "$image" "notlem/cleantest$suffix:x"
out="$(clean --dry-run)"
if grep -A100 'and keeps' <<<"$out" | grep -q "notlem/cleantest$suffix:x" &&
  ! sed -n '/image tags/,/untagged/p' <<<"$out" | grep -q "notlem/cleantest$suffix"; then
  pass "a non-Lem tag on a Lem image is kept"
else
  fail "a non-Lem tag on a Lem image is kept"
fi
docker image rm "notlem/cleantest$suffix:x" >/dev/null 2>&1

# 6. LEM_BUILDER naming a builder these scripts did not create ("default",
# Docker's own) is kept, and not listed for removal.
out="$(LEM_BUILDER=default clean --dry-run)"
if grep -q 'not created by these scripts' <<<"$out" && ! sed -n '/^builder (with/,/^[a-z]/p' <<<"$out" | grep -q '^  default'; then
  pass "a builder not created here is kept"
else
  fail "a builder not created here is kept"
fi

# 7. Liveness is checked again after the answer: a harness container that
# starts while the question is open is seen, and nothing is removed.
out="$(E2E_CLEAN_AFTER_CONFIRM="docker run -d --name $fake-c --label com.docker.compose.project=$fake --entrypoint sleep $image 300 >/dev/null" clean --yes)"
code=$?
if [ "$code" -ne 0 ] && grep -q refusing <<<"$out" && grep -q "$fake-c" <<<"$out"; then
  pass "a run started after the answer is seen"
elif grep -q refusing <<<"$(clean --dry-run >/dev/null; docker rm -f "$fake-c" >/dev/null 2>&1; clean --yes)"; then
  echo "clean-test: re-check after the answer: skipped, something else is live on this machine"
else
  fail "a run started after the answer is seen"
fi
docker rm -f "$fake-c" >/dev/null 2>&1

# 8. Another checkout's live topology (its compose directory a checkout that
# does not exist): the full clean refuses, naming it another checkout's;
# --mine neither lists it nor refuses for it; --stale lists that checkout
# and its project, and refuses while it runs.
gone="/nonexistent-lem-cleantest$suffix"
docker run -d --name "$fake-c" --label "com.docker.compose.project=$fake" \
  --label "com.docker.compose.project.working_dir=$gone/e2e" --entrypoint sleep "$image" 300 >/dev/null
out="$(clean --yes)"
code=$?
if [ "$code" -ne 0 ] && grep -q "ANOTHER CHECKOUT" <<<"$out" && grep -q "$fake-c (ANOTHER CHECKOUT: $gone)" <<<"$out"; then
  pass "another checkout's live run refuses the full clean"
else
  fail "another checkout's live run refuses the full clean"
fi
out="$(clean --mine --yes)"
if grep -q "$fake" <<<"$out"; then
  fail "--mine leaves another checkout's run alone"
elif grep -q refusing <<<"$out"; then
  echo "clean-test: --mine: skipped, this checkout's own harness is live"
else
  pass "--mine leaves another checkout's run alone"
fi
out="$(clean --stale --dry-run)"
out2="$(clean --stale --yes)"
code=$?
if grep -qx "  $gone" <<<"$out" && grep -qx "  $fake" <<<"$out" && [ "$code" -ne 0 ] && grep -q refusing <<<"$out2"; then
  pass "--stale finds a removed checkout's project, and refuses while it runs"
else
  fail "--stale finds a removed checkout's project, and refuses while it runs"
fi
docker rm -f "$fake-c" >/dev/null 2>&1

# 9. A failing listing never reads as "nothing there": with a live run and
# `docker ps` (or `volume ls`) failing, every mode refuses and plans nothing.
docker run -d --name "$fake-c" --label "com.docker.compose.project=$fake" --entrypoint sleep "$image" 300 >/dev/null
for sub in "ps" "volume ls"; do
  for mode in "" --mine --stale; do
    # shellcheck disable=SC2086
    out="$(SHIM_FAIL="$sub" PATH="$shim:$PATH" clean $mode --yes)"
    code=$?
    if [ "$code" -ne 0 ] && grep -q 'failed; refusing' <<<"$out" && ! grep -q 'will remove' <<<"$out"; then
      pass "a failing \`docker $sub\` refuses ${mode:-the full clean}"
    else
      fail "a failing \`docker $sub\` refuses ${mode:-the full clean}"
    fi
  done
done
docker rm -f "$fake-c" >/dev/null 2>&1

# 3. No --yes, no terminal (only when nothing else is live here).
out="$(clean)"
code=$?
if grep -q refusing <<<"$out"; then
  echo "clean-test: no --yes: skipped, something else is live on this machine"
elif [ "$code" -ne 0 ] && grep -q 'pass --yes' <<<"$out"; then
  pass "no --yes, no terminal: refused"
else
  fail "no --yes, no terminal: refused"
fi
exit "$rc"
