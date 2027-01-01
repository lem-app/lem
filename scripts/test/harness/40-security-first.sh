#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 13-
# Sourced by scripts/test/harness-test.sh; not run alone.

# A change to security code runs all of that code's own security tests before
# it merges. Each security class of the table, the suites that hold its tests,
# and paths of it: written here a second time, so that a suite taken out of a
# row, or a path moved to a lighter one, fails until this list says so too.
SF_CLASSES='release-build|go race-engine harness installer macos bundle|internal/release/archive.go scripts/release/package.sh scripts/release-build.sh scripts/test/release-publish-test.sh
release|go race-engine harness installer macos|install.sh lem-release.pub internal/install/update.go internal/units/lem-engine.service internal/canary/a.go scripts/installer-test.sh docker/release.Dockerfile docker/installer.Dockerfile docker/macos-x e2e/installer/cases.sh e2e/macos/install.sh internal/engine/pty/pty_darwin.go
relay-config|go harness e2e samesite probe cut bundle|deploy/coturn/turnserver.conf deploy/pins.env
deploy|go harness bundle|deploy/nginx/lem.conf deploy/bin/lem-green deploy/control/compose.yaml deploy/host/provision.sh internal/deploytest/a.go scripts/bundle-test.sh
pipeline|every|scripts/ci-table.txt scripts/ci-paths.sh scripts/ci-stands.sh scripts/queue-entries.sh scripts/main-open.sh scripts/ci-main-red.sh scripts/ci-full-green.sh .github/workflows/gate.yml .github/workflows/full.yml
ci-static|harness|.github/workflows/ci.yml
ci-web|web harness|.github/workflows/dashboard.yml
ci-lock-net|lock-net harness|.github/workflows/lock-net.yml scripts/faults.sh scripts/lock-same.sh
ci-go|go race-cp race-engine race-holder harness|.github/workflows/go.yml
ci-page|page page-ffwk harness|.github/workflows/runtime-e2e.yml
ci-e2e|e2e probe samesite cut lock ffwk harness|.github/workflows/e2e.yml
ci-bundle|bundle harness|.github/workflows/bundle.yml
ci-installer|installer harness|.github/workflows/installer.yml
ci-macos|macos harness|.github/workflows/macos.yml .github/workflows/macos-installer.yml
ci|go harness smoke|.github/workflows/release-check.yml scripts/queue.sh scripts/gate.sh docker/go.Dockerfile .claude/settings.json
lock-go|web go race-cp race-engine page page-ffwk smoke lock|internal/protocol/lock/chain.go internal/engine/gate/gate.go internal/engine/host/lock.go internal/cp/live/locks.go
lock-cli|web go race-cp race-engine page page-ffwk smoke lock macos|cmd/lem/lock.go cmd/lem/lock_test.go
lock|web page page-ffwk smoke lock lock-net|web/dashboard/src/lock/core.ts web/dashboard/src/components/lock/UnlockCard.tsx web/dashboard/src/lib/root-lock.ts web/dashboard/src/components/settings/LockPage.tsx e2e/tests/specs/lock-base.spec.ts e2e/tests/lib/lock.ts e2e/tests/lib/passkeys.ts
frames-go|web go race-cp page page-ffwk e2e samesite ffwk lock bundle|internal/cp/serve/csp.go
lock-calls|web page page-ffwk e2e samesite ffwk lock cut lock-net|web/dashboard/src/api/operations.ts
frames-go-reads|web go page page-ffwk e2e samesite ffwk lock cut lock-net|web/dashboard/src/runtime/connection.ts
frames|web page page-ffwk e2e samesite ffwk lock cut|web/dashboard/index.html web/dashboard/tab.html web/dashboard/admin.html web/dashboard/vite.config.ts web/dashboard/vite.tab.config.ts web/dashboard/term-page.ts web/dashboard/package.json web/design-system/package.json web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml web/dashboard/src/main.tsx web/dashboard/src/App.tsx web/dashboard/src/SignedOut.tsx web/dashboard/src/runtime/frame-host.ts web/dashboard/src/session/a.ts web/dashboard/src/tab/main.tsx web/dashboard/src/api/client.ts web/dashboard/src/admin/App.tsx web/dashboard/src/components/own-tab/OwnTab.tsx web/dashboard/src/components/sharing/ShareDialog.tsx web/dashboard/src/components/pages/TabOpenPage.tsx web/dashboard/src/components/settings/SharingPage.tsx web/dashboard/src/components/workspace/CopyAsk.tsx web/dashboard/src/components/workspace/LinkAsk.tsx web/dashboard/src/components/workspace/OpenAsk.tsx web/dashboard/src/components/workspace/Panes.tsx web/dashboard/src/components/workspace/conn.ts web/dashboard/src/components/workspace/keys.ts web/dashboard/src/lib/config.ts web/dashboard/src/lib/own-tab.ts web/dashboard/src/lib/open-resource.ts web/dashboard/src/lib/sharing.ts web/dashboard/src/lib/share-store.ts internal/control/web/lem-frame.js internal/control/web/app-frame.js internal/control/web/device-shim.js internal/control/web/ws-shim.js internal/control/web/label-sw.js internal/control/web/clear.js internal/control/web/machine.js internal/control/web/open-stream.js internal/control/web/connection.js internal/control/web/runtime-common.js
deps|web go race-cp race-engine race-holder page page-ffwk e2e probe cut lock samesite ffwk bundle installer macos harness|go.mod go.sum
wire|web go race-cp race-engine race-holder page page-ffwk e2e probe cut lock samesite ffwk lock-net|internal/protocol/wire/msg.go protocol/vectors/a.json protocol/vectors/lock-moves-v1.json
sign-in-page|web go race-cp e2e samesite ffwk probe cut lock bundle|internal/cp/auth/outcome.go
control-plane|go race-cp e2e samesite ffwk probe cut lock bundle|internal/cp/auth/oidc.go internal/cp/authz/authz.go internal/cp/token/token.go internal/cp/signing/sign.go internal/cp/live/permit.go internal/cp/sealed/a.go internal/cp/turn/a.go internal/cp/relay/a.go internal/cp/adminweb/page.go internal/cp/apackagenotyetwritten/x.go cmd/lem-control/main.go
engine-install|go race-engine race-holder e2e probe cut lock installer macos|cmd/lem/install.go cmd/lem/main.go cmd/lem/enroll.go cmd/lem/holder.go cmd/lem/plugin.go cmd/lem/open.go cmd/lem/selfupdate.go internal/engine/resources/update.go internal/engine/resources/ptyholder/client.go internal/engine/resources/internal/hostuser/account.go internal/engine/resources/selfupdate/selfupdate.go internal/agentsetup/link.go internal/agentplugin/opencode/tui.js
engine-mac|go race-engine race-holder e2e probe cut lock macos|cmd/lem/engine.go cmd/lem/enginelog.go internal/engine/pty/pty.go internal/engine/resources/manager.go internal/engine/resources/internal/loopback/guard.go internal/engine/resources/internal/loopback/pcblist.go internal/engine/resources/internal/loopback/discover.go internal/engine/resources/internal/loopback/create.go internal/engine/resources/internal/peer/peer.go internal/engine/resources/opener/opener.go internal/engine/resources/screen/linear_heap.go
engine|go race-engine race-holder e2e probe cut lock|internal/engine/host/control.go internal/engine/enroll/enroll.go internal/engine/tlstrust/a.go internal/engine/resources/agent/hub.go internal/vtfidelity/a.go
viewer|web go page page-ffwk smoke|internal/control/web/viewer.js internal/control/web/markdown.js internal/control/web/svg.js internal/control/web/paths.js internal/control/web/folder.js internal/control/web/agent-file.js internal/control/web/agent-files.js internal/control/web/agent-diff.js internal/control/web/vendor/a.js
terminal|web go page page-ffwk smoke|internal/control/web.go internal/control/web/term.js internal/control/web/term.html internal/control/web/keybar.js internal/control/web/dictation.js internal/control/web/saved-screen.js internal/control/web/agent-ask.js internal/control/web/agent-box.js internal/control/web/agent-decide.js internal/control/web/agent-panel.js internal/control/web/agent-sessions.js internal/control/web/agent-start.js internal/control/web/agent-stream.js internal/control/web/agent-view.js
sign-in|web page page-ffwk e2e ffwk lock lock-net|web/dashboard/src/components/ProviderButtons.tsx web/dashboard/src/components/SecurityLists.tsx web/dashboard/src/components/settings/SignIns.tsx web/dashboard/src/components/settings/SignInProviders.tsx web/dashboard/src/components/settings/SecurityPage.tsx web/dashboard/src/components/settings/AccountPage.tsx web/dashboard/src/components/settings/AccountSection.tsx web/dashboard/src/components/settings/ThisBrowser.tsx web/dashboard/src/lib/router.ts web/dashboard/src/lib/arming.ts
machine|web page page-ffwk e2e ffwk lock cut lock-net|web/dashboard/src/machine/link.ts web/dashboard/src/machine/operate.ts web/dashboard/src/components/AddPage.tsx web/dashboard/src/components/UpdateMachine.tsx web/dashboard/src/components/MachineNotices.tsx web/dashboard/src/components/settings/MachineChanges.tsx web/dashboard/src/components/dialogs/AddMachineDialog.tsx web/dashboard/src/lib/add-link.ts web/dashboard/src/lib/machine-update.ts
account|web page page-ffwk e2e samesite ffwk|web/dashboard/src/components/dialogs/ActivityDialog.tsx web/dashboard/src/components/shell/AccountMenu.tsx'
sf_table() { while read -r _ f s want name; do names+=("$f") kinds+=("$s") asks+=(",${want//!/},") res+=("$name"); done < <(grep '^class ' "$1"); }
sf_row() { for i in "${!res[@]}"; do ! [[ "$1" =~ ${res[i]} ]] || return 0; done; return 1; } # sets i to the first row that has the path
sf_ok() ( # the table
  local name want paths f s i rc=0 kinds=() names=() asks=() res=()
  [ "$(awk '$1 == "class" && $3 == "security" {print $2}' "$1" | sort -u)" = "$(cut -d'|' -f1 <<<"$SF_CLASSES" | sort)" ] ||
    { echo "the security classes are not those pinned" >&2; return 1; }
  sf_table "$1"
  while IFS='|' read -r name want paths; do
    for f in $paths; do
      sf_row "$f"
      [ "${names[i]} ${kinds[i]}" = "$name security" ] || { echo "$f is not of class $name" >&2; return 1; }
      for s in $want; do [[ "${asks[i]}" == *",$s,"* ]] || { echo "$f does not run $s" >&2; rc=1; }; done
    done
  done <<<"$SF_CLASSES"
  return "$rc"
)
# What is about the browsers themselves, or about everything, is tested in all three before the merge.
SF_KEEP='ci-page ci-e2e deps wire'
sf_planner_ok() ( # the table: ci-paths.sh plans a path of each class so too, but for what the table leaves until after the merge
  local name want paths got s after late=""
  export CI_TABLE="$1"
  ! grep -qx 'browsers-before-merge no' "$1" || late=" page-ffwk ffwk "
  while IFS='|' read -r name want paths; do
    got=" $(suites "${paths%% *}") " after="$late"
    [[ " $SF_KEEP " != *" $name "* ]] || after=""
    if [ "$want" = every ]; then want="$(sed -nE 's/^job both +([^ ]+) .*/\1/p' "$1" | sort -u | grep -vx static)" after=""; fi
    for s in $want; do
      [[ "$after" != *" $s "* ]] || continue
      [[ "$got" == *" $s "* ]] || { echo "${paths%% *} is not planned $s" >&2; return 1; }
    done
  done <<<"$SF_CLASSES"
)
check "security first: each security class runs every suite of its own before the merge" sf_ok scripts/ci-table.txt
# Each job asked of a pull request is one its Gate run has, as queue-entries.sh looks for it.
sf_in_gate() {
  local j
  printf '%s\n' scripts/ci-table.txt >"$CP/files"
  while read -r j; do grep -qxE "  ${j%% / *}:" .github/workflows/gate.yml && [ "${j%% / *}" != static ] || { echo "$j is no job of a Gate run" >&2; return 1; }; done < <(bash scripts/ci-paths.sh --jobs --files "$CP/files")
}
# A suite's own workflow file runs that suite, as the table names its jobs, and the harness tests.
sf_own_suite() { # the table
  local call="" wf s got n=0
  while read -r wf; do
    case "$wf" in *:) call="${wf%:}"; continue ;; esac
    n=$((n + 1)) wf="${wf##*/}"
    got=" $(CI_TABLE="$1" suites ".github/workflows/$wf") "
    for s in harness $(sed -nE "s#^job both +([^ ]+) +$call / .*#\1#p" "$1" | sort -u | grep -vx static); do
      [[ "$got" == *" $s "* || "$(CI_TABLE="$1" sf_late)" == *" $s "* ]] || { echo "$wf does not run $s" >&2; return 1; }
    done
  done < <(grep -E '^  [a-z0-9-]+:$|^    uses: \./' .github/workflows/full.yml)
  [ "$n" -ge 9 ] || { echo "full.yml's calls could not be read" >&2; return 1; }
}
sf_late() { ! grep -qx 'browsers-before-merge no' "$CI_TABLE" || echo ' page-ffwk ffwk '; }
check "security first: each suite's own workflow file runs that suite and the harness tests" sf_own_suite scripts/ci-table.txt
sed -E 's/^(class ci-e2e .*)probe,/\1/' scripts/ci-table.txt >"$CP/sf-own"
check "security first guard: ... one that leaves out a part of its suite is caught" eval '! cmp -s scripts/ci-table.txt "$CP/sf-own" && ! sf_own_suite "$CP/sf-own" 2>/dev/null'
# What the Macs test, they test before the merge: each package that macos.yml and
# macos-installer.yml hand to Go is in classes with the suite `macos`, whatever
# its files are called.
sf_mac_packages() { # the workflows' directory
  sed -e ':a' -e '/\\$/N; s/\\\n//; ta' "$1/macos.yml" "$1/macos-installer.yml" | grep -E '^ +go (test|vet) ' | grep -oE ' \./[A-Za-z0-9_./-]+' | sed 's#^ \./##; s#/$##' | sort -u
}
sf_mac_ok() ( # the table, the workflows' directory
  local p f i n=0 kinds=() names=() asks=() res=() s want name
  sf_table "$1"
  while read -r p; do
    n=$((n + 1))
    for f in "${p%/...}/x.go" "${p%/...}/x_test.go" $([[ "$p" != *... ]] || echo "${p%/...}/x/x.go") \
      $(cut -d'|' -f3 <<<"$SF_CLASSES" | tr ' ' '\n' | grep -E "^${p%/...}/[^/]+\$"); do
      sf_row "$f" && [[ "${asks[i]}" == *,macos,* ]] || { echo "$f, of a package a Mac tests, runs no macos" >&2; return 1; }
    done
  done < <(sf_mac_packages "$2")
  [ "$n" -ge 12 ] || { echo "the Macs' packages could not be read" >&2; return 1; }
)
check "security first: every package a Mac tests is tested there before the merge" sf_mac_ok scripts/ci-table.txt .github/workflows
rm -rf "$CP/sf-mac" && cp -r .github/workflows "$CP/sf-mac" && sed -i 's#^          go test -count=1 -v ./internal/agentsetup/$#&\n          go test ./internal/engine/session/#' "$CP/sf-mac/macos.yml"
check "security first guard: ... a new one there, in a class without, is caught" eval '! cmp -s .github/workflows/macos.yml "$CP/sf-mac/macos.yml" && ! sf_mac_ok scripts/ci-table.txt "$CP/sf-mac" 2>/dev/null'
sed '/^class engine-mac /d' scripts/ci-table.txt >"$CP/sf-mac-table"
check "security first guard: ... and the engine's row for them taken out" eval '! cmp -s scripts/ci-table.txt "$CP/sf-mac-table" && ! sf_mac_ok "$CP/sf-mac-table" .github/workflows 2>/dev/null'
# A planted fault finds its place by the text there, and is seen by the test it names: a change to
# either puts the faults in again.
sf_faults_ok() ( # the table, the faults' directory
  local f i n=0 kinds=() names=() asks=() res=() s want name
  sf_table "$1"
  while read -r f; do
    n=$((n + 1))
    sf_row "$f" && [[ "${asks[i]}" == *,lock-net,* ]] || { echo "$f, which a planted fault names, does not run lock-net: put that suite in its row of scripts/ci-table.txt" >&2; return 1; }
  done < <(jq -r '.faults[] | .file, (.test.file // empty) | "web/dashboard/src/" + .' "$2"/*.json | sort -u
    jq -r '.faults[].file | "web/dashboard/src/" + .' "$2"/browser/*.json | sort -u)
  [ "$n" -ge 70 ] || { echo "the planted faults could not be read" >&2; return 1; }
)
check "security first: every file a planted fault names puts the faults to the tests" sf_faults_ok scripts/ci-table.txt web/dashboard/faults
sed -E '/^class frames .*session/s/,lock-net / /' scripts/ci-table.txt >"$CP/sf-faults-table"
check "security first guard: ... a row without is caught" eval '! cmp -s scripts/ci-table.txt "$CP/sf-faults-table" && ! sf_faults_ok "$CP/sf-faults-table" web/dashboard/faults 2>/dev/null'
rm -rf "$CP/sf-faults" && cp -r web/dashboard/faults "$CP/sf-faults" && jq '.faults[0].file = "components/MachineView.tsx"' web/dashboard/faults/trust.json >"$CP/sf-faults/trust.json"
check "security first guard: ... and a new fault in a file of such a row" not sf_faults_ok scripts/ci-table.txt "$CP/sf-faults"
check "security first: a class of every suite asks for no job a Gate run does not have" sf_in_gate
# Firefox and WebKit before the merge are one line of the table. `no` takes
# those two suites, and nothing else, from every class but one that runs all.
sf_browsers() { sed "s/^browsers-before-merge .*/browsers-before-merge $1/" scripts/ci-table.txt >"$CP/sf-browsers"; }
sf_suites() { CI_TABLE="$CP/sf-browsers" suites "$1"; }
check "security first: the table says once whether Firefox and WebKit run before the merge" test "$(grep -cxE 'browsers-before-merge (yes|no)' scripts/ci-table.txt)" = 1
sf_browsers yes
check "security first: ... yes: they do, as ci-paths.sh plans it" eval 'sf_planner_ok "$CP/sf-browsers" && [[ " $(sf_suites internal/cp/serve/csp.go) " == *" ffwk "*" page-ffwk "* ]]'
sf_browsers no
check "security first: ... no: they do not, and every other suite still does" eval 'sf_planner_ok "$CP/sf-browsers" && [[ "$(sf_suites internal/cp/serve/csp.go)" != *ffwk* ]]'
sf_kept() { local w; for w in ffwk page-ffwk; do sed -E "/^class $1 /s/([, ]$w)!/\\1/" "$CP/sf-browsers" >"$CP/sf-kept" && { cmp -s "$CP/sf-browsers" "$CP/sf-kept" || ! sf_planner_ok "$CP/sf-kept" 2>/dev/null || return 1; }; done; }
for c in ci-page ci-e2e deps wire; do
  check "security first guard: ... but for $c: its \`!\` gone is caught" sf_kept "$c"
done
sf_browsers maybe
check "security first: ... anything else is no plan" eval '! sf_suites docs/a.md 2>/dev/null'
sed '/^browsers-before-merge /d' scripts/ci-table.txt >"$CP/sf-browsers"
check "security first: ... nor is nothing" eval '! sf_suites docs/a.md 2>/dev/null'
sf_plant() { # sed script on the table, what it is caught for
  sed -E "$1" scripts/ci-table.txt >"$CP/sf-table"
  ! cmp -s scripts/ci-table.txt "$CP/sf-table" && ! sf_ok "$CP/sf-table" 2>"$CP/sf-why" && grep -q "$2" "$CP/sf-why"
}
# Every suite of every class taken out of its rows at once: each one is told, of
# each path.
sf_each() {
  local name want paths f s
  sf_plant 's/^(class [^ ]+ +security +)[^ ]+/\1none/' 'does not run' &&
    diff <(while IFS='|' read -r name want paths; do for f in $paths; do for s in $want; do echo "$f does not run $s"; done; done; done <<<"$SF_CLASSES") "$CP/sf-why" >&2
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
