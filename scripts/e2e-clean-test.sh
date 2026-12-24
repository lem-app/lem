#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The guards of scripts/e2e-clean.sh against the real Docker, each with
# E2E_CLEAN_NOOP=1 so that even a broken guard removes nothing. Needs a Lem
# harness image (run a harness first) and Lem's builder.
#
#   scripts/e2e-clean-test.sh

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args none "$@"
# Lem's builder even on a CI runner, which otherwise builds on the daemon's
# own: its guards are what this tests.
export LEM_BUILDER_OWN=1
# Nor does what a runner has free on its disk decide them.
export LEM_DISK_MIN=0
# No release is built on it, so on a runner it may use the cache of Docker Hub.
export LEM_HUB_MIRROR=1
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
# The alpine the harness Dockerfiles pin, so it is in the builder's cache.
base='alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc'
buildkit='moby/buildkit:buildx-stable-1'
fake="lem-e2e-cleantest$suffix"
rtfake="lem-rt-$LEM_CHECKOUT_ID-cleantest$suffix-1"
other="notlem-cleantest$suffix"
rc=0
pass() { echo "clean-test: $1: ok"; }
fail() { echo "clean-test: $1: FAILED" >&2; rc=1; }
clean() { E2E_CLEAN_NOOP=1 scripts/e2e-clean.sh "$@" </dev/null 2>&1; }

real_docker="$(type -P docker)"
shim="$(mktemp -d)"
cat >"$shim/docker" <<EOF
#!/usr/bin/env bash
# A shim for test 9: fails the subcommand in SHIM_FAIL, passes the rest on.
case "\$1 \${2:-}" in "\$SHIM_FAIL "* | "\$SHIM_FAIL") echo "shim: docker \$* fails" >&2; exit 1 ;; esac
exec "$real_docker" "\$@"
EOF
chmod +x "$shim/docker"

cleanup() {
  trap '' INT TERM HUP
  lem_clean "$fake-c" "$other-c"
  lem_ended 30 volume rm "$rtfake-v" >/dev/null 2>&1
  [ -n "${build:-}" ] && kill "$build" 2>/dev/null
  # No recursive delete: the one file, then the empty directory.
  rm -f "$shim/docker" && rmdir "$shim"
}
trap cleanup EXIT
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP

# 1. Another checkout's live topology.
docker run -d --name "$fake-c" --label "com.docker.compose.project=$fake" --entrypoint sleep "$image" 300 >/dev/null
out="$(clean --yes)"
code=$?
if [ "$code" -ne 0 ] && grep -q refusing <<<"$out" && grep -q "$fake-c" <<<"$out"; then pass "live harness container refused"; else fail "live harness container refused"; fi
docker rm -f "$fake-c" >/dev/null 2>&1
# 1b. A runtime topology this checkout left, a volume and no container:
# --mine lists it.
docker volume create --label "com.docker.compose.project=$rtfake" "$rtfake-v" >/dev/null
out="$(clean --mine --dry-run)"
if grep -qxF "  $rtfake" <<<"$out"; then pass "--mine lists this checkout's runtime project"; else fail "--mine lists this checkout's runtime project"; fi
docker volume rm "$rtfake-v" >/dev/null 2>&1

# 4. A project that is not Lem's is never listed.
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
  docker buildx history ls --builder "$LEM_BUILDER" 2>/dev/null | grep -w Running >/dev/null && break
  sleep 1
done
out="$(clean --yes)"
code=$?
if [ "$code" -ne 0 ] && grep -q refusing <<<"$out" && grep -q Running <<<"$out"; then pass "running build refused"; else fail "running build refused"; fi
kill "$build" 2>/dev/null
wait "$build" 2>/dev/null
build=

# 5. A tag that is not Lem's on a Lem image is kept, and the image with it.
docker tag "$image" "notlem/cleantest$suffix:x"
out="$(clean --dry-run)"
if grep -A100 'and keeps' <<<"$out" | grep "notlem/cleantest$suffix:x" >/dev/null &&
  ! sed -n '/image tags/,/untagged/p' <<<"$out" | grep "notlem/cleantest$suffix" >/dev/null; then
  pass "a non-Lem tag on a Lem image is kept"
else
  fail "a non-Lem tag on a Lem image is kept"
fi
docker image rm "notlem/cleantest$suffix:x" >/dev/null 2>&1

# 6. A LEM_BUILDER these scripts did not create is kept.
out="$(LEM_BUILDER=default clean --dry-run)"
if grep -q 'not created by these scripts' <<<"$out" && ! sed -n '/^builder (with/,/^[a-z]/p' <<<"$out" | grep '^  default' >/dev/null; then
  pass "a builder not created here is kept"
else
  fail "a builder not created here is kept"
fi

# 7. A harness container that starts while the question is open is seen.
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

# 8. Another, gone checkout's live topology: the full clean refuses, --mine
# ignores it, --stale lists it and refuses while it runs.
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

# 9. A failing listing never reads as "nothing there".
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

# 3. No --yes, no terminal; only when nothing else is live here.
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
