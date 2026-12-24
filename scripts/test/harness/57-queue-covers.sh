#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 17-
# needs: 27-flake
# Sourced by scripts/test/harness-test.sh; not run alone.

# The queue runs all that a pull request's Gate runs, job by job as the plan and
# the workflows deal them.
PT=/tmp/pt
mkdir -p "$PT" "$FS"
# The burn-in is of specs that are in the tree.
printf "test('a', () => {});\n" >"$FS/small.spec.ts"
PT_ONE="cmd/lem/main.go internal/engine/x.go internal/engine/x_darwin.go internal/cp/auth/auth.go internal/cp/adminweb/page.go internal/cp/serve/x.go
cmd/lem-control/main.go internal/control/web/term.js internal/protocol/wire/schema.json internal/units/lem-engine.service internal/install/x.go
internal/release/x.go go.mod protocol/x.json install.sh lem-release.pub README.md THIRD_PARTY_NOTICES.md LICENSE docs/protocol/messages.md docs/x.md
web/dashboard/src/components/MachineView.tsx web/dashboard/src/runtime/x.ts web/dashboard/src/admin/App.tsx web/dashboard/src/test-utils.tsx
web/dashboard/src/lock/core.ts web/dashboard/faults/lock.json web/dashboard/package.json web/tests-runtime/tests/specs/small.spec.ts web/tests-runtime/tests/lib/rt.ts web/tests-runtime/compose.yaml
e2e/tests/specs/x.spec.ts e2e/compose.yaml e2e/installer/cases.sh e2e/macos/x.sh deploy/bin/lem-green deploy/coturn/x deploy/pins.env
docker/go.Dockerfile docker/release-test.Dockerfile scripts/release-build.sh scripts/check-docs.sh scripts/gate.sh .github/workflows/e2e.yml newdir/x"
PT_TWO="internal/cp/adminweb/page.go web/dashboard/src/components/MachineView.tsx web/dashboard/src/components/sharing/ShareDialog.tsx
web/tests-runtime/tests/lib/rt.ts e2e/tests/specs/x.spec.ts deploy/pins.env docker/go.Dockerfile scripts/check-docs.sh README.md THIRD_PARTY_NOTICES.md"
{
  for f in $PT_ONE; do echo "$f"; done
  for f in $PT_TWO; do for g in $PT_TWO; do [[ ! "$f" < "$g" ]] || echo "$f $g"; done; done
} >"$PT/changes"
PT_N="$(wc -l <"$PT/changes")"
pt_classes() { # each pattern a suite or a class is chosen by has a path in the list
  local v re
  for v in $(sed -nE 's/^(SUITES|CLASSES)="(.*)"$/\2/p' scripts/ci-paths.sh); do
    re="$(sed -nE "s/^$v='(.*)'\$/\1/p" scripts/ci-paths.sh)"
    [ -n "$re" ] && tr ' ' '\n' <"$PT/changes" | grep -E "$re" >/dev/null || { echo "no path for $v" >&2; return 1; }
  done
}
check "tiers: the changes compared reach every suite and class of ci-paths.sh" pt_classes

pt_plans() { # ci-paths.sh, tier, directory: every change's true keys, a file each
  mkdir -p "$3"
  # shellcheck disable=SC2016
  seq "$PT_N" | xargs -P 8 -n 1 bash -c 'sed -n "$4p" /tmp/pt/changes | tr " " "\n" >"$3/$4.in"
    CI_TIER="$2" bash "$1" --files "$3/$4.in" | sed -n "s/=true\$//p" >"$3/$4"' _ "$1" "$2" "$3"
}
pt_shards() { # gate.yml: its Chromium shards, none where the job's condition or matrix is another
  local j
  j="$(awk '/^  runtime:$/ {p = 1; print; next} p && /^  [^ ]/ {exit} p' "$1")"
  grep -qxF "    if: needs.plan.outputs.runtime == 'true'" <<<"$j" && ! grep -qE '^ +(exclude|include):' <<<"$j" || return 0
  sed -nE 's/^        shard: \[(.*)\]$/\1/p' <<<"$j" | tr -d ' ' | tr ',' '\n'
}
pt_jobs() { # a plan, tier, event, gate.yml, e2e.yml: what it runs, one a line
  local k full=false
  ! grep -qx e2e_full "$1" || full=true
  while read -r k; do
    case "$k" in
      runtime) pt_shards "$4" | sed 's/^/runtime chromium /' ;;
      e2e_cp) e2e_lanes "$5" "$2" "$3" "$full" | tr ' ' '\n' | sed 's/^/e2e /' ;;
      # The smoke lane's specs, or the six Chromium shards that deal out every spec.
      e2e) if [ "$2" = fast ]; then printf 'e2e chromium:%s/6 or smoke\n' 1 2 3 4 5 6; else echo smoke; fi ;;
      go | harness | dashboard | lock_net) echo "$k" ;;
      go_full) printf 'go\nharness\n' ;;
    esac
  done <"$1"
}
pt_covers() { # ci-paths.sh, gate.yml, e2e.yml: the queue runs all that the fast tier runs, for every change
  local n l
  pt_plans "$1" fast "$PT/fast"; pt_plans "$1" queue "$PT/queue"
  for n in $(seq "$PT_N"); do
    grep -qx plan_ok "$PT/fast/$n" && grep -qx plan_ok "$PT/queue/$n" || return 1
    pt_jobs "$PT/fast/$n" fast pull_request "$2" "$3" >"$PT/f"
    pt_jobs "$PT/queue/$n" queue merge_group "$2" "$3" >"$PT/q"
    while read -r l; do
      grep -qxF "$l" "$PT/q" || { [[ "$l" == *" or smoke" ]] && grep -qxF -e smoke -e "${l% or smoke}" "$PT/q"; } ||
        { echo "$(sed -n "${n}p" "$PT/changes"): the queue does not run $l" >&2; return 1; }
    done <"$PT/f"
  done
  # Not green over nothing.
  cat "$PT"/fast/* | grep -x e2e_cp >/dev/null && [ "$(pt_shards "$2" | wc -l)" = 8 ]
}
PCI=scripts/ci-paths.sh PCM=scripts/pt-ci-paths.sh
check "tiers: the queue runs every job the pull request's tier runs, shard for shard" pt_covers "$PCI" "$GY" "$E2Y"
sed 's/ " e2e harness go go_race_cp " / " runtime e2e harness go go_race_cp " /' "$PCI" >"$PCM"
pt_caught() { # what it is caught for, then pt_covers' files
  ! pt_covers "${@:2}" 2>"$PT/why" && grep -q "the queue does not run $1\$" "$PT/why"
}
check "tiers guard: a queue whose whole tier leaves the runtime shards out is caught" pt_caught 'runtime chromium 1' "$PCM" "$GY" "$E2Y"
sed "s/^    if: needs.plan.outputs.runtime == 'true'\$/    if: needs.plan.outputs.runtime == 'true' \&\& github.event_name == 'pull_request'/" "$GY" >"$PT/gate.yml"
check "tiers guard: the runtime shards on a pull request alone are caught" not pt_covers "$PCI" "$PT/gate.yml" "$E2Y"
sed 's/!inputs.all_engines \&\& '"'"'\[/!inputs.all_engines \&\& '"'"'[{"lanes":"chromium:4\/6"},/' "$E2Y" >"$PT/e2e.yml"
check "tiers guard: a queue without one Chromium lane is caught" pt_caught 'e2e chromium:4/6 or smoke' "$PCI" "$GY" "$PT/e2e.yml"

rm -f "$PCM" "$FS/small.spec.ts"
