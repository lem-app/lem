#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether the Lock page still does what it did: all that it shows, asks and
# keeps, in every situation of one machine, in seeded ones of several and along
# seeded journeys, written down for two commits and compared. Not whether any of
# it is right: the tests say that.
#
#   scripts/lock-same.sh            # this checkout against its merge base with origin/main
#   scripts/lock-same.sh <commit>   # against this one
#
# The records are made by this checkout's web/dashboard/src/lock/same.test.ts and
# its helpers, on both trees, in the dashboard image and with no network. The
# first record that differs is printed field by field, base first.
#
# A difference is refused, unless a commit since the base says what it changes:
# a line "Lock-Answers: <digest> <what a person sees now, and why>" at the end of
# its message. The digest is of the records that differ and what each is now, and
# this script prints it, so a line allows that very difference and no other. It
# goes with how many records are compared (below): take it from a run of CI's
# size, LEM_LOCK_SAME_SEEDED=4000 LEM_LOCK_SAME_JOURNEYS=300.
#
# LEM_LOCK_SAME_SEEDED (40000) and LEM_LOCK_SAME_JOURNEYS (2000) are how many
# seeded situations and journeys are compared, beside all 18304 of one machine.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args files "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"

base="$(git rev-parse --verify --quiet "${1:-$(git merge-base origin/main HEAD)}^{commit}")" ||
  { echo "lock-same: $1 is no commit here" >&2; exit 2; }
SEEDED="${LEM_LOCK_SAME_SEEDED:-40000}" JOURNEYS="${LEM_LOCK_SAME_JOURNEYS:-2000}"

TREE=(web/dashboard internal/control/web internal/protocol/wire/schema.json protocol)
WRITERS=(web/dashboard/src/lock/same.test.ts web/dashboard/src/test-lock.ts web/dashboard/src/test-lock-table.ts
  web/dashboard/src/test-lock-journeys.ts web/dashboard/src/test-still.ts)

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/tree"
git archive "$base" -- "${TREE[@]}" | tar -xf - -C "$WORK/tree"
tar -cf - "${WRITERS[@]}" | tar -xf - -C "$WORK/tree"

image() { # context, tag
  lem_build_retry docker buildx build --load -q --label org.lem.harness=dashboard --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
    -f "$1/web/dashboard/Dockerfile" -t "$2:local-$LEM_CHECKOUT_ID" "$1"
}
was="$(image "$WORK/tree" lem-dashboard-base)"
is="$(image . lem-dashboard)"

# As many vitest at once as the run got cores, each with its share of the records.
# One before them, for they share what Vite makes of the packages as it starts.
ALL='pnpm exec vitest run -t "^none$" src/lock/same.test.ts >/tmp/log 2>&1 || { cat /tmp/log >&2; exit 1; }
d="$(mktemp -d)"; n="$VITEST_MAX_WORKERS"; k=0
while [ "$k" -lt "$n" ]; do
  { LOCK_SAME_OUT="$d/$k" LOCK_SAME_PART="$k/$n" pnpm exec vitest run --maxWorkers 1 src/lock/same.test.ts >"$d/$k.log" 2>&1 ||
    { cat "$d/$k.log" >&2; : >"$d/failed"; }; } &
  k=$((k + 1))
done
wait
[ ! -e "$d/failed" ] || exit 1
grep -h "^\(machines\|journey\) [0-9]*: \| / .*: " "$d"/*.log >&2
cat "$d"/*[0-9] | sort -k 2'
ONE='LOCK_SAME_OUT=/tmp/one pnpm exec vitest run --maxWorkers 1 src/lock/same.test.ts >/tmp/log 2>&1 || { cat /tmp/log >&2; exit 1; }
cat /tmp/one'
records() { # image
  lem_dashboard_run --env LOCK_SAME_SEEDED="$SEEDED" --env LOCK_SAME_JOURNEYS="$JOURNEYS" "$1" sh -c "$ALL"
}
record() { # image, name
  lem_dashboard_run --env LOCK_SAME_ONLY="$2" "$1" sh -c "$ONE"
}

echo "==> base ${base:0:12}, with this checkout's writers of the records"
SECONDS=0
records "$was" >"$WORK/was"
echo "==> $(wc -l <"$WORK/was") records of the base in ${SECONDS}s"
SECONDS=0
records "$is" >"$WORK/is"
echo "==> $(wc -l <"$WORK/is") records of this checkout in ${SECONDS}s"

if grep '^failed ' "$WORK/is" >"$WORK/failed"; then
  echo "lock-same: $(wc -l <"$WORK/failed") records could not be made here, the first of them:" >&2
  head -3 "$WORK/failed" >&2
  echo "lock-same: what each says is above. The base has $(grep -c '^failed ' "$WORK/was" || true) such." >&2
  exit 1
fi
if cmp -s "$WORK/was" "$WORK/is"; then
  echo "==> the same: $(sha256sum <"$WORK/is" | cut -c1-16)"
  exit 0
fi

{ diff "$WORK/was" "$WORK/is" || true; } | sed -n 's/^> //p' >"$WORK/now"
digest="$(sha256sum <"$WORK/now" | cut -c1-16)"
cut -d ' ' -f 2- <"$WORK/now" >"$WORK/differ"
first="$(head -1 "$WORK/differ")"
echo "==> $(wc -l <"$WORK/differ") records differ. The first: $first"
record "$was" "$first" >"$WORK/one-was"
record "$is" "$first" >"$WORK/one-is"
diff -U 4 --label "base: $first" --label "here: $first" "$WORK/one-was" "$WORK/one-is" | head -200 || true
echo "==> more of them:"
sed -n '2,12s/^/    /p' "$WORK/differ"

said="$(git log --format='%(trailers:key=Lock-Answers,valueonly)' "$base..HEAD" | sed -n "s/^$digest  *\([^ ]\)/\1/p")"
if [ -n "$said" ]; then
  echo "==> changed on purpose, by the commits since the base ($digest):"
  sed 's/^/    /' <<<"$said"
  exit 0
fi
echo "lock-same: the Lock page does something else than at the base. If that is meant, say what in a line \"Lock-Answers: $digest <what a person sees now, and why>\" at the end of a commit's message; else the change has a fault." >&2
exit 1
