#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Runtime specs in sealed boxes, for the inner loop.
#
#   scripts/rt-box.sh own-tab-shell                    # the named specs, on Chromium
#   scripts/rt-box.sh --shards 8 own-tab-shell keybar
#   scripts/rt-box.sh --project webkit own-tab-shell
#   scripts/rt-box.sh                                  # every spec a box can run
#   scripts/rt-box.sh own-tab-shell -- --repeat-each 3 # after --, to Playwright
#
# RT_BOX_CONTEXT=<dir> builds the image from the copy of this checkout in there
# (scripts/faults.sh puts a fault in one).
#
# A box is one container holding the resolver, fakes and runner that
# compose.yaml spreads over four, on an --internal network. The boxes of a run
# share one network: each is an interface of the machine's. Not the merge gate; CI runs runtime-e2e.sh.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"

# Specs a box cannot run, as "<file>=<why>". In a box the browser, the fakes
# and TURN share one address, so a spec that asserts on the path's addresses
# goes here.
BOX_REFUSED=()
# So that it knows when they cannot be counted.
lem_cores_on || true
DEFAULT_SHARDS="$(lem_runners)"

usage() {
  echo "usage: scripts/rt-box.sh [--shards N] [--project chromium|webkit] [-g pattern] [spec ...] [-- playwright args]" >&2
  exit 2
}

shards="${RT_BOX_SHARDS:-$DEFAULT_SHARDS}" project=chromium grep_args=() specs=() extra=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --shards) [ "$#" -ge 2 ] || usage; shards="$2"; shift 2 ;;
    --shards=*) shards="${1#*=}"; shift ;;
    --project) [ "$#" -ge 2 ] || usage; project="$2"; shift 2 ;;
    --project=*) project="${1#*=}"; shift ;;
    -g | --grep) [ "$#" -ge 2 ] || usage; grep_args+=(--grep "$2"); shift 2 ;;
    -h | --help) usage ;;
    --) shift; extra=("$@"); break ;;
    -*) echo "rt-box: unknown option $1 (Playwright's own go after --)" >&2; usage ;;
    *) specs+=("$1"); shift ;;
  esac
done
[[ "$shards" =~ ^[1-9][0-9]*$ ]] || { echo "rt-box: --shards is a positive number, not $shards" >&2; exit 2; }
case "$project" in
  chromium | webkit) ;;
  firefox)
    echo "rt-box: Firefox makes no WebRTC connection in a box (its browser, fake host and TURN server share one address), so its specs cannot run here. Run them on the lem-rt topology: scripts/runtime-e2e.sh --project=firefox ..." >&2
    exit 2
    ;;
  *) echo "rt-box: --project is chromium or webkit, not $project" >&2; exit 2 ;;
esac

# The spec files a filter names, read as Playwright does: a regular expression
# over the path in the box, any :line[:column] taken off.
SPEC_DIR=web/tests-runtime/tests/specs
spec_files() {
  local f="${1%%:[0-9]*}"
  (cd "$SPEC_DIR" && ls -- *.spec.ts) | sed 's#^#/rt/tests/specs/#' | grep -E -- "$f" | sed 's#^/rt/tests/specs/##' || true
}
refused_why() {
  local r
  for r in "${BOX_REFUSED[@]}"; do [ "${r%%=*}" = "$1" ] && { echo "${r#*=}"; return 0; }; done
  return 1
}
if [ "${#specs[@]}" -gt 0 ]; then
  no=0
  for s in "${specs[@]}"; do
    files="$(spec_files "$s")"
    [ -n "$files" ] || { echo "rt-box: no spec file under $SPEC_DIR matches $s" >&2; exit 2; }
    for f in $files; do
      if why="$(refused_why "$f")"; then
        echo "rt-box: $f (matched by $s) cannot run in a box: $why. Run it on the lem-rt topology: scripts/runtime-e2e.sh --project=$project $f" >&2
        no=1
      fi
    done
  done
  [ "$no" = 0 ] || exit 2
  filters=("${specs[@]}")
  all_engines=1
else
  filters=()
  for f in $(cd "$SPEC_DIR" && ls -- *.spec.ts); do
    refused_why "$f" >/dev/null || filters+=("specs/${f//./\\.}\$")
  done
  all_engines="${RT_ALL_ENGINES:-}"
  lem_all_engines_ok rt-box "${grep_args[@]}" "${extra[@]}" || exit 2
fi

say() { printf '==> %s\n' "$*"; }

BOX_ROOT="$REPO_ROOT/web/tests-runtime/box-out"
if [ -n "${RT_BOX_OUT:-}" ]; then
  OUT="$(lem_fresh_out "$RT_BOX_OUT")" || exit 1
else
  BOX_ROOT="$(lem_out_dir "$BOX_ROOT")" || exit 1
  for d in "$BOX_ROOT"/*/; do
    [ -d "$d" ] && [ -f "$d/$LEM_OUT_MARKER" ] || continue
    p="$(cat "$d/.pid" 2>/dev/null || true)"
    if [ -z "$p" ] || ! kill -0 "$p" 2>/dev/null; then rm -rf --one-file-system -- "$d"; fi
  done
  OUT="$(lem_fresh_out "$BOX_ROOT/$$")" || exit 1
fi
echo "$$" >"$OUT/.pid"

IMAGE="lem-rt-box:local-$LEM_CHECKOUT_ID"
NAME="lem-rt-box-$LEM_CHECKOUT_ID-$$"
LABELS=(--label "$LEM_LABEL=runtime" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT")
IIDFILE="$(mktemp)"
started=$SECONDS
lem_builder
mapfile -t DEPS < <(lem_deps_contexts web/tests-runtime/images/Dockerfile)
lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --progress "${LEM_BAKE_PROGRESS:-quiet}" "${LABELS[@]}" "${DEPS[@]}" \
  --iidfile "$IIDFILE" --target box --file web/tests-runtime/images/Dockerfile --tag "$IMAGE" "${RT_BOX_CONTEXT:-.}" >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build
say "image $IMAGE $IMAGE_ID ($((SECONDS - started)) s)"

envs=(-e "CI=${CI:-}" -e "RT_DEBUG=${RT_DEBUG:-}" -e "RT_ALL_ENGINES=$all_engines"
  -e "RT_TERM_RENDERER=${RT_TERM_RENDERER:-}" -e "RT_TERM_ROWS=${RT_TERM_ROWS:-}")
pw=(--project="$project" "${grep_args[@]}" "${extra[@]}" "${filters[@]}")

# The boxes must run every test Playwright lists between them.
listing="$(docker run --rm --network none "${LABELS[@]}" "${envs[@]}" "$IMAGE_ID" \
  sh -c 'cd /rt/tests && exec pnpm exec playwright test --list "$@"' sh "${pw[@]}" 2>&1)" ||
  { printf '%s\n' "$listing" | tail -20 >&2; echo "rt-box: Playwright could not list the tests" >&2; exit 1; }
total="$(sed -nE 's/^Total: ([0-9]+) tests? in .*/\1/p' <<<"$listing")"
if [ -z "$total" ] || [ "$total" = 0 ]; then
  echo "rt-box: no test matches (project $project${grep_args[*]:+, ${grep_args[*]}}${specs[*]:+, ${specs[*]}})" >&2
  exit 1
fi
if [ "$shards" -gt "$total" ]; then
  say "$total test(s): $total box(es), not $shards"
  shards="$total"
fi

boxes=()
cleanup() {
  local rc=$? i
  trap '' INT TERM HUP
  set +e
  for i in "${!boxes[@]}"; do
    lem_ended 60 cp "${boxes[$i]}:/rt/tests/results/." "$OUT/box-$((i + 1))" >/dev/null 2>&1
    # The others would not be answered either.
    [ "$?" != 137 ] || break
  done
  # By name too: one that was being made as the run was stopped.
  # shellcheck disable=SC2046 # ids
  lem_clean "${boxes[@]}" $(lem_ended 30 ps -aq --filter "name=^$NAME-") -- "$NAME"
  jobs -p | xargs -r kill 2>/dev/null
  exit "$rc"
}
trap cleanup EXIT
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP

say "$total test(s) in $shards box(es), $project (output: $OUT)"
# The first box's cores before the network, so that a run with nothing up
# holds nothing while it waits.
lem_cores_browser box "--project=$project"
PART="$REPLY"
lem_cores_take "$PART"
lem_make_network rt-box "$NAME" "${LABELS[@]}"
[ "$(docker network inspect --format '{{.Internal}}' "$NAME")" = true ] || { echo "rt-box: $NAME is not internal" >&2; exit 1; }
logs=() waits=()
for i in $(seq 1 "$shards"); do
  [ "$i" = 1 ] || lem_cores_take "$PART"
  b="$NAME-$i"
  boxes+=("$b")
  shard=()
  [ "$shards" -gt 1 ] && shard=(--fully-parallel "--shard=$i/$shards")
  docker run --detach --name "$b" "${LABELS[@]}" --network "$NAME" --init --shm-size 1g --cpus "$LEM_CORES_CAP" \
    --security-opt no-new-privileges "${envs[@]}" "$IMAGE_ID" \
    sh /usr/local/bin/box-entry.sh "${pw[@]}" "${shard[@]}" >/dev/null
  docker logs --follow "$b" >"$OUT/box-$i.log" 2>&1 &
  logs+=("$!")
  tail -n +1 -F "$OUT/box-$i.log" 2>/dev/null |
    grep --line-buffered -E '^ +(✓|✘|-) +[0-9]+ ' | sed -u "s/^/[$i]/" &
  { docker wait "$b" >"$OUT/box-$i.code" || true; lem_cores_give "$LEM_CORES_SHARE"; } &
  waits+=("$!")
done

failed=0 ran=0
for i in "${!boxes[@]}"; do
  n=$((i + 1))
  wait "${waits[$i]}" || true
  code="$(cat "$OUT/box-$n.code")"
  wait "${logs[$i]}" || true
  k="$(sed -nE 's/^Running ([0-9]+) tests? using.*/\1/p' "$OUT/box-$n.log" | sed -n 1p)"
  ran=$((ran + ${k:-0}))
  if [ "$code" != 0 ]; then
    failed=1
    echo "---- box $n: exit $code, ${k:-0} test(s) (log: $OUT/box-$n.log)" >&2
    awk '/^  1\) /{f=1} f' "$OUT/box-$n.log" | tail -80 >&2
    [ "${k:-0}" != 0 ] || tail -20 "$OUT/box-$n.log" >&2
  fi
done
grep -h -E '^PASSED ONLY ON RETRY:' "$OUT"/box-*.log 2>/dev/null || true
if [ "$ran" != "$total" ]; then
  echo "rt-box: the boxes ran $ran test(s) of the $total listed" >&2
  failed=1
fi
say "rt-box: $([ "$failed" = 0 ] && echo passed || echo FAILED): $ran test(s), $shards box(es), $((SECONDS - started)) s"
exit "$failed"
