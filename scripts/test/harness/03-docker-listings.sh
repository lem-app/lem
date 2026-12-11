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
# Harness tests, section 3: docker-listings.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 3. Docker listings fail closed -----------------------------------------
# A live run of another checkout: project lem-e2e-aaaaaaaa-x-chromium. Its
# containers carry org.lem.checkout=/work/repo, inherited from an image of
# this checkout: the compose directory, not the label, says whose run it is.
fixture_live() {
  fake_reset
  cat >"$FAKE/ps" <<'EOF'
lem-e2e-aaaaaaaa-x-chromium-control-1|running|lem-e2e-aaaaaaaa-x-chromium|/other/checkout/e2e|/work/repo|e2e
lem-e2e-aaaaaaaa-x-chromium-dns-1|running|lem-e2e-aaaaaaaa-x-chromium|/other/checkout/e2e|/work/repo|e2e
EOF
  printf 'lem-e2e-aaaaaaaa-x-chromium\n' >"$FAKE/volumes"
  printf 'lem-e2e-aaaaaaaa-x-chromium\n' >"$FAKE/networks"
  printf 'lem-e2e/control:dev-aaaaaaaa\n' >"$FAKE/tags"
  printf 'sha256:1111\n' >"$FAKE/image_ids"
  printf 'sha256:1111|/other/checkout|lem-e2e/control:dev-aaaaaaaa \n' >"$FAKE/images"
}
clean() { bash scripts/e2e-clean.sh "$@" </dev/null 2>&1; }

fixture_live
out="$(clean --yes)"
code=$?
check "clean: a live run of another checkout refuses the full clean" \
  test "$code" -ne 0 -a "$(removals)" = 0
check "clean: the refusal names it another checkout's (by its compose directory, not an inherited label)" \
  grep -q "chromium-control-1 (ANOTHER CHECKOUT: /other/checkout)" <<<"$out"
# The bundle test's projects run from deploy/<dir>: their checkout is the
# directory above deploy/, never deploy/<dir> itself (which --stale would
# otherwise take for a checkout without .git, and so for a gone one).
fixture_live
printf '%s\n' 'lem-e2e-aaaaaaaa-bundle-x-cp-control-1|running|lem-e2e-aaaaaaaa-bundle-x-cp|/other/checkout/deploy/control|/work/repo|bundle' >>"$FAKE/ps"
out="$(clean --yes)"
check "clean: a bundle project's checkout is the directory above deploy/" \
  grep -q "bundle-x-cp-control-1 (ANOTHER CHECKOUT: /other/checkout)" <<<"$out"
for f in ps volume_ls network_ls image_ls image_inspect; do
  for mode in "" --mine --stale; do
    for act in --yes --dry-run; do
      fixture_live
      # shellcheck disable=SC2086
      out="$(FAKE_FAIL=$f clean $mode $act)"
      code=$?
      # Not every mode makes every listing (scoped modes skip the full tag
      # list); a listing it makes must fail it, and nothing may go.
      if grep -q "^${f/_/ }" "$FAKE/calls" || [ "$f" = ps ]; then
        if [ "$code" -ne 0 ] && [ "$(removals)" = 0 ] && grep -q 'failed; refusing' <<<"$out" && ! grep -q 'will remove' <<<"$out"; then
          ok "clean ${mode:-(full)} $act: a failing \`docker ${f/_/ }\` refuses, removes nothing"
        else
          bad "clean ${mode:-(full)} $act: a failing \`docker ${f/_/ }\` refuses, removes nothing  [rc=$code removals=$(removals)]"
        fi
      fi
    done
  done
done
# buildx history failing counts as a live build (only with a builder of ours:
# here there is none, so the full clean must still not remove the live run).
fixture_live
: >"$FAKE/ps"
out="$(FAKE_FAIL=buildx_history clean --yes)"
check "clean: sanity: nothing live, the fake records removals" test "$(removals)" != 0

# The image guard: a failing ps fails it.
check "guard: lem_check_images fails when docker ps fails" \
  bash -c '. scripts/lib/build.sh; ! FAKE_FAIL=ps lem_check_images "" lem-e2e-x 2>/dev/null'
# The teardown: a failing listing is a failed teardown, and removes nothing.
fake_reset
check "teardown: a failing listing fails it" bash -c '. scripts/lib/build.sh; ! FAKE_FAIL=volume_ls lem_teardown_project lem-e2e-x 2>/dev/null'
check "teardown: ... and removes nothing but compose's own down" test "$(grep '^REMOVAL' "$FAKE/calls" | grep -vc 'compose' || true)" = 0
# The runtime harness's check for another checkout's lem-rt: fails closed,
# and is not fooled by a long listing (no SIGPIPE path).
fake_reset
printf "d:%s\n" "$REPO/web/tests-runtime" >"$FAKE/ps_wd"
check "rt: only this checkout's lem-rt running: not foreign" bash -c '. scripts/lib/build.sh; ! lem_foreign_running lem-rt /work/repo/web/tests-runtime'
{ for i in $(seq 1 5000); do echo d:/other/checkout/web/tests-runtime; done; } >"$FAKE/ps_wd"
# Under pipefail, as in runtime-e2e.sh.
check "rt: another checkout's lem-rt running (long listing): foreign" bash -c 'set -o pipefail; . scripts/lib/build.sh; lem_foreign_running lem-rt /work/repo/web/tests-runtime'
printf 'd:\n' >"$FAKE/ps_wd"
check "rt: a lem-rt container without a compose directory: foreign" bash -c '. scripts/lib/build.sh; lem_foreign_running lem-rt /work/repo/web/tests-runtime'
check "rt: docker ps failing: treated as in use" bash -c 'set -o pipefail; . scripts/lib/build.sh; FAKE_FAIL=ps lem_foreign_running lem-rt /work/repo/web/tests-runtime 2>/dev/null'
# The runtime lock: held elsewhere, it is waited for at most WAIT seconds,
# then refused (not waited for forever); free, it is taken.
# -o: only flock itself holds it, so killing flock releases it.
flock -o -x /tmp/rt.lock sleep 60 &
holder=$!
sleep 1
start=$SECONDS
timeout 30 bash -c '. scripts/lib/build.sh; lem_take_lock /tmp/rt.lock 2 "a test holder" >/dev/null 2>&1'
code=$?
check "rt lock: held elsewhere, refused after its timeout (not hung)" test "$code" = 1 -a $((SECONDS - start)) -lt 20
kill "$holder" 2>/dev/null
wait "$holder" 2>/dev/null
check "rt lock: free, taken" timeout 10 bash -c '. scripts/lib/build.sh; lem_take_lock /tmp/rt.lock 2 "nobody" >/dev/null'

# The subnets in use (e2e.sh's pick_subnet): a network removed between the
# listing and its inspect is skipped; a failing listing, or a failing
# inspect of a network still there, fails.
fake_reset
printf 'n1\nn2\nn3\n' >"$FAKE/nets"
printf 'n1 172.30.40.0/24\nn3 10.0.0.0/8\n' >"$FAKE/net_subnets"
: >"$FAKE/nets_left"
subnets="$(bash -c '. scripts/lib/build.sh; lem_used_subnets' 2>/dev/null)"
check "subnets: a network gone since the listing is skipped, the rest read" \
  test "$subnets" = "$(printf '172.30.40.0/24\n10.0.0.0/8')"
printf 'n2\n' >"$FAKE/nets_left"
check "subnets: an inspect failing for a network still listed fails" bash -c '. scripts/lib/build.sh; ! lem_used_subnets >/dev/null 2>&1'
check "subnets: a failing listing fails" bash -c '. scripts/lib/build.sh; ! FAKE_FAIL=network_ls lem_used_subnets >/dev/null 2>&1'

