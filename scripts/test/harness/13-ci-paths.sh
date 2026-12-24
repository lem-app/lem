#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# plan PATH...: the true keys for a change of those paths, sorted, one line.
CP=/tmp/cp
mkdir -p "$CP"
plan() {
  printf '%s\n' "$@" >"$CP/files"
  bash scripts/ci-paths.sh --files "$CP/files" | sed -n 's/=true$//p' | sort | tr '\n' ' '
}
EVERYTHING="$(CI_FULL=1 bash scripts/ci-paths.sh | sed -n 's/=true$//p' | sort | tr '\n' ' ')"
is_all() { [ "$(plan "$@")" = "$EVERYTHING" ]; }
has() { # key, then paths: the plan for them holds key
  local k="$1"
  shift
  [[ " $(plan "$@") " == *" $k "* ]]
}
lacks() { ! has "$@"; }
check "ci-paths: everything includes full and plan_ok" bash -c '[[ " $1 " == *" full "* && " $1 " == *" plan_ok "* ]]' _ "$EVERYTHING"
check "ci-paths: an unknown top-level path runs everything" is_all newdir/file.txt
check "ci-paths: a Go file outside the known roots runs everything" is_all pkg/new/thing.go
check "ci-paths: a workflow edit runs everything" is_all .github/workflows/plan.yml
check "ci-paths: runtime-e2e.yml alone runs everything, Chromium included" is_all .github/workflows/runtime-e2e.yml
check "ci-paths: an issue template runs everything (all of .github/)" is_all .github/ISSUE_TEMPLATE/bug_report.yml
check "ci-paths: ci-paths.sh itself runs everything" is_all scripts/ci-paths.sh
check "ci-paths: gate.sh runs everything" is_all scripts/gate.sh
check "ci-paths: scripts/lib runs everything" is_all scripts/lib/build.sh
check "ci-paths: a harness script runs everything" is_all scripts/runtime-e2e.sh
check "ci-paths: the harness tests run everything" is_all scripts/test/harness-test.sh
check "ci-paths: a doc-only change runs nothing" bash -c '[ "$1" = "plan_ok " ]' _ "$(plan docs/operations/deploy.md CONTRIBUTING.md docs/assets/lem-black.svg)"
check "ci-paths: README.md runs Go (the release key test reads it)" has go README.md
check "ci-paths: docs/protocol runs Go (the schema test reads it)" has go docs/protocol/messages.md
check "ci-paths: THIRD_PARTY_NOTICES.md (shipped in every tarball) runs the bundle" has bundle THIRD_PARTY_NOTICES.md
check "ci-paths: THIRD_PARTY_NOTICES.md runs the installers" has installer THIRD_PARTY_NOTICES.md
check "ci-paths: THIRD_PARTY_NOTICES.md runs the macOS installer" has macos_installer THIRD_PARTY_NOTICES.md
check "ci-paths: LICENSE runs the installers" has installer LICENSE
check "ci-paths: a release script runs the installers and the release pipeline" has installer scripts/release-build.sh
check "ci-paths: scripts/release/ runs the macOS installer" has macos_installer scripts/release/package.sh
# A release carries the unit templates: a change to one alone runs every suite that builds or installs one.
for f in internal/units/lem-engine.service internal/units/gg.lem.engine.plist; do
  for k in go_full installer bundle macos_installer; do
    check "ci-paths: $f alone runs $k" has "$k" "$f"
  done
done
check "ci-paths: docker/release* runs the installers" has installer docker/release-test.Dockerfile
check "ci-paths: the control plane gets its e2e set" has e2e_cp internal/cp/auth/auth.go
check "ci-paths: the control plane gets -race on its packages" has go_race_cp internal/cp/cptest/cp.go
check "ci-paths: the control plane alone: no WebKit/Firefox e2e" lacks e2e_full internal/cp/adminweb/page.go
check "ci-paths: the control plane alone: no smoke lane (its set is bigger)" lacks e2e internal/cp/adminweb/page.go
check "ci-paths: a dashboard page: the smoke lane, not the full tier" bash -c '[ "$1" = "dashboard e2e plan_ok runtime " ]' _ "$(plan web/dashboard/src/components/MachineView.tsx)"
for f in web/dashboard/src/lock/core.ts web/dashboard/src/components/lock/standing.ts web/dashboard/src/test-lock.ts \
  web/dashboard/faults/lock.json web/tests-runtime/tests/specs/lock-store.spec.ts \
  web/dashboard/src/api/operations.ts web/dashboard/src/machine/operate.ts scripts/lock-same.sh; do
  check "ci-paths: $f puts the planted faults to the tests of Lock" has lock_net "$f"
done
for f in web/dashboard/src/components/MachineView.tsx web/dashboard/src/App.tsx web/dashboard/pnpm-lock.yaml \
  cmd/lem/main.go internal/engine/x.go internal/cp/live/x.go internal/control/web/term.js scripts/lib/build.sh newdir/file.txt; do
  check "ci-paths: $f does not" lacks lock_net "$f"
done
check "ci-paths: a Lock page beside what runs everything does" has lock_net newdir/file.txt web/dashboard/src/lock/core.ts
for f in web/dashboard/package.json web/dashboard/pnpm-lock.yaml web/dashboard/tab.html web/dashboard/index.html \
  web/dashboard/vite.tab.config.ts web/dashboard/src/lib/root-lock.ts web/dashboard/src/lib/open-resource.ts \
  web/dashboard/term-page.ts \
  web/dashboard/src/components/dialogs/AddApp.tsx internal/control/web/term.js; do
  check "ci-paths: $f runs WebKit and Firefox" has runtime_full "$f"
done
for k in go_full e2e_full installer macos bundle; do
  check "ci-paths: the engine runs $k" has "$k" cmd/lem/main.go
done
# The lock lane is in the queue's full tier alone. Home shows Lock's cards.
for f in web/dashboard/src/lock/core.ts web/dashboard/src/components/lock/UnlockCard.tsx \
  web/dashboard/src/components/pages/HomePage.tsx; do
  check "ci-paths: $f in the queue is the whole full tier" has full "$f"
done
check "ci-paths: an engine change in the queue is the whole full tier (40-queue-full.sh)" has full cmd/lem/main.go
check "ci-paths: an engine change: go_full's job, not the gate's go job too" lacks go cmd/lem/main.go
check "ci-paths: the Go test image (go_full's own): no gate go job" lacks go docker/go.Dockerfile
check "ci-paths: an engine change runs no harness job of its own (go_full's job has them)" lacks harness cmd/lem/main.go scripts/check-doc-refs.sh
check "ci-paths: everything runs go_full, not the gate's go job" bash -c '[[ " $1 " == *" go_full "* && " $1 " != *" go "* ]]' _ "$EVERYTHING"
check "ci-paths: the control plane alone still gets the gate's go job" has go internal/cp/adminweb/page.go
for f in .claude/settings.json scripts/hooks/host-guard.sh scripts/check-license-headers.sh scripts/check-migration-pins.sh \
  scripts/check-doc-refs.sh; do
  check "ci-paths: $f runs the harness tests alone" bash -c '[ "$1" = "harness plan_ok " ]' _ "$(plan "$f")"
done
check "ci-paths: a check script beside Go code: go, and the harness tests' job beside it" \
  bash -c '[[ " $1 " == *" go "* && " $1 " == *" harness "* ]]' _ "$(plan scripts/check-doc-refs.sh internal/cp/adminweb/page.go)"
for f in internal/cp/adminweb/page.go internal/cp/cptest/cp.go README.md; do
  check "ci-paths: $f: the harness tests' job wherever the gate's go job runs" bash -c '[[ " $1 " == *" go "* && " $1 " == *" harness "* ]]' _ "$(plan "$f")"
done
check "ci-paths: a check script beside an unknown path still runs everything" is_all scripts/check-doc-refs.sh newdir/x
for k in go_full installer; do
  check "ci-paths: lem-release.pub runs $k (and so the release pipeline)" has "$k" lem-release.pub
done
for f in web/dashboard/src/components/sharing/ShareDialog.tsx web/dashboard/src/admin/App.tsx \
  web/dashboard/src/tab/main.tsx web/dashboard/admin.html; do
  check "ci-paths: $f gets the control plane's e2e set" has e2e_cp "$f"
done
check "ci-paths: the dashboard's sharing code needs no -race pass" lacks go_race_cp web/dashboard/src/components/sharing/ShareDialog.tsx
check "ci-paths: the frame runtime needs no -race pass" lacks go_race_cp internal/control/web/term.js
# The deploy scripts staging and lem-promote run are tested here
# (scripts/test/staging-test.sh): go runs these tests, and the bundle.
# In the queue deploy/bin is the control plane's, so go_full's job runs them.
for f in deploy/bin/lem-staging-pull deploy/bin/lem-promote deploy/bin/lem-deploy.sh deploy/bin/lem-green; do
  check "ci-paths: $f runs the harness tests (in go_full)" has go_full "$f"
  check "ci-paths: $f runs the bundle" has bundle "$f"
done
for f in deploy/test/world.yaml deploy/test/peers.yaml; do
  check "ci-paths: $f runs the harness tests, and the bundle" eval 'has harness "$f" && has bundle "$f"'
done
check "ci-paths: the staging tests run everything" is_all scripts/test/staging-test.sh
check "ci-paths: publish-main.yml runs everything" is_all .github/workflows/publish-main.yml
# A rename lists both paths (--no-renames), in a real repository.
CP_GIT=/tmp/cp-git
gitr() { /usr/bin/git -C "$CP_GIT" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
mkdir -p "$CP_GIT/internal/cp/x" "$CP_GIT/docs"
gitr init -q
echo 'package x' >"$CP_GIT/internal/cp/x/x.go"
echo '# notes' >"$CP_GIT/docs/notes.md"
gitr add -A && gitr commit -q -m base
gitr mv internal/cp/x/x.go docs/x.md
gitr commit -q -m 'move out of internal/'
rename_plan() { (cd "$CP_GIT" && PATH=/usr/bin:/bin bash /work/repo/scripts/ci-paths.sh HEAD^ HEAD) | sed -n 's/=true$//p' | sort | tr '\n' ' '; }
check "ci-paths: a rename out of internal/ (into an inert path) still runs Go and the control plane's set" \
  bash -c '[[ " $1 " == *" e2e_cp "* && " $1 " == *" go_full "* ]]' _ "$(rename_plan)"
gitr mv docs/notes.md attic.txt
gitr commit -q -m 'rename to an unknown path'
check "ci-paths: a rename to an unknown path runs everything" bash -c '[ "$1" = "$2" ]' _ "$(rename_plan)" "$EVERYTHING"
# A name git would put in quotes is read as it is.
mkdir -p "$CP_GIT/web/dashboard/src/components" && echo x >"$CP_GIT/web/dashboard/src/components/Caf"$'\303\251\\".tsx'
gitr add -A && gitr commit -q -m 'a name with more than ASCII, a quote and a backslash'
check "ci-paths: a name git quotes gets the plan of its folder" bash -c '[ -n "$1" ] && [ "$1" = "$2" ]' _ "$(rename_plan)" "$(plan web/dashboard/src/components/Cafe.tsx)"
gitr update-ref refs/remotes/origin/main HEAD~1
own_plan() { (cd "$CP_GIT" && PATH=/usr/bin:/bin bash /work/repo/scripts/ci-paths.sh) | sed -n 's/=true$//p' | sort | tr '\n' ' '; }
check "ci-paths: ... in a checkout too" bash -c '[ -n "$1" ] && [ "$1" = "$2" ]' _ "$(own_plan)" "$(plan web/dashboard/src/components/Cafe.tsx)"
gitr reset -q --soft HEAD~1 && gitr rm -q -r --cached web
check "ci-paths: ... and not yet added" bash -c '[ -n "$1" ] && [ "$1" = "$2" ]' _ "$(own_plan)" "$(plan web/dashboard/src/components/Cafe.tsx)"
odd_plan() { # name: the plan of a commit that adds it
  gitr reset -q --hard && gitr clean -qfd && mkdir -p "$(dirname "$CP_GIT/$1")" && echo x >"$CP_GIT/$1" && gitr add -A && gitr commit -q -m odd
  (cd "$CP_GIT" && PATH=/usr/bin:/bin LC_ALL=C.UTF-8 bash /work/repo/scripts/ci-paths.sh HEAD^ HEAD) | sed -n 's/=true$//p' | sort | tr '\n' ' '
}
check "ci-paths: a line break in a name does not make a check's own test of what is none" test "$(odd_plan $'scripts/check-a.sh\nREADME.md')" = "$EVERYTHING"
gitr update-ref refs/remotes/origin/main HEAD && echo x >"$CP_GIT/scripts/check-b.sh"$'\nREADME.md'
check "ci-paths: ... nor of a file not yet added" test "$(own_plan)" = "$EVERYTHING"
check "ci-paths: a name that is not UTF-8 gets the plan of its folder" bash -c '[ -n "$1" ] && [ "$1" = "$2" ]' _ "$(odd_plan $'web/tests-runtime/lib/\377.go')" "$(plan web/tests-runtime/lib/a.go)"
# A broken diff (an unknown base) fails the plan: no plan_ok.
check "ci-paths: an unknown base fails, with no plan" bash -c '! (cd "$1" && PATH=/usr/bin:/bin bash /work/repo/scripts/ci-paths.sh no-such-base HEAD 2>/dev/null | grep -q plan_ok)' _ "$CP_GIT"


fplan() {
  printf '%s\n' "$@" >"$CP/files"
  CI_TIER=fast bash scripts/ci-paths.sh --files "$CP/files" | sed -n 's/=true$//p' | sort | tr '\n' ' '
}
FAST_ALL="$(CI_FULL=1 CI_TIER=fast bash scripts/ci-paths.sh | sed -n 's/=true$//p' | sort | tr '\n' ' ')"
fis_all() { [ "$(fplan "$@")" = "$FAST_ALL" ]; }
fhas() { local k="$1"; shift; [[ " $(fplan "$@") " == *" $k "* ]]; }
flacks() { ! fhas "$@"; }
FULL_TIER="runtime_full e2e_full go_full bundle installer macos macos_installer"
no_full_tier() { local k p; p=" $1 "; for k in $FULL_TIER; do [[ "$p" != *" $k "* ]] || return 1; done; }
check "ci-paths fast: everything is the gate tier whole, with no full-tier suite and no race pass" bash -c '[ "$1" = "dashboard e2e e2e_cp full go harness plan_ok risky runtime " ]' _ "$FAST_ALL"
check "ci-paths fast: the full-ci label's everything is still the full tier" bash -c '[[ " $1 " == *" go_full "* && " $1 " == *" macos_installer "* ]]' _ "$EVERYTHING"
for f in .github/workflows/gate.yml scripts/ci-paths.sh scripts/lib/build.sh newdir/file.txt pkg/new/thing.go; do
  check "ci-paths fast: $f runs the whole fast tier" fis_all "$f"
done
for f in cmd/lem/main.go internal/control/web/term.js web/dashboard/package.json e2e/tests/smoke.spec.ts web/tests-runtime/x.ts \
  deploy/bin/lem-green install.sh internal/engine/x_darwin.go e2e/macos/x.sh docker/go.Dockerfile; do
  check "ci-paths fast: $f asks for no full-tier suite" no_full_tier "$(fplan "$f")"
done
check "ci-paths fast: the engine still runs go, and the harness tests beside it" bash -c '[[ " $1 " == *" go "* && " $1 " == *" harness "* ]]' _ "$(fplan cmd/lem/main.go)"
# What a full-tier suite folded in comes back: the smoke lane (inside
# e2e_full's set). The race pass does not: it is the queue's proof.
check "ci-paths queue: the engine and the control plane: the race pass is go_full's" bash -c '[[ " $1 " == *" go_full "* && " $1 " != *" go_race_cp "* ]]' _ "$(plan cmd/lem/main.go internal/cp/auth/auth.go)"
check "ci-paths queue: the frame runtime: e2e_full, no smoke lane" bash -c '[[ " $1 " == *" e2e_full "* && " $1 " != *" e2e "* ]]' _ "$(plan web/dashboard/src/runtime/x.ts)"
check "ci-paths fast: the frame runtime: the smoke lane comes back" bash -c '[[ " $1 " == *" e2e "* && " $1 " != *" e2e_cp "* ]]' _ "$(fplan web/dashboard/src/runtime/x.ts)"
# A pull request's control-plane change: the smoke lane beside e2e_cp's
# Chromium shards, no race pass. The queue's plan for the same change keeps
# the race pass (or go_full's whole one) and e2e_cp, whose call there runs
# every lane but Firefox and WebKit.
for f in internal/cp/auth/auth.go cmd/lem-control/main.go internal/cp/store/store.go internal/cp/adminweb/page.go; do
  check "ci-paths fast: $f: e2e_cp and the smoke lane, no race pass" bash -c '[[ " $1 " == *" e2e_cp "* && " $1 " == *" e2e "* && " $1 " != *" go_race_cp "* ]]' _ "$(fplan "$f")"
  # The control plane is the whole full tier in the queue, but its admin
  # pages, test helpers and test identity provider (40-queue-full.sh).
  [ "$f" = internal/cp/adminweb/page.go ] || continue
  check "ci-paths queue: $f: e2e_cp and the race pass still" bash -c '[[ " $1 " == *" e2e_cp "* && " $1 " == *" go_race_cp "* && " $1 " != *" go_full "* ]]' _ "$(plan "$f")"
done
for f in web/dashboard/src/components/sharing/ShareDialog.tsx web/dashboard/src/admin/App.tsx internal/control/web/term.js; do
  check "ci-paths fast: $f: e2e_cp and the smoke lane" bash -c '[[ " $1 " == *" e2e_cp "* && " $1 " == *" e2e "* ]]' _ "$(fplan "$f")"
done
# Every path list the fast tier would give the race pass for (a control-plane
# Go package): the queue runs it, alone or in go_full.
race_in_queue() { local p; p="$(plan "$@")"; [[ " $p " == *" go_race_cp "* || " $p " == *" go_full "* ]]; }
for f in internal/cp/auth/auth.go cmd/lem-control/main.go "internal/cp/x.go cmd/lem/main.go" "internal/cp/x.go go.mod" "internal/cp/x.go internal/engine/x.go"; do
  # shellcheck disable=SC2086 # several paths in one word
  check "ci-paths queue: $f: the race pass runs (go_race_cp or go_full)" race_in_queue $f
  # shellcheck disable=SC2086
  check "ci-paths fast: $f: no race pass" flacks go_race_cp $f
done
check "ci-paths fast: everything asks for no race pass" bash -c '[[ " $1 " != *" go_race_cp "* ]]' _ "$FAST_ALL"
tier_of() { printf '%s\n' "$2" >"$CP/files"; CI_TIER="$1" bash scripts/ci-paths.sh --files "$CP/files" | sed -n 's/^tier=//p'; }
check "ci-paths: the plan names its tier (fast)" test "$(tier_of fast internal/cp/x.go)" = fast
check "ci-paths: the plan names its tier (queue)" test "$(tier_of queue internal/cp/x.go)" = queue
check "ci-paths: everything names its tier" test "$(CI_FULL=1 CI_TIER=fast bash scripts/ci-paths.sh | sed -n 's/^tier=//p')" = fast
check "ci-paths fast: a check script runs the harness tests alone" bash -c '[ "$1" = "harness plan_ok " ]' _ "$(fplan scripts/check-doc-refs.sh)"
check "ci-paths fast: a dashboard page is the same as the queue's" bash -c '[ "$1" = "$2" ]' _ "$(fplan web/dashboard/src/components/MachineView.tsx)" "$(plan web/dashboard/src/components/MachineView.tsx)"
check "ci-paths fast: a doc-only change runs nothing" bash -c '[ "$1" = "plan_ok " ]' _ "$(fplan docs/operations/deploy.md)"
check "ci-paths: no tier named is the queue's (the larger)" bash -c '[ "$1" = "$2" ]' _ "$(plan cmd/lem/main.go)" \
  "$(printf 'cmd/lem/main.go\n' >"$CP/files"; CI_TIER=queue bash scripts/ci-paths.sh --files "$CP/files" | sed -n 's/=true$//p' | sort | tr '\n' ' ')"
# The dashboard's unit tests and helpers: its check alone, in both tiers.
for f in web/dashboard/src/components/workspace/workspace.test.tsx web/dashboard/src/test-utils.tsx \
  web/dashboard/src/runtime/frame-host.test.ts web/dashboard/src/admin/pages/Machines.test.tsx web/dashboard/src/test-layout.ts; do
  check "ci-paths queue: $f runs the dashboard check alone" bash -c '[ "$1" = "dashboard plan_ok " ]' _ "$(plan "$f")"
  check "ci-paths fast: $f runs the dashboard check alone" bash -c '[ "$1" = "dashboard plan_ok " ]' _ "$(fplan "$f")"
done
# Narrow: a helper below src/, a name that only looks like a test, or a
# test outside src/ is product code (or unknown).
for f in web/dashboard/src/runtime/test-helpers.ts web/dashboard/src/lib/testing.ts web/dashboard/src/runtime/frame-host.test.ts.snap \
  web/dashboard/src/test-utils.css web/dashboard/scripts/x.test.ts web/dashboard/src/components/workspace/Panes.tsx; do
  check "ci-paths queue: $f is not test-only" bash -c '[ "$1" != "dashboard plan_ok " ]' _ "$(plan "$f")"
done
check "ci-paths queue: a test beside the frame runtime it tests runs the full tier" has runtime_full \
  web/dashboard/src/runtime/frame-host.test.ts web/dashboard/src/runtime/frame-host.ts
check "ci-paths fast: a test beside a dashboard page is the page's plan" bash -c '[ "$1" = "$2" ]' _ \
  "$(fplan web/dashboard/src/test-utils.tsx web/dashboard/src/components/MachineView.tsx)" "$(fplan web/dashboard/src/components/MachineView.tsx)"
check "ci-paths: a test file beside an unknown path still runs everything" is_all web/dashboard/src/test-utils.tsx newdir/x
# The runtime and e2e suites' code runs the dashboard check (its imports of
# dashboard tests are refused there), in both tiers; their other files do not.
for f in web/tests-runtime/tests/lib/rt.ts e2e/tests/lib/lem.ts web/tests-runtime/fakecp/server.mjs e2e/tests/specs/x.spec.ts; do
  check "ci-paths queue: $f runs the dashboard check" has dashboard "$f"
  check "ci-paths fast: $f runs the dashboard check" fhas dashboard "$f"
done
for f in web/tests-runtime/README.md e2e/compose.yaml e2e/probe/probe.go; do
  check "ci-paths: $f does not run the dashboard check" lacks dashboard "$f"
done
# DASH_TEST_ONLY and check-rules.mjs's TEST_ONLY_ERE (a POSIX ERE, which
# JavaScript reads the same) give each path the same verdict.
TO_ERE="$(sed -n "s/^const TEST_ONLY_ERE = '\(.*\)';\$/\1/p" web/dashboard/scripts/check-rules.mjs | sed 's/\\\\/\\/g')"
check "ci-paths: check-rules.mjs's TEST_ONLY_ERE is found" test -n "$TO_ERE"
same_verdict() {
  local rules=no planner=no
  if [[ "${1#web/dashboard/}" =~ $TO_ERE ]]; then rules=yes; fi
  if [ "$(plan "$1")" = "dashboard plan_ok " ] || [ "$(fplan "$1")" = "dashboard plan_ok " ]; then planner=yes; fi
  [ "$rules" = "$planner" ]
}
for f in src/App.test.tsx src/a/b/c.test.ts src/test-utils.tsx src/test-x.ts src/test-.ts src/x/test-y.ts src/x.test.js \
  src/x.test.ts.snap src/x.test src/test-utils.css src/xtest-a.ts src/lib/a.ts src/runtime/a.test.tsx src/a.test.tsx/b.ts \
  src/a.spec.ts; do
  check "ci-paths: the planner and check-rules agree on web/dashboard/$f" same_verdict "web/dashboard/$f"
done
for k in harness dashboard; do
  check "ci-paths: check-rules.mjs runs $k" has "$k" web/dashboard/scripts/check-rules.mjs
done
bad_tier() { ! CI_TIER=slow bash scripts/ci-paths.sh --files "$CP/files" 2>/dev/null | grep plan_ok >/dev/null; }
check "ci-paths: an unknown tier fails, with no plan" bad_tier
