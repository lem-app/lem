#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The terminal fidelity corpus (internal/vtfidelity): its two inputs that are
# not written by hand, made again in containers. Neither runs in the gate;
# the gate's Go tests read what is checked in.
#
#   scripts/vt-corpus.sh wasm     # fetch libghostty-vt's published wasm module again, check the
#                                 # release's signature, and compare it with the vendored file
#   scripts/vt-corpus.sh record   # record the corpus again, over testdata/corpus
#
# Network: the image build only. A recording is a live session, so two runs
# differ in timing and in what htop shows. The test pins the manifest's
# checksum and each known difference to its place in a recording, so a new
# recording fails it until both are brought up to date: `record` prints the
# checksum, and scripts/go-test.sh -run TestFidelity ./internal/vtfidelity/
# lists the differences as they now are.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

DIR=internal/vtfidelity/testdata
OUT="$(mktemp -d)"
IIDFILE="$(mktemp)"
CONTAINER="lem-vt-corpus-$$"
cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$OUT" "$IIDFILE"
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

case "${1:-}" in
  wasm)
    lem_builder
    docker buildx build --builder "$LEM_BUILDER" --target wasm --file docker/vt.Dockerfile \
      --output "type=local,dest=$OUT" .
    lem_after_build
    for f in "$OUT"/*.wasm; do
      name="${f##*/}"
      if [ -f "$DIR/$name" ] && cmp -s "$f" "$DIR/$name"; then
        echo "==> $DIR/$name is the published module ($(sha256sum <"$f" | cut -c1-64))"
      else
        cp "$f" "$DIR/$name"
        echo "==> $DIR/$name written ($(sha256sum <"$f" | cut -c1-64)): record it in third_party/vendored.sha256 and THIRD_PARTY_NOTICES.md"
      fi
    done
    cmp -s "$OUT/LICENSE" "$DIR/LICENSE.libghostty-vt" || cp "$OUT/LICENSE" "$DIR/LICENSE.libghostty-vt"
    # The licences of the code linked into the module, from the same tarballs.
    if diff -r "$OUT/licenses" "$DIR/licenses" >/dev/null 2>&1; then
      echo "==> $DIR/licenses holds the release's files"
    else
      rm -rf "$DIR/licenses"
      cp -r "$OUT/licenses" "$DIR/licenses"
      echo "==> $DIR/licenses written: record its files in third_party/vendored.sha256"
    fi
    ;;
  record)
    lem_builder
    docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=vt" \
      --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$IIDFILE" \
      --target record --file docker/vt.Dockerfile --tag "lem-vt-record:local-$LEM_CHECKOUT_ID" .
    IMAGE_ID="$(cat "$IIDFILE")"
    lem_after_build
    # The log goes to stderr, the recordings to stdout as a tar.
    docker run --rm --name "$CONTAINER" --label "$LEM_LABEL=vt" \
      --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
      --network none --security-opt no-new-privileges --hostname box \
      --env LEM_VT_RECORD=/home/user/out \
      "$IMAGE_ID" \
      sh -c 'go test -count=1 -v -run "^TestRecord$" ./internal/vtfidelity/ >&2 && tar -C /home/user/out -c .' >"$OUT/corpus.tar"
    mkdir "$OUT/corpus"
    tar -C "$OUT/corpus" -x -f "$OUT/corpus.tar"
    test -s "$OUT/corpus/corpus.json"
    # Nothing of this machine or its user may be in a recording.
    for word in "$(hostname)" "$(id -un)" "${HOME:-/nonexistent}"; do
      [ "${#word}" -ge 3 ] || continue
      if grep -rlaF -- "$word" "$OUT/corpus"; then
        echo "vt-corpus: a recording holds '$word' of this machine; nothing written" >&2
        exit 1
      fi
    done
    mkdir -p "$DIR/corpus"
    rm -f "$DIR"/corpus/*.rec "$DIR/corpus/corpus.json"
    cp "$OUT"/corpus/*.rec "$OUT/corpus/corpus.json" "$DIR/corpus/"
    ls -l "$DIR/corpus"
    echo "==> manifestSHA256 in internal/vtfidelity/fidelity_test.go: $(sha256sum <"$DIR/corpus/corpus.json" | cut -c1-64)"
    ;;
  *)
    echo "usage: scripts/vt-corpus.sh wasm|record" >&2
    exit 2
    ;;
esac
