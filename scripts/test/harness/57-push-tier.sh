#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 13-
# needs: 17-
# needs: 27-flake
# needs: 29-
# needs: 31-
# needs: 56-
# Sourced by scripts/test/harness-test.sh; not run alone.

# A pull request leaves the browser shards to the batch that lands it and to
# the queue. So the queue runs all that the batch's tier runs, job by job as
# the plan and the workflows deal them; a batch is known for one; and the gate
# says what it does not cover.
PT=/tmp/pt
mkdir -p "$PT" "$FS"
# The burn-in is of specs that are in the tree.
printf "test('a', () => {});\n" >"$FS/small.spec.ts"
PT_ONE="cmd/lem/main.go internal/engine/x.go internal/engine/x_darwin.go internal/cp/auth/auth.go internal/cp/adminweb/page.go internal/cp/serve/x.go
cmd/lem-control/main.go internal/control/web/term.js internal/protocol/wire/schema.json internal/units/lem-engine.service internal/install/x.go
internal/release/x.go go.mod protocol/x.json install.sh lem-release.pub README.md THIRD_PARTY_NOTICES.md LICENSE docs/protocol/messages.md docs/x.md
web/dashboard/src/components/MachineView.tsx web/dashboard/src/runtime/x.ts web/dashboard/src/admin/App.tsx web/dashboard/src/test-utils.tsx
web/dashboard/package.json web/tests-runtime/tests/specs/small.spec.ts web/tests-runtime/tests/lib/rt.ts web/tests-runtime/compose.yaml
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
      go | harness | dashboard) echo "$k" ;;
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
check "tiers: the queue runs every job the batch's tier runs, shard for shard" pt_covers "$PCI" "$GY" "$E2Y"
sed 's/ " e2e harness go go_race_cp " / " runtime e2e harness go go_race_cp " /' "$PCI" >"$PCM"
pt_caught() { # what it is caught for, then pt_covers' files
  ! pt_covers "${@:2}" 2>"$PT/why" && grep -q "the queue does not run $1\$" "$PT/why"
}
check "tiers guard: a queue whose whole tier leaves the runtime shards out is caught" pt_caught 'runtime chromium 1' "$PCM" "$GY" "$E2Y"
sed "s/^    if: needs.plan.outputs.runtime == 'true'\$/    if: needs.plan.outputs.runtime == 'true' \&\& github.event_name == 'pull_request'/" "$GY" >"$PT/gate.yml"
check "tiers guard: the runtime shards on a pull request alone are caught" not pt_covers "$PCI" "$PT/gate.yml" "$E2Y"
sed 's/!inputs.all_engines \&\& '"'"'\[/!inputs.all_engines \&\& '"'"'[{"lanes":"chromium:4\/6"},/' "$E2Y" >"$PT/e2e.yml"
check "tiers guard: a queue without one Chromium lane is caught" pt_caught 'e2e chromium:4/6 or smoke' "$PCI" "$GY" "$PT/e2e.yml"

# The push tier: the batch's, without the shards and with nothing else gone.
pt_push() { # ci-paths.sh
  local n
  pt_plans "$PCI" fast "$PT/fast"; pt_plans "$1" push "$PT/push"
  for n in $(seq "$PT_N"); do
    [ "$(grep -vx browsers_later "$PT/push/$n")" = "$(grep -vxE 'runtime|e2e|e2e_cp' "$PT/fast/$n")" ] || return 1
    [ "$(grep -cx browsers_later "$PT/push/$n")" = "$(grep -xE 'runtime|e2e|e2e_cp' "$PT/fast/$n" | head -n 1 | wc -l)" ] || return 1
  done
}
check "tiers: a push runs the batch's tier less the browser shards, and says so where the change needs some" pt_push "$PCI"
sed 's/s\/^(runtime|e2e|e2e_cp)=true/s\/^(runtime|e2e|e2e_cp|burn_in)=true/' "$PCI" >"$PCM"
pt_push_caught() { ! cmp -s "$PCI" "$PCM" && ! pt_push "$PCM"; }
check "tiers guard: a push that drops the burn-in too is caught" pt_push_caught
check "tiers: a push keeps the burn-in of the specs it changes" bhas push "$FS/small.spec.ts"
check "tiers: ... beside CI's own paths too" bhas push "$FS/small.spec.ts" .github/workflows/gate.yml
check "tiers: a push that cannot be planned has no plan" not bash -c 'CI_TIER=push bash scripts/ci-paths.sh no-such-base HEAD 2>/dev/null'

# What a job itself does with the tier: a push's jobs do what a batch's do. The
# tier goes to e2e.yml too, whose call no push plans.
pt_jobs_read() { # gate.yml
  local uses
  uses="$(grep -E "outputs\.tier" "$1" | grep -vxE ' +tier: \$\{\{ (needs\.plan|steps\.paths)\.outputs\.tier \}\}')"
  [ -n "$uses" ] && [ "$(grep -c "^      tier: \${{ needs.plan.outputs.tier }}\$" "$1")" = 1 ] && gate_e2e_tier "$1" &&
    ! grep -vF "needs.plan.outputs.tier == 'fast' || needs.plan.outputs.tier == 'push'" <<<"$uses" | grep . >/dev/null
}
check "tiers: a job that asks for the tier takes a push for what a batch is" pt_jobs_read "$GY"
sed "s/(needs.plan.outputs.tier == 'fast' || needs.plan.outputs.tier == 'push')/needs.plan.outputs.tier == 'fast'/" "$GY" >"$PT/fast-only.yml"
check "tiers guard: a job that does more on a push than on a batch is caught" not pt_jobs_read "$PT/fast-only.yml"

# gate.yml's plan step on a pull request's merge into main, as a runner has it:
# two commits deep. The batch is one rollup.sh built.
ru_world
RU_RED=1 ru "$(ru_at 2)" "$(ru_at 6)" || true
pt_merge() { # a ref of the origin, a name: a checkout of its merge into main
  rg -C "$RU/origin.git" update-ref "refs/pt/$2" "$(rg -C "$RU/origin.git" commit-tree "$1^{tree}" -p refs/heads/main -p "$1" -m "Merge $1 into main")"
  /usr/bin/git init -q "$PT/$2" && /usr/bin/git -C "$PT/$2" fetch -q --depth 2 "file://$RU/origin.git" "refs/pt/$2" &&
    /usr/bin/git -C "$PT/$2" checkout -q FETCH_HEAD && cp -r scripts "$PT/$2/scripts"
}
pt_step() { # checkout, branch, [step]: its tier
  (cd "$PT/$1" && : >"$PT/out" && EVENT=pull_request FULL_LABEL=false HEAD_BRANCH="$2" QUEUE_BASE_REF='' QUEUE_HEAD='' GITHUB_OUTPUT="$PT/out" \
    PATH=/usr/bin:/bin bash "${3:-/tmp/gq-step.sh}" >/dev/null 2>&1) || return 1
  sed -n 's/^tier=//p' "$PT/out"
}
pt_is() { [ "$(pt_step "${@:2}")" = "$1" ]; }
(cd "$RU/work" && rg fetch -q origin engine && rg checkout -q FETCH_HEAD &&
  rg merge -q --no-ff -m "Merge main into engine" "$(rg commit-tree 'main^{tree}' -p main -m later)" &&
  rg push -q origin HEAD:refs/heads/caught-up; rg checkout -q main) 2>/dev/null
pt_merge refs/pull/90/head batch
pt_merge refs/pull/2/head alone
pt_merge refs/heads/caught-up caught-up
rg -C "$RU/origin.git" update-ref refs/heads/titled "$(rg -C "$RU/origin.git" commit-tree 'refs/pull/2/head^{tree}' -p refs/pull/2/head -m "Merge #2: by its title alone")"
pt_merge refs/heads/titled titled
check "plan: a batch rollup.sh built runs the whole fast tier, under any branch name" pt_is fast batch feat/x
check "plan: ... the shards in it" grep -qx runtime=true "$PT/out"
check "plan: a pull request of its own is a push" pt_is push alone feat/x
check "plan: ... with no shard, and the plan says so" bash -c 'grep -qx runtime=false "$1" && grep -qx browsers_later=true "$1"' _ "$PT/out"
check "plan: one that merged main into itself is a push" pt_is push caught-up feat/x
check "plan: a commit with a batch's title that merges nothing is a push" pt_is push titled feat/x
check "plan: a batch's branch runs the whole fast tier whatever its commit" pt_is fast alone land/rollup-1
sed 's/--is-batch HEAD^2/--is-batch HEAD^9/' /tmp/gq-step.sh >"$PT/unread.sh"
check "plan: a head that cannot be read runs the whole fast tier" pt_is fast alone feat/x "$PT/unread.sh"
sed 's/--is-batch HEAD^2/--is-batch HEAD^1/' /tmp/gq-step.sh >"$PT/other.sh"
check "plan guard: a step that asks about another commit is caught" not pt_is fast batch feat/x "$PT/other.sh"
check "plan: the branch reaches the step from the event, in its environment" \
  grep -qxF '          HEAD_BRANCH: ${{ github.event.pull_request.head.ref }}' "$GY"

# The gate names what it does not cover, and takes such a plan from no run
# but a pull request's.
pt_gate() { # event, browsers_later, [step]: as the gate ends; its summary in $PT/summary
  : >"$PT/summary"
  NEEDS="$(jq -c --arg l "$2" '.plan.outputs.browsers_later = $l' <<<"$SVG_NEEDS")" EVENT="$1" GITHUB_STEP_SUMMARY="$PT/summary" \
    PATH=/usr/bin:/bin bash -eo pipefail "${3:-$SVG}" >/dev/null 2>&1
}
pt_told() { pt_gate pull_request true "$@" && grep -q 'browser shards did not run here' "$PT/summary" && [ "$(grep -cE '^- .*`[^`]*scripts/(gate|go-test|e2e)\.sh' "$PT/summary")" = 3 ]; }
check "gate: green on a push, it says the browser shards did not run" pt_told
check "gate: ... and says nothing of them where they did" eval 'pt_gate pull_request false && [ ! -s "$PT/summary" ]'
check "gate: the queue without its browser shards is red" not pt_gate merge_group true
check "gate: a plan that does not say is red" not pt_gate pull_request ""
grep -v 'did not run here' "$SVG" >"$PT/mute.sh"
check "gate guard: a gate that does not say it is caught" not pt_told "$PT/mute.sh"
rm -f "$PCM" "$FS/small.spec.ts"
