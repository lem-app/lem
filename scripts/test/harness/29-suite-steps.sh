#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A suite is green when its test step is, so the step is pinned whole: its
# condition, its environment and what it runs, with its job's condition and
# matrix. A suite's own workflow file runs no more than that suite before the
# merge, which a step that cannot fail would pass. Every other step that runs
# something is pinned by its name.
SS_FILES="ci dashboard lock-net go runtime-e2e e2e bundle installer macos macos-installer burn-in"
# Steps that test nothing: they set up, or say what a test step did.
SS_OTHER='This queue group is still live
What a pass only on retry does (scripts/retried-pass.sh)
Retried tests to the job summary
Quarantined tests to the job summary
Failed runs to the job summary
Set up pnpm
Install dependencies
The job runs in the console user'"'"'s gui/<uid> session
Create the foreign listener'"'"'s user
The guard'"'"'s marker (root-owned, this boot, this run)
minisign and tmux from Homebrew
minisign from Homebrew (what the README asks a Mac user for)
Build the test releases (scripts/release/package.sh, test key A)
Serve them over HTTPS on 127.0.0.1:8443 (the installer harness'"'"'s fixture, native)
Serve them over HTTPS on 127.0.0.1:8443; trust the test CA (System keychain, this VM only)
launchd state and logs
Every job passed'
ss_steps() { # workflow file: its steps that run something, by job, and whatever else could change how they run
  awk -v other="$SS_OTHER" '
    BEGIN {n = split(other, o, "\n"); for (i = 1; i <= n; i++) skip[o[i]] = 1}
    function out(   name) {
      if (step == "") return
      name = step; sub(/\n.*/, "", name); sub(/^- name: /, "", name)
      # An action takes a run to somewhere else only as the checkout: of the commit under test.
      if (step ~ /\n  uses: actions\/checkout@/ || step ~ /^- uses: actions\/checkout@/) {if (step ~ /\n    (ref|repository|path|token|ssh-key|sparse-checkout|filter):/) print job ": checks out something else\n" step}
      else if (step ~ /(^- |\n  )uses: / && step !~ /\n  "?run"? *:/) {}
      else if (name in skip) print job " (" name ")"
      else print job "\n" step
      step = ""
    }
    /^jobs:$/ {j = 1; next}
    /^ *#/ || /^$/ {next}
    !j {if ($0 ~ /^(env|defaults) *:/) {top = 1; print} else if ($0 ~ /^[^ ]/) top = 0; else if (top) print; next}
    /^  [^ ]/ {out(); job = $1; sub(/:$/, "", job); s = 0; odd = 0; next}
    /^    steps:$/ {s = 1; odd = 0; next}
    /^    [^ ]/ {out(); s = 0; odd = ($1 !~ /^(name|needs|runs-on|timeout-minutes|permissions|outputs):$/); if (odd) print job ": " $0; next}
    !s {if (odd) print; next}
    /^      - / {out(); step = substr($0, 7); next}
    {step = step "\n" substr($0, 7)}
    END {out()}' "$1"
}
ss_all() { # the workflows' directory
  local f
  for f in $SS_FILES; do echo "== $f.yml"; ss_steps "$1/$f.yml"; done
}
SS_WANT="$(cat <<'STEPS'
== ci.yml
license-headers
- name: Check SPDX license headers
  run: ./scripts/check-license-headers.sh
license-headers
- name: Migration pins (scripts/check-migration-pins.sh)
  env:
    BEFORE: ${{ github.event_name == 'push' && github.event.before || '' }}
  run: |
    if [ -n "$BEFORE" ] && [ "$BEFORE" != 0000000000000000000000000000000000000000 ]; then
      ./scripts/check-migration-pins.sh "$BEFORE"
    else
      ./scripts/check-migration-pins.sh
    fi
license-headers
- name: The runbooks name what the tree has (scripts/check-doc-refs.sh)
  run: ./scripts/check-doc-refs.sh
license-headers
- name: What the documents name is there (scripts/check-docs.sh)
  run: ./scripts/check-docs.sh
license-headers
- name: The copies of retry-reporter.ts and committed.ts are identical
  run: cmp e2e/tests/lib/retry-reporter.ts web/tests-runtime/tests/lib/retry-reporter.ts && cmp e2e/tests/lib/committed.ts web/tests-runtime/tests/lib/committed.ts
== dashboard.yml
dashboard:     defaults:
      run:
        working-directory: web/dashboard
dashboard (Install dependencies)
dashboard
- name: Type check (tsc --build --noEmit)
  if: '!cancelled()'
  run: pnpm exec tsc -b --noEmit
dashboard
- name: Lint (eslint)
  if: '!cancelled()'
  run: pnpm exec eslint .
dashboard
- name: Format (prettier --check)
  if: '!cancelled()'
  run: pnpm exec prettier --check .
dashboard
- name: Tests (vitest)
  if: '!cancelled()'
  run: pnpm exec vitest run
dashboard
- name: Build
  if: '!cancelled()'
  run: pnpm run build
dashboard
- name: Design system (types, lint, format, tests, catalog)
  if: '!cancelled()'
  working-directory: web/design-system
  run: |
    pnpm exec tsc -b --noEmit
    pnpm exec eslint .
    pnpm exec prettier --check .
    pnpm exec vitest run
    pnpm --dir catalog build
dashboard
- name: Dashboard rules (scripts/check-rules.mjs)
  if: '!cancelled()'
  run: |
    test -d dist
    test -d ../tests-runtime && test -d ../../e2e
    node scripts/check-rules.mjs --self-test
    node scripts/check-rules.mjs
== lock-net.yml
lock-net:     strategy:
      fail-fast: false
      max-parallel: 3
      matrix:
        part: [1, 2, 3]
lock-net
- name: The tests see each fault (scripts/faults.sh)
  env:
    LEM_FAULTS_PART: ${{ matrix.part }}/3
    LEM_FAULTS_SINCE: ${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}
  run: ./scripts/faults.sh
lock-net
- name: The page does what it did (scripts/lock-same.sh)
  if: ${{ !cancelled() && github.event_name == 'pull_request' && matrix.part == 1 }}
  env:
    LEM_LOCK_SAME_SEEDED: 4000
    LEM_LOCK_SAME_JOURNEYS: 300
  run: ./scripts/lock-same.sh "$(git rev-parse HEAD^1)"
== go.yml
go:     if: ${{ !inputs.only || contains(fromJSON(inputs.only), 'go') }}
go (This queue group is still live)
go (What a pass only on retry does (scripts/retried-pass.sh))
go
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: go / go
  run: ./scripts/ci-stands.sh --only "$JOB"
go
- name: Build, vet and test in Docker, the race pass in the jobs beside it (scripts/go-test.sh)
  env:
    LEM_GO_TEST_RUN: ${{ contains(fromJSON(inputs.stands || '[]'), 'go / go') && '0' || '1' }}
    LEM_GO_TEST_DARWIN: ${{ github.event_name == 'pull_request' && '0' || '1' }}
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: LEM_GO_TEST_RACE=0 ./scripts/go-test.sh
go-race-cp:     if: ${{ !inputs.only || contains(fromJSON(inputs.only), 'go -race (control plane, protocol)') }}
go-race-cp (This queue group is still live)
go-race-cp (What a pass only on retry does (scripts/retried-pass.sh))
go-race-cp
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: go / go -race (control plane, protocol)
  run: ./scripts/ci-stands.sh --only "$JOB"
go-race-cp
- name: go test -race over internal/cp and internal/protocol (scripts/go-test.sh)
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), 'go / go -race (control plane, protocol)') }}
  env:
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: LEM_GO_TEST_RACE=cp ./scripts/go-test.sh
go-race-engine:     if: ${{ !inputs.only || contains(fromJSON(inputs.only), 'go -race (engine, installer)') }}
go-race-engine (This queue group is still live)
go-race-engine (What a pass only on retry does (scripts/retried-pass.sh))
go-race-engine
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: go / go -race (engine, installer)
  run: ./scripts/ci-stands.sh --only "$JOB"
go-race-engine
- name: go test -race over the engine, cmd/lem, the installer and release code, but the holder's job (scripts/go-test.sh)
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), 'go / go -race (engine, installer)') }}
  env:
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: LEM_GO_TEST_RACE=engine ./scripts/go-test.sh
go-race-holder:     if: ${{ !inputs.only || contains(fromJSON(inputs.only), 'go -race (terminal holder, screen)') }}
go-race-holder (This queue group is still live)
go-race-holder (What a pass only on retry does (scripts/retried-pass.sh))
go-race-holder
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: go / go -race (terminal holder, screen)
  run: ./scripts/ci-stands.sh --only "$JOB"
go-race-holder
- name: go test -race over the terminal holder and the screen, each in two halves at once (scripts/go-test.sh)
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), 'go / go -race (terminal holder, screen)') }}
  env:
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: LEM_GO_TEST_RACE=holder ./scripts/go-test.sh
go-harness:     if: ${{ !inputs.only || contains(fromJSON(inputs.only), 'go (harness tests)') }}
go-harness (This queue group is still live)
go-harness (What a pass only on retry does (scripts/retried-pass.sh))
go-harness
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: go / go (harness tests)
  run: ./scripts/ci-stands.sh --only "$JOB"
go-harness
- name: Harness script tests (scripts/harness-test.sh)
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), 'go / go (harness tests)') }}
  env:
    LEM_HARNESS_BUDGET: ${{ github.event_name == 'pull_request' && '360' || '' }}
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: ./scripts/harness-test.sh
verdict:     if: ${{ !cancelled() && !inputs.called }}
verdict (This queue group is still live)
verdict (Every job passed)
== runtime-e2e.yml
runtime-e2e:     strategy:
      fail-fast: false
      max-parallel: 8
      matrix:
        part: ${{ fromJSON(inputs.parts || '["webkit 1/6", "webkit 2/6", "webkit 3/6", "webkit 4/6", "webkit 5/6", "webkit 6/6", "firefox 1/4", "firefox 2/4", "firefox 3/4", "firefox 4/4", "chromium 1/5", "chromium 2/5", "chromium 3/5", "chromium 4/5", "chromium 5/5"]') }}
runtime-e2e (This queue group is still live)
runtime-e2e (What a pass only on retry does (scripts/retried-pass.sh))
runtime-e2e
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: runtime / runtime-e2e (${{ matrix.part }})
  run: ./scripts/ci-stands.sh --only "$JOB"
runtime-e2e
- name: The engine and shard of this part
  id: part
  shell: bash
  env:
    PART: ${{ matrix.part }}
  run: |
    [[ "$PART" =~ ^(chromium|firefox|webkit)\ ([1-9][0-9]*/[1-9][0-9]*)$ ]]
    printf 'engine=%s\nshard=%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" | tee -a "$GITHUB_OUTPUT"
runtime-e2e
- name: Run the runtime harness (scripts/runtime-e2e.sh)
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), format('runtime / runtime-e2e ({0})', matrix.part)) }}
  env:
    RT_OUT: ${{ runner.temp }}/rt-out
    RT_ALL_ENGINES: "1"
    RT_PROJECT: ${{ steps.part.outputs.engine }}
    RT_SHARD: ${{ steps.part.outputs.shard }}
    RT_SPLIT: "2"
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: ./scripts/runtime-e2e.sh --fully-parallel
runtime-e2e (Retried tests to the job summary)
runtime-e2e (Quarantined tests to the job summary)
verdict:     if: ${{ !cancelled() && !inputs.called }}
verdict (This queue group is still live)
verdict (Every job passed)
== e2e.yml
e2e:     strategy:
      fail-fast: false
      max-parallel: 10
      matrix:
        lanes: ${{ fromJSON(inputs.lanes || '["chromium:1/6", "chromium:2/6", "chromium:3/6", "chromium:4/6", "chromium:5/6", "chromium:6/6", "probe:1/4", "probe:2/4", "probe:3/4 probe:4/4", "samesite:1/3", "samesite:2/3 allowance", "samesite:3/3", "cut", "lock:1/3", "lock:2/3", "lock:3/3", "firefox:1/3 webkit:1/3", "firefox:2/3 webkit:2/3", "firefox:3/3 webkit:3/3"]') }}
e2e (This queue group is still live)
e2e (What a pass only on retry does (scripts/retried-pass.sh))
e2e
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: e2e / e2e (${{ matrix.lanes }})
  run: ./scripts/ci-stands.sh --only "$JOB"
e2e
- name: Run the end-to-end harness (scripts/e2e.sh, these lanes)
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), format('e2e / e2e ({0})', matrix.lanes)) }}
  env:
    E2E_OUT: ${{ runner.temp }}/e2e-out
    E2E_LANES: ${{ matrix.lanes }}
    E2E_FULL: ${{ github.event_name != 'pull_request' && '1' || '' }}
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: ./scripts/e2e.sh
e2e (Retried tests to the job summary)
e2e
- name: Teardown leaves nothing (scripts/e2e-teardown-test.sh)
  if: ${{ matrix.lanes == 'samesite:2/3 allowance' && !contains(fromJSON(inputs.stands || '[]'), format('e2e / e2e ({0})', matrix.lanes)) }}
  env:
    E2E_OUT: ${{ runner.temp }}/e2e-out
  run: ./scripts/e2e-teardown-test.sh
e2e
- name: The clean script's guards (scripts/e2e-clean-test.sh)
  if: ${{ matrix.lanes == 'samesite:2/3 allowance' && !contains(fromJSON(inputs.stands || '[]'), format('e2e / e2e ({0})', matrix.lanes)) }}
  run: ./scripts/e2e-clean-test.sh
verdict:     if: ${{ !cancelled() && !inputs.called }}
verdict (This queue group is still live)
verdict (Every job passed)
== bundle.yml
bundle:     strategy:
      fail-fast: false
      max-parallel: 3
      matrix:
        part: [1, 2, 3, 4, 5]
bundle (This queue group is still live)
bundle (What a pass only on retry does (scripts/retried-pass.sh))
bundle
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: bundle / bundle (part ${{ matrix.part }})
  run: ./scripts/ci-stands.sh --only "$JOB"
bundle
- name: Run the bundle test (scripts/bundle-test.sh, part ${{ matrix.part }})
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), format('bundle / bundle (part {0})', matrix.part)) }}
  env:
    BUNDLE_PART: ${{ matrix.part }}
    BUNDLE_OUT: ${{ runner.temp }}/bundle-out
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: ./scripts/bundle-test.sh
verdict:     if: ${{ !cancelled() && !inputs.called }}
verdict (This queue group is still live)
verdict (Every job passed)
== installer.yml
installer (This queue group is still live)
installer (What a pass only on retry does (scripts/retried-pass.sh))
installer
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: installer / installer (debian12, ubuntu2204, alma9)
  run: ./scripts/ci-stands.sh --only "$JOB"
installer
- name: The installer, bootstrap and against a real systemd --user (scripts/installer-test.sh)
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), 'installer / installer (debian12, ubuntu2204, alma9)') }}
  env:
    LEM_INSTALLER_OUT: ${{ runner.temp }}/installer-out
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: ./scripts/installer-test.sh
release (This queue group is still live)
release (What a pass only on retry does (scripts/retried-pass.sh))
release
- name: Only what this job's suite declares it reads (scripts/ci-stands.sh)
  if: github.event_name == 'pull_request'
  env:
    JOB: installer / release pipeline
  run: ./scripts/ci-stands.sh --only "$JOB"
release
- name: Release pipeline tests (scripts/release-test.sh)
  if: ${{ !contains(fromJSON(inputs.stands || '[]'), 'installer / release pipeline') }}
  env:
    LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}
    LEM_RETRIED_OUT: ${{ runner.temp }}/retried
  run: ./scripts/release-test.sh
verdict:     if: ${{ !cancelled() && !inputs.called }}
verdict (This queue group is still live)
verdict (Every job passed)
== macos.yml
darwin (This queue group is still live)
darwin (The job runs in the console user's gui/<uid> session)
darwin (Create the foreign listener's user)
darwin
- name: Darwin tests (live kernel)
  env:
    CGO_ENABLED: '0'
    GOTOOLCHAIN: local
    GOFLAGS: -mod=readonly
    LEM_TEST_REQUIRE_LIVE: '1'
    LEM_TEST_FOREIGN_USER: lemforeign
  run: |
    set -eu
    go version
    go test -count=1 -v ./internal/engine/resources/internal/loopback/
    go test -count=1 -timeout 2m -v ./internal/engine/pty/
    go test -count=1 -v ./internal/agentsetup/
    go test -count=1 -v -run 'Darwin|CheckSocketDir|AppDiscoverRefused|MasterPasswd|LookupAccountBSD|BootSession|EngineLog' \
      ./internal/engine/resources/internal/hostuser/ ./internal/engine/resources/ ./cmd/lem/
    go test -count=1 -v ./internal/engine/resources/internal/peer/ ./internal/engine/resources/opener/ ./internal/engine/resources/connector/
    go test -count=1 -v -run 'StandIn|OpenersNames' ./cmd/lem/
    go test -count=1 -v -run 'Launchd|Whose' ./internal/engine/resources/ptyholder/
    go test -count=1 -v -run 'TestInstanceMemoryGrowsInPlace|TestNoMappingIsNoRoom|TestCloseInTheMiddleOfUse|TestClosedMachineIsNotRead|TestNoMoreMemoryToOpen' ./internal/engine/resources/screen/
== macos-installer.yml
release (This queue group is still live)
release (Build the test releases (scripts/release/package.sh, test key A))
macos (This queue group is still live)
macos (The job runs in the console user's gui/<uid> session)
macos (The guard's marker (root-owned, this boot, this run))
macos (minisign and tmux from Homebrew)
macos
- name: The installer's darwin tests, native (CGO_ENABLED=0)
  env:
    CGO_ENABLED: '0'
    GOTOOLCHAIN: local
    GOFLAGS: -mod=readonly
  run: |
    set -eu
    go version
    go vet ./internal/install/... ./internal/release/... ./cmd/lem/...
    go test -count=1 -v -run 'DarwinHost|Launchd|Plist|Procargs|DarwinMounts|Mac|ParseLaunchctlList' ./internal/install/
    go test -count=1 -run 'Darwin|Tarball' ./internal/release/...
macos (Serve them over HTTPS on 127.0.0.1:8443 (the installer harness's fixture, native))
macos
- name: install.sh -> lem install, the engine's LaunchAgent, update, rollback, status, uninstall, from v0.1.11 (e2e/macos/install-test.sh)
  env:
    CURL_CA_BUNDLE: ${{ runner.temp }}/tls/ca.crt
    LEM_MACOS_OUT: ${{ runner.temp }}/macos-out
    LEM_FIXTURE: ${{ runner.temp }}/fixture
  run: bash e2e/macos/install-test.sh "$RUNNER_TEMP/releases"
macos (launchd state and logs)
shipped (This queue group is still live)
shipped (The job runs in the console user's gui/<uid> session)
shipped (minisign from Homebrew (what the README asks a Mac user for))
shipped (Serve them over HTTPS on 127.0.0.1:8443; trust the test CA (System keychain, this VM only))
shipped
- name: curl | sh of v0.1.0, lem update to v0.2.0 over HTTPS, --rollback, uninstall (e2e/macos/shipped-test.sh)
  env:
    CURL_CA_BUNDLE: ${{ runner.temp }}/tls/ca.crt
    LEM_MACOS_OUT: ${{ runner.temp }}/macos-out
  run: |
    set -eu
    keys="$(printf '%16s' "$(sed -n 1p internal/release/testdata/minisign/test-a.pub | awk '{print $NF}')" | tr ' ' 0)"
    bash e2e/macos/shipped-test.sh --install-sh https://127.0.0.1:8443/v0.1.0/install.sh \
      --version 0.1.0 --mirror https://127.0.0.1:8443/v0.1.0 --keys "$keys" --test-build \
      --update-mirror https://127.0.0.1:8443/v0.2.0 --update-version 0.2.0
shipped
- name: curl | sh of v0.1.0, lem update --check and --version v0.1.0, uninstall (release-verify's path)
  env:
    CURL_CA_BUNDLE: ${{ runner.temp }}/tls/ca.crt
    LEM_MACOS_OUT: ${{ runner.temp }}/macos-out/no-update
  run: |
    set -eu
    keys="$(printf '%16s' "$(sed -n 1p internal/release/testdata/minisign/test-a.pub | awk '{print $NF}')" | tr ' ' 0)"
    bash e2e/macos/shipped-test.sh --install-sh https://127.0.0.1:8443/v0.1.0/install.sh \
      --version 0.1.0 --mirror https://127.0.0.1:8443/v0.1.0 --keys "$keys" --test-build
verdict:     if: ${{ !cancelled() && !inputs.called }}
verdict (This queue group is still live)
verdict (Every job passed)
== burn-in.yml
plan (This queue group is still live)
plan
- name: The changed specs and the size of the run (scripts/burn-in.sh --plan)
  id: plan
  shell: bash
  env:
    EVENT: ${{ github.event_name }}
  run: |
    set -euo pipefail
    [ "$EVENT" = pull_request ] || { echo "burn-in: a pull request's, not a $EVENT run's" >&2; exit 1; }
    scripts/burn-in.sh --plan HEAD^1 HEAD | tee -a "$GITHUB_OUTPUT"
burn-in:     if: needs.plan.outputs.specs != ''
burn-in:     strategy:
      fail-fast: false
      matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}
burn-in (This queue group is still live)
burn-in
- name: Repeat the changed specs (scripts/burn-in.sh)
  shell: bash
  env:
    BURN_IN_OUT: ${{ runner.temp }}/burn-in-out
    ENGINE: ${{ matrix.engine }}
    SHARD: ${{ matrix.shard }}/${{ needs.plan.outputs.jobs }}
    REPEAT: ${{ needs.plan.outputs.repeat }}
    SPECS: ${{ needs.plan.outputs.specs }}
  run: |
    set -euo pipefail
    read -ra specs <<<"$SPECS"
    scripts/burn-in.sh --project "$ENGINE" --shard "$SHARD" --repeat "$REPEAT" "${specs[@]}"
burn-in (Failed runs to the job summary)
STEPS
)"
ss_ok() { # the workflows' directory
  diff <(printf '%s\n' "$SS_WANT") <(ss_all "$1") >&2 ||
    { echo "a suite's steps are not those pinned (scripts/test/harness/29-suite-steps.sh): a test step must be able to fail, and test all it did" >&2; return 1; }
}
check "suite steps: each suite's workflow runs its tests, and what it runs can fail" ss_ok .github/workflows
SSD=/tmp/ss
ss_plant() { # file, sed script
  rm -rf "$SSD" && cp -r .github/workflows "$SSD" && sed -i -E "$2" "$SSD/$1.yml"
  ! cmp -s ".github/workflows/$1.yml" "$SSD/$1.yml" && ! ss_ok "$SSD" 2>/dev/null
}
# Each test command of each file, every way at once it could be let by.
ss_each() { # file, its command as a pattern
  local w
  # shellcheck disable=SC2016
  for w in 's/^( +(run: )?'"$2"'.*)$/\1 || true/' 's/^( +(run: )?'"$2"'.*)$/\1; true/' 's/^( +)(run: )('"$2"'.*)$/\1run: |\n\1  set +e\n\1  \3/; s/^( +)('"$2"')/\1set +e\n\1\2/' \
    's/^( +)run: (\||'"$2"'.*)$/\1continue-on-error: true\n&/' 's/^( +)run: (\||'"$2"'.*)$/\1if: false\n&/' 's/^( +)run: (\||'"$2"'.*)$/\1shell: bash +e {0}\n&/' '/^( +(run: )?)'"$2"'/s//\1echo &/'; do
    ss_plant "$1" "$w" || { echo "$1.yml: not caught: $w" >&2; return 1; }
  done
}
while read -r f c; do
  check "suite steps guard: $f.yml's \`${c//\\/}\` let by, any of seven ways, fails" ss_each "$f" "$c"
done <<'CMDS'
ci \.\/scripts\/check-license-headers\.sh
dashboard pnpm exec vitest run
lock-net \.\/scripts\/faults\.sh
lock-net \.\/scripts\/lock-same\.sh
go LEM_GO_TEST_RACE=0 \.\/scripts\/go-test\.sh
go LEM_GO_TEST_RACE=cp \.\/scripts\/go-test\.sh
go LEM_GO_TEST_RACE=engine \.\/scripts\/go-test\.sh
go LEM_GO_TEST_RACE=holder \.\/scripts\/go-test\.sh
go \.\/scripts\/harness-test\.sh
runtime-e2e \.\/scripts\/runtime-e2e\.sh
e2e \.\/scripts\/e2e\.sh
bundle \.\/scripts\/bundle-test\.sh
installer \.\/scripts\/installer-test\.sh
installer \.\/scripts\/release-test\.sh
macos go test
macos-installer go test
macos-installer bash e2e\/macos\/install-test\.sh
macos-installer bash e2e\/macos\/shipped-test\.sh
burn-in scripts\/burn-in\.sh --project
CMDS
check "suite steps guard: e2e.yml's lanes swapped for one fail" ss_plant e2e 's/^( +E2E_LANES: ).*/\1cut/'
check "suite steps guard: ... the runtime's shard" ss_plant runtime-e2e 's/^( +RT_SHARD: ).*/\11\/99/'
check "suite steps guard: ... the bundle's part" ss_plant bundle 's/^( +BUNDLE_PART: ).*/\11/'
check "suite steps guard: ... a job standing on another's result" ss_plant bundle "s/part \{0\}\)', matrix.part/part 1)', matrix.part/"
check "suite steps guard: ... a part of the planted faults" ss_plant lock-net 's/^( +LEM_FAULTS_PART: ).*/\11\/3/'
check "suite steps guard: ... main's planted faults cut to those of a change" ss_plant lock-net 's/^( +LEM_FAULTS_SINCE: ).*/\1HEAD^1/'
check "suite steps guard: a shard left out of e2e.yml's matrix fails" ss_plant e2e 's/^      matrix:$/&\n        exclude:\n          - lanes: cut/'
check "suite steps guard: ... or of the runtime's" ss_plant runtime-e2e 's/^      matrix:$/&\n        exclude:\n          - part: webkit 1\/6/'
check "suite steps guard: ... or of the bundle's" ss_plant bundle 's/^      matrix:$/&\n        exclude:\n          - part: 1/'
check "suite steps guard: a job that never runs fails" ss_plant installer '0,/^    steps:$/s//    if: false\n&/'
check "suite steps guard: a new step that runs something fails" ss_plant e2e '0,/^      - name: Run the end-to-end/s//      - run: echo true >scripts\/e2e.sh\n&/'
check "suite steps guard: a shell for all of a job's steps fails" ss_plant e2e 's/^    steps:$/    defaults:\n      run:\n        shell: bash +e {0}\n&/'
check "suite steps guard: ... or of the file's" ss_plant e2e 's/^jobs:$/defaults:\n  run:\n    shell: bash +e {0}\n&/'
check "suite steps guard: a checkout of another commit fails" ss_plant e2e 's/^( +)persist-credentials: false$/&\n\1ref: main/'
rm -rf "$SSD"
