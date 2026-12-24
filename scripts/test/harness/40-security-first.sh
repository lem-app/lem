#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 13-
# Sourced by scripts/test/harness-test.sh; not run alone.

# A change to security code runs all of that code's own security tests before
# it merges. Each security class of the table, the suites that hold its tests,
# and paths of it: written here a second time, so that a suite taken out of a
# row, or a path moved to a lighter one, fails until this list says so too.
SF_CLASSES='release|go race-engine harness installer macos|install.sh lem-release.pub internal/release/archive.go internal/install/update.go internal/units/lem-engine.service scripts/release/package.sh scripts/release-build.sh docker/release.Dockerfile e2e/installer/cases.sh internal/engine/pty/pty_darwin.go
relay-config|go harness e2e samesite probe cut bundle|deploy/coturn/turnserver.conf deploy/pins.env
deploy|go harness bundle|deploy/nginx/lem.conf deploy/bin/lem-green deploy/control/compose.yaml deploy/host/provision.sh internal/deploytest/a.go
ci|go harness smoke|.github/workflows/full.yml scripts/ci-table.txt scripts/ci-paths.sh scripts/main-open.sh docker/go.Dockerfile .claude/settings.json
lock-go|web go race-cp race-engine page page-ffwk smoke lock|internal/protocol/lock/chain.go internal/engine/gate/gate.go internal/engine/host/lock.go internal/cp/live/locks.go cmd/lem/lock.go
lock|web page page-ffwk smoke lock|web/dashboard/src/lock/core.ts web/dashboard/src/components/lock/UnlockCard.tsx web/dashboard/src/lib/root-lock.ts web/dashboard/src/components/settings/LockPage.tsx e2e/tests/specs/lock-base.spec.ts
frames-go|web go race-cp page page-ffwk e2e samesite ffwk lock|internal/cp/serve/csp.go
frames|web page page-ffwk e2e samesite ffwk lock|web/dashboard/index.html web/dashboard/tab.html web/dashboard/vite.tab.config.ts web/dashboard/package.json web/dashboard/pnpm-lock.yaml web/dashboard/src/main.tsx web/dashboard/src/runtime/frame-host.ts web/dashboard/src/session/a.ts web/dashboard/src/tab/main.tsx web/dashboard/src/api/client.ts web/dashboard/src/admin/App.tsx web/dashboard/src/components/sharing/ShareDialog.tsx web/dashboard/src/components/settings/SharingPage.tsx web/dashboard/src/components/own-tab/OwnTab.tsx web/dashboard/src/components/workspace/OpenAsk.tsx web/dashboard/src/lib/open-resource.ts internal/control/web/lem-frame.js internal/control/web/app-frame.js internal/control/web/device-shim.js
wire|web go race-cp race-engine race-holder page page-ffwk e2e probe cut lock|internal/protocol/wire/msg.go protocol/vectors/a.json go.mod go.sum
control-plane|go race-cp e2e samesite ffwk probe cut lock|internal/cp/auth/oidc.go internal/cp/authz/authz.go internal/cp/token/token.go internal/cp/signing/sign.go internal/cp/live/permit.go internal/cp/sealed/a.go internal/cp/turn/a.go internal/cp/relay/a.go internal/cp/adminweb/page.go internal/cp/apackagenotyetwritten/x.go cmd/lem-control/main.go
engine|go race-engine race-holder e2e probe cut lock|internal/engine/host/control.go internal/engine/enroll/enroll.go internal/engine/tlstrust/a.go internal/agentplugin/opencode/tui.js internal/agentsetup/link.go cmd/lem/main.go
viewer|web go page page-ffwk smoke|internal/control/web/viewer.js internal/control/web/markdown.js internal/control/web/svg.js internal/control/web/paths.js internal/control/web/agent-diff.js internal/control/web/vendor/a.js
terminal|web go page page-ffwk smoke|internal/control/web/term.js internal/control/web/term.html internal/control/web/keybar.js internal/control/web/dictation.js internal/control/web/agent-ask.js internal/control/web/agent-decide.js
sign-in|web page page-ffwk e2e ffwk|web/dashboard/src/components/ProviderButtons.tsx web/dashboard/src/components/SecurityLists.tsx web/dashboard/src/components/settings/SignIns.tsx web/dashboard/src/components/settings/SignInProviders.tsx web/dashboard/src/components/settings/SecurityPage.tsx web/dashboard/src/components/settings/ThisBrowser.tsx web/dashboard/src/lib/router.ts web/dashboard/src/lib/arming.ts
machine|web page page-ffwk e2e ffwk|web/dashboard/src/machine/link.ts web/dashboard/src/machine/operate.ts web/dashboard/src/components/dialogs/AddMachineDialog.tsx web/dashboard/src/components/UpdateMachine.tsx web/dashboard/src/components/MachineNotices.tsx web/dashboard/src/lib/machine-update.ts web/dashboard/src/lib/add-link.ts'
sf_ok() ( # the table, [one class alone]
  local name want paths f s i kinds=() names=() asks=() res=()
  [ "$(awk '$1 == "class" && $3 == "security" {print $2}' "$1" | sort -u)" = "$(cut -d'|' -f1 <<<"$SF_CLASSES" | sort)" ] ||
    { echo "the security classes are not those pinned" >&2; return 1; }
  while read -r _ f s want name; do names+=("$f") kinds+=("$s") asks+=(",$want,") res+=("$name"); done < <(grep '^class ' "$1")
  while IFS='|' read -r name want paths; do
    [ -z "${2:-}" ] || [ "$2" = "$name" ] || continue
    for f in $paths; do
      for i in "${!res[@]}"; do ! [[ "$f" =~ ${res[i]} ]] || break; done
      [ "${names[i]} ${kinds[i]}" = "$name security" ] || { echo "$f is not of class $name" >&2; return 1; }
      for s in $want; do [[ "${asks[i]}" == *",$s,"* ]] || { echo "$f does not run $s" >&2; return 1; }; done
    done
  done <<<"$SF_CLASSES"
)
sf_planner_ok() { # ci-paths.sh reads the table so too: a path of each class
  local name want paths got s
  while IFS='|' read -r name want paths; do
    got=" $(suites "${paths%% *}") "
    for s in $want; do
      [[ "$got" == *" $s "* ]] || { echo "${paths%% *} is not planned $s" >&2; return 1; }
    done
  done <<<"$SF_CLASSES"
}
check "security first: each security class runs every suite of its own before the merge" sf_ok scripts/ci-table.txt
check "security first: ... as ci-paths.sh plans it" sf_planner_ok
sf_plant() { # sed script on the table, what it is caught for, [the class to look at]
  sed -E "$1" scripts/ci-table.txt >"$CP/sf-table"
  ! cmp -s scripts/ci-table.txt "$CP/sf-table" && ! sf_ok "$CP/sf-table" "${3:-}" 2>"$CP/sf-why" && grep -q "$2" "$CP/sf-why"
}
# Each suite of each class, taken out of its rows, one at a time.
sf_each() {
  local name want s
  while IFS='|' read -r name want _; do
    for s in $want; do
      sf_plant "/^class $name +security /s/(security +([^ ]*,)?)$s([ ,])/\\1none\\3/" "does not run $s\$" "$name" ||
        { echo "$name without $s is not caught: $(cat "$CP/sf-why")" >&2; return 1; }
    done
  done <<<"$SF_CLASSES"
}
check "security first guard: any suite taken out of any security row is caught" sf_each
check "security first guard: a security class made open is caught" sf_plant 's/^(class engine +)security/\1open/' 'not those pinned'
check "security first guard: an open row put before the security ones is caught" sf_plant '/^class release /i\class easy open - ^internal/' 'is not of class'
check "security first guard: a path taken out of its class's pattern is caught" sf_plant 's/\|session\|/|/' 'is not of class'

# What a security class runs is read first by an independent review.
for f in internal/cp/auth/oidc.go web/dashboard/src/lock/core.ts internal/engine/gate/gate.go deploy/nginx/lem.conf; do
  check "security first: $f is reviewed first" sorted_as reviewed "$f"
done

# Every end-to-end spec there is runs in a lane, or no suite above holds it.
sf_projects() { # playwright.config.ts: name and pattern of each project
  tr '\n' ' ' <"$1" | grep -oE "name: '[a-z]+', +(//[^/]*)?testMatch: /[^ ]+/[,]" | sed -E "s/name: '([a-z]+)'.*testMatch: \/(.*)\/,\$/\1 \2/"
}
sf_e2e_ok() { # the specs' folder, playwright.config.ts
  local f re hit
  [ "$(sf_projects "$2" | wc -l)" -ge 7 ] || { echo "the projects could not be read" >&2; return 1; }
  for f in "$1"/*.spec.ts; do
    hit=0
    while read -r _ re; do ! [[ "/${f##*/}" =~ ${re//\\\//\/} ]] || hit=1; done < <(sf_projects "$2")
    [ "$hit" = 1 ] || { echo "${f##*/} runs in no project" >&2; return 1; }
  done
}
check "security first: every end-to-end spec is in a project of playwright.config.ts" sf_e2e_ok /work/e2e-src/tests/specs /work/e2e-src/tests/playwright.config.ts
rm -rf "$CP/specs" && cp -r /work/e2e-src/tests/specs "$CP/specs" && : >"$CP/specs/unheld.spec.ts"
check "security first guard: a spec no project takes is caught" not sf_e2e_ok "$CP/specs" /work/e2e-src/tests/playwright.config.ts
