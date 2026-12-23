#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# rt-box.sh's verdict over its boxes. Playwright deals a spec whose tests are
# all skipped to one box whole, and may leave the others none. The docker here
# lists $BS/total tests, and box N ends as line N of $BS/boxes says: how many
# it ran (-: it does not say) and its exit code.
BS=/tmp/ht/bs
rm -rf "$BS" && mkdir -p "$BS/bin" web/tests-runtime/tests/specs
touch web/tests-runtime/tests/specs/one.spec.ts
cat >"$BS/bin/docker" <<'EOF'
#!/usr/bin/env bash
B=/tmp/ht/bs
box() { sed -n "${1##*-}p" "$B/boxes" | cut -d' ' -f"$2"; }
case "$1 $*" in
  "run "*--list*) echo "Total: $(cat "$B/total") tests in 2 files" ;;
  "run "*) ;;
  "logs "*) n="$(box "${!#}" 1)"; [ "$n" = - ] || echo "Running $n tests using 1 worker" ;;
  "wait "*) box "${!#}" 2 ;;
  "network network inspect"*.Internal*) echo true ;;
  *) exec /work/bin/docker "$@" ;;
esac
EOF
chmod +x "$BS/bin/docker"
bs_run() { # LISTED, then "RAN CODE" of each box
  fake_reset; echo 'Driver: docker' >"$FAKE/driver"
  echo "$1" >"$BS/total"
  printf '%s\n' "${@:2}" >"$BS/boxes"
  env -u LEM_BUILDER GITHUB_ACTIONS=true LEM_SUBNET_DIR="$BS/subnets" RT_BOX_OUT="$BS/out" PATH="$BS/bin:$PATH" \
    bash scripts/rt-box.sh --shards $(($# - 1)) >"$BS/said" 2>&1
}
bs_red() { ! bs_run "${@:2}" && grep -qF -- "$1" "$BS/said" && grep -q '^==> rt-box: FAILED: ' "$BS/said"; }
check "box shards: boxes that ran every test pass" bs_run 4 "2 0" "2 0"
check "box shards: ... though one had none to run" bs_run 4 "4 0" "0 0" "- 0"
check "box shards: ... and the run says that it passed" grep -q '^==> rt-box: passed: 4 test(s), 3 box(es)' "$BS/said"
check "box shards: a test that no box ran fails" bs_red "the boxes ran 3 test(s) of the 4 listed" 4 "2 0" "1 0"
check "box shards: ... with a box that ran none as well" bs_red "the boxes ran 3 test(s) of the 4 listed" 4 "3 0" "0 0"
check "box shards: a test that two boxes ran fails" bs_red "the boxes ran 5 test(s) of the 4 listed" 4 "3 0" "2 0"
check "box shards: a box that ends badly fails, all its tests run" bs_red "box 2: exit 1, 2 test(s)" 4 "2 0" "2 1"
check "box shards: ... or having run none" bs_red "box 2: exit 1, 0 test(s)" 4 "4 0" "- 1"
rm -rf "$BS" web/tests-runtime
