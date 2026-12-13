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
# Harness tests, section 13: ci-paths.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 13. scripts/ci-paths.sh fails closed ----------------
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
check "ci-paths: docker/release* runs the installers" has installer docker/release-test.Dockerfile
check "ci-paths: the control plane gets its e2e set" has e2e_cp internal/cp/auth/auth.go
check "ci-paths: the control plane gets -race on its packages" has go_race_cp cmd/lem-control/main.go
check "ci-paths: the control plane alone: no WebKit/Firefox e2e" lacks e2e_full internal/cp/store/store.go
check "ci-paths: the control plane alone: no smoke lane (its set is bigger)" lacks e2e internal/cp/store/store.go
check "ci-paths: a dashboard page: the smoke lane, not the full tier" bash -c '[ "$1" = "dashboard e2e plan_ok runtime " ]' _ "$(plan web/dashboard/src/components/MachineView.tsx)"
for f in web/dashboard/package.json web/dashboard/pnpm-lock.yaml web/dashboard/tab.html web/dashboard/index.html \
  web/dashboard/vite.tab.config.ts web/dashboard/src/lib/root-lock.ts web/dashboard/src/lib/open-resource.ts \
  web/dashboard/src/components/dialogs/AddApp.tsx internal/control/web/term.js; do
  check "ci-paths: $f runs WebKit and Firefox" has runtime_full "$f"
done
for k in go_full e2e_full installer macos bundle; do
  check "ci-paths: the engine runs $k" has "$k" cmd/lem/main.go
done
check "ci-paths: an engine change is not 'full'" lacks full cmd/lem/main.go
check "ci-paths: an engine change: go_full's job, not the gate's go job too" lacks go cmd/lem/main.go
check "ci-paths: tmux code (go_full's own): no gate go job" lacks go internal/engine/resources/internal/tmux/tmux.go
check "ci-paths: an engine change runs no harness job of its own (go_full's job has them)" lacks harness cmd/lem/main.go scripts/check-terms.sh
check "ci-paths: everything runs go_full, not the gate's go job" bash -c '[[ " $1 " == *" go_full "* && " $1 " != *" go "* ]]' _ "$EVERYTHING"
check "ci-paths: the control plane alone still gets the gate's go job" has go internal/cp/store/store.go
for f in .claude/settings.json scripts/hooks/host-guard.sh scripts/check-license-headers.sh scripts/check-migration-pins.sh \
  scripts/check-terms.sh; do
  check "ci-paths: $f runs the harness tests alone" bash -c '[ "$1" = "harness plan_ok " ]' _ "$(plan "$f")"
done
check "ci-paths: a check script beside Go code: go runs the harness tests, no job of its own" \
  bash -c '[[ " $1 " == *" go "* && " $1 " != *" harness "* ]]' _ "$(plan scripts/check-terms.sh internal/cp/auth/auth.go)"
check "ci-paths: a check script beside an unknown path still runs everything" is_all scripts/check-terms.sh newdir/x
for k in go installer; do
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
for f in deploy/bin/lem-staging-pull deploy/bin/lem-promote deploy/bin/lem-deploy.sh deploy/bin/lem-green; do
  check "ci-paths: $f runs the harness tests (in go)" has go "$f"
  check "ci-paths: $f runs the bundle" has bundle "$f"
done
check "ci-paths: the staging tests run everything" is_all scripts/test/staging-test.sh
check "ci-paths: publish-main.yml runs everything" is_all .github/workflows/publish-main.yml
# A rename lists both paths (--no-renames), in a real repository.
G=/tmp/cp-git
gitr() { /usr/bin/git -C "$G" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
mkdir -p "$G/internal/cp/x" "$G/docs"
gitr init -q
echo 'package x' >"$G/internal/cp/x/x.go"
echo '# notes' >"$G/docs/notes.md"
gitr add -A && gitr commit -q -m base
gitr mv internal/cp/x/x.go docs/x.md
gitr commit -q -m 'move out of internal/'
rename_plan() { (cd "$G" && PATH=/usr/bin:/bin bash /work/repo/scripts/ci-paths.sh HEAD^ HEAD) | sed -n 's/=true$//p' | sort | tr '\n' ' '; }
check "ci-paths: a rename out of internal/ (into an inert path) still runs Go and the control plane's set" \
  bash -c '[[ " $1 " == *" e2e_cp "* && " $1 " == *" go "* ]]' _ "$(rename_plan)"
gitr mv docs/notes.md attic.txt
gitr commit -q -m 'rename to an unknown path'
check "ci-paths: a rename to an unknown path runs everything" bash -c '[ "$1" = "$2" ]' _ "$(rename_plan)" "$EVERYTHING"
# A broken diff (an unknown base) fails the plan: no plan_ok.
check "ci-paths: an unknown base fails, with no plan" bash -c '! (cd "$1" && PATH=/usr/bin:/bin bash /work/repo/scripts/ci-paths.sh no-such-base HEAD 2>/dev/null | grep -q plan_ok)' _ "$G"

