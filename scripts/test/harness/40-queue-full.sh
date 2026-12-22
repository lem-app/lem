#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A pull request runs the short checks and the full tier runs once, in the
# merge queue: there a change to the wire format, permits, frame isolation,
# the engine, sign-in, CI or releases runs all of it, as the full-ci label
# does. Layout, copy and documents keep the path rules.
QF=/tmp/queue-full
mkdir -p "$QF"
qplan() { # CI_TIER, then paths: the true keys, sorted, one line
  local tier="$1"
  shift
  printf '%s\n' "$@" >"$QF/files"
  CI_TIER="$tier" bash scripts/ci-paths.sh --files "$QF/files" | sed -n 's/=true$//p' | sort | tr '\n' ' '
}
QF_ALL="$(CI_TIER=queue CI_FULL=1 bash scripts/ci-paths.sh | sed -n 's/=true$//p' | sort | tr '\n' ' ')"
q_all() { [ "$(qplan queue "$@")" = "$QF_ALL" ]; }
q_not_all() { local p; p="$(qplan queue "$@")"; [ "$p" != "$QF_ALL" ] && [[ " $p " != *" full "* ]]; }
check "queue: everything holds the macOS installer, Firefox and WebKit and the dashboard" \
  bash -c '[[ " $1 " == *" macos_installer "* && " $1 " == *" e2e_full "* && " $1 " == *" dashboard "* && " $1 " == *" full "* ]]' _ "$QF_ALL"
for p in internal/protocol/wire/msg.go protocol/vectors/a.json; do
  check "queue: the wire format ($p) runs everything" q_all "$p"
done
for p in internal/cp/live/permit.go internal/cp/signing/sign.go; do
  check "queue: permits ($p) run everything" q_all "$p"
done
for p in internal/control/web/frame.js internal/cp/serve/csp.go web/dashboard/src/runtime/guard.ts; do
  check "queue: frame isolation ($p) runs everything" q_all "$p"
done
for p in internal/engine/host/control.go cmd/lem/main.go internal/agentsetup/link.go internal/agentplugin/opencode/tui.js internal/units/lem-engine.service go.mod; do
  check "queue: the engine ($p) runs everything" q_all "$p"
done
for p in internal/cp/auth/oidc.go internal/cp/token/token.go; do
  check "queue: sign-in ($p) runs everything" q_all "$p"
done
for p in .github/workflows/go.yml scripts/gate.sh; do
  check "queue: CI ($p) runs everything" q_all "$p"
done
for p in install.sh internal/release/archive.go scripts/release/package.sh scripts/release-build.sh docker/release.Dockerfile e2e/installer/cases.sh lem-release.pub; do
  check "queue: releases ($p) run everything" q_all "$p"
done
# The control plane whole, a package not written yet included, and what
# deploys it; its admin pages, test helpers and test identity provider not.
for p in internal/cp/store/store.go internal/cp/authz/authz.go internal/cp/apackagenotyetwritten/x.go cmd/lem-control/main.go \
  deploy/control/compose.yaml deploy/nginx/lem.conf deploy/bin/lem-green; do
  check "queue: the control plane ($p) runs everything" q_all "$p"
done
for p in web/dashboard/src/components/admin/Table.tsx docs/operations/deploy.md web/tests-runtime/tests/specs/a.spec.ts \
  internal/cp/adminweb/page.go internal/cp/cptest/cp.go internal/cp/oidctest/idp.go; do
  check "queue: $p keeps the path rules" q_not_all "$p"
done
check "queue: a doc next to an engine change runs everything" q_all docs/operations/deploy.md internal/engine/host/control.go
q_fast_short() { local p; p="$(qplan fast internal/engine/host/control.go)"; [[ " $p " != *" go_full "* && " $p " != *" macos "* ]]; }
check "fast: an engine change on a pull request stays the short tier" q_fast_short
