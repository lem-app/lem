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
#
# ---------------------------------------------------------------------------
# The end-to-end harness, start to finish (see e2e/README.md):
#
#   1. pick a project name and a free /24 for this run, so two checkouts
#      can run it at once;
#   2. build every image from this checkout (the only step with network);
#   3. bring up e2e/compose.yaml on its internal network;
#   4. check containment: the network is internal, nothing is published,
#      privileged, host-networked or bind-mounted;
#   5. run the suites in phases, answering their requests to act on the
#      topology (restart a container) from a fixed list:
#        a. Playwright "enroll": both machines enrol, approved on the dashboard;
#        b. Playwright chromium, firefox, webkit: the browser suite;
#        c. the protocol suite (e2e/probe);
#        d. Playwright "revoke": a machine is removed and enrols again;
#   6. copy logs to e2e/out/ (or $E2E_OUT), then tear down containers,
#      network and volumes, whatever happened.
#
# Exits non-zero on any failure. E2E_PHASES picks phases (default
# "enroll browsers probe revoke"); E2E_PROJECTS the browser projects
# (default "chromium firefox webkit"); PW_ARGS extra Playwright arguments;
# extra script arguments go to the probe's test binary, e.g.
#   E2E_PHASES="enroll probe" scripts/e2e.sh -test.run 'TestTerminals'
# E2E_CONTROL_CONFIG=control-ttl1m.json runs the control plane with 1-minute
# TURN credentials (the TURN expiry measurement).
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

export E2E_PROJECT="${E2E_PROJECT:-lem-e2e-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')}"
OUT="${E2E_OUT:-$REPO_ROOT/e2e/out}"
RUNNER="$E2E_PROJECT-run"
PHASES="${E2E_PHASES:-enroll browsers probe revoke}"
PROJECTS="${E2E_PROJECTS:-chromium firefox webkit}"
started=$SECONDS

say() { printf '==> %s\n' "$*"; }

# A /24 under 172.30.0.0/16 that no Docker network on this host uses (the
# networks of other projects are only read, never touched).
pick_subnet() {
  local used n i
  used="$(docker network inspect $(docker network ls -q) --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null | tr ' ' '\n')"
  for i in $(seq 0 99); do
    n=$(( (RANDOM % 200) + 30 ))
    if ! grep -q "^172\.30\.$n\." <<<"$used" && ! grep -q '^172\.30\.0\.0/16$\|^172\.16\.0\.0/12$' <<<"$used"; then
      echo "172.30.$n"
      return 0
    fi
  done
  echo "e2e: no free 172.30.x.0/24" >&2
  return 1
}
export E2E_NET="${E2E_NET:-$(pick_subnet)}"
COMPOSE=(docker compose --file e2e/compose.yaml --project-name "$E2E_PROJECT")

cleanup() {
  local rc=$?
  set +e
  say "collecting logs into $OUT"
  "${COMPOSE[@]}" --profile run logs --no-color --timestamps >"$OUT/compose.log" 2>&1
  "${COMPOSE[@]}" cp dns:/logs "$OUT/logs" >/dev/null 2>&1
  docker rm -f "$RUNNER" >/dev/null 2>&1
  say "tearing down $E2E_PROJECT"
  "${COMPOSE[@]}" --profile run down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  say "wall clock: $((SECONDS - started)) s"
  exit "$rc"
}

# Containment, checked on what Docker actually created rather than on what
# compose.yaml says. A machine's agent and app containers join its tmux
# container's namespaces (network mode container:<id>).
check_containment() {
  local net="${E2E_PROJECT}_e2e" bad=0 id name
  if [ "$(docker network inspect --format '{{.Internal}}' "$net")" != "true" ]; then
    echo "containment: network $net is not internal" >&2
    bad=1
  fi
  for id in $("${COMPOSE[@]}" ps --all --quiet); do
    name="$(docker inspect --format '{{.Name}}' "$id")"
    docker inspect --format \
      '{{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{range .Mounts}}{{.Type}} {{end}}' \
      "$id" | {
      read -r privileged mode ports mounts || true
      case "$mode" in
        "${net}" | none | container:*) ;;
        *) echo "containment: $name uses network mode $mode" >&2; exit 1 ;;
      esac
      [ "$privileged" = "false" ] || { echo "containment: $name is privileged" >&2; exit 1; }
      [ "$ports" = "0" ] || { echo "containment: $name publishes ports" >&2; exit 1; }
      for m in $mounts; do
        [ "$m" = "volume" ] || { echo "containment: $name has a $m mount" >&2; exit 1; }
      done
    } || bad=1
  done
  return "$bad"
}

# The probe asks for actions by writing <logs>/ctl/<id>.req; only these
# are carried out, and the answer is <id>.done.
serve_requests() {
  local req id action res
  while [ "$(docker inspect --format '{{.State.Running}}' "$RUNNER" 2>/dev/null)" = "true" ]; do
    for req in $("${COMPOSE[@]}" exec -T dns sh -c 'cd /logs/ctl 2>/dev/null && ls *.req 2>/dev/null' || true); do
      id="${req%.req}"
      action="$("${COMPOSE[@]}" exec -T dns cat "/logs/ctl/$req" | tr -d '\r\n')"
      case "$action" in
        "restart a-agent" | "restart b-agent" | "restart edge-agent" | "restart control" | \
        "stop a-agent" | "start a-agent" | "stop b-agent" | "start b-agent")
          say "asked: $action"
          if "${COMPOSE[@]}" ${action} >/dev/null 2>&1; then res=ok; else res="failed"; fi ;;
        "reenrol b-agent")
          # A removed machine enrols again: its state directory moved aside,
          # as ErrRevoked tells the user, then the agent's container restarts
          # and machine-agent.sh runs lem enroll.
          say "asked: $action"
          if "${COMPOSE[@]}" exec -T b-agent sh -c 'mv "$XDG_STATE_HOME/lem" "$XDG_STATE_HOME/lem.removed"' &&
            "${COMPOSE[@]}" restart b-agent >/dev/null 2>&1; then res=ok; else res="failed"; fi ;;
        *) res="refused: not on the list" ;;
      esac
      "${COMPOSE[@]}" exec -T dns sh -c "echo '$res' >/logs/ctl/$id.done && rm -f /logs/ctl/$req"
    done
    sleep 1
  done
}

rm -rf "$OUT"
mkdir -p "$OUT"
say "project $E2E_PROJECT on $E2E_NET.0/24"

say "building images"
"${COMPOSE[@]}" --profile run build

trap cleanup EXIT

say "starting the topology"
"${COMPOSE[@]}" up --detach --quiet-pull

say "checking containment"
check_containment

# One phase: a runner container, the requests it makes, its exit status.
phase() {
  local name="$1" code
  shift
  say "phase $name"
  docker rm -f "$RUNNER" >/dev/null 2>&1 || true
  "${COMPOSE[@]}" run --detach --name "$RUNNER" "$@" >/dev/null
  serve_requests
  code="$(docker inspect --format '{{.State.ExitCode}}' "$RUNNER")"
  docker logs "$RUNNER" >"$OUT/$name.log" 2>&1
  docker cp "$RUNNER:/e2e/tests/results" "$OUT/playwright-$name" >/dev/null 2>&1 || true
  grep -E -- '--- (PASS|FAIL|SKIP)|^(PASS|FAIL)$|✘|[0-9]+ (passed|failed|flaky|skipped)' "$OUT/$name.log" | tail -80 || true
  say "phase $name: exit $code"
  [ "$code" = "0" ] || rc=1
}

rc=0
projects=()
for p in $PROJECTS; do projects+=(--project="$p"); done
for ph in $PHASES; do
  case "$ph" in
    enroll) phase enroll playwright pnpm exec playwright test --project=enroll ${PW_ARGS:-} ;;
    browsers) phase browsers playwright pnpm exec playwright test "${projects[@]}" ${PW_ARGS:-} ;;
    probe) phase probe probe -test.v -test.timeout 45m "$@" ;;
    revoke) phase revoke playwright pnpm exec playwright test --project=revoke ${PW_ARGS:-} ;;
    *) echo "e2e: unknown phase $ph" >&2; rc=1 ;;
  esac
  # A failed enrolment leaves nothing for the rest to test.
  if [ "$ph" = enroll ] && [ "$rc" != 0 ]; then break; fi
done
exit "$rc"
