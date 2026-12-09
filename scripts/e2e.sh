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
# The end-to-end harness, start to finish (see e2e/README.md).
#
# A full run builds every image from this checkout once (the only step with
# network access), then runs six lanes at once, each on its own topology
# (its own project name and free /24, so lanes and checkouts never meet):
#   chromium: enroll, browsers (Chromium), revoke, egress
#   firefox:  enroll, browsers (Firefox), egress
#   webkit:   enroll, browsers (WebKit), egress
#   probe:    the protocol suite (it enrols the machines itself), egress
#   allowance: the relay allowance's suite (TestRelayAllowance*) against a
#             control plane with a 50 MB allowance
#             (E2E_CONTROL_CONFIG=control-allowance.json), egress
#   samesite: enroll, browsers (frame-site, hostile and signout on
#             Chromium), the protocol suite, egress, against a control plane
#             whose frames are same-site with the dashboard
#             (control-samesite.json, u.lem.test: production's layout until
#             the frames' move, and the self-host minimum)
# Every other lane's frames are under lemhost.test, another registrable
# domain than the dashboard's app.lem.test (ADR-0013 §7.1).
#   smoke:    enroll, the smoke set of the browser suite on Chromium
#             (E2E_SMOKE_SPECS, default baseline signin workspace), egress:
#             the pull-request gate (gate.yml, scripts/gate.sh); not part of
#             the default set of lanes
# E2E_LANES picks lanes ("chromium probe", say).
#
# One lane, or a single topology with E2E_PHASES / E2E_PROJECTS set:
#   1. bring up e2e/compose.yaml on its internal network;
#   2. check containment: the network is internal, nothing is published,
#      privileged, host-networked or bind-mounted; allow the fake providers'
#      users with `lem-control admin allow` in the control container, as an
#      operator does (the control plane runs signup "allowlist");
#   3. run the phases in order, answering their requests to act on the
#      topology (restart a container) from a fixed list:
#        enroll    Playwright: both machines enrol, approved on the dashboard
#        browsers  Playwright: the browser suite on E2E_PROJECTS
#        probe     the protocol suite (e2e/probe), all but the egress check
#        revoke    Playwright: a machine is removed and enrols again
#        egress    the probe's TestZZEgress over everything the lane did; last
#   4. copy logs to e2e/out/ (or $E2E_OUT; per lane in a subdirectory), then
#      tear down containers, network and volumes, whatever happened.
#
# Exits non-zero on any failure. E2E_PHASES (default "enroll browsers probe
# revoke egress") and E2E_PROJECTS (default "chromium firefox webkit")
# select a single-topology run; PW_ARGS are extra arguments for the browsers
# phase only; extra script arguments go to the probe phase's test binary:
#   E2E_PHASES="enroll probe" scripts/e2e.sh -test.run 'TestTerminals'
# E2E_CONTROL_CONFIG=control-ttl1m.json runs the control plane with 1-minute
# TURN credentials (the TURN expiry measurement). E2E_SUFFIX names the
# frames' suffix the suites expect (lemhost.test by default; u.lem.test with
# control-samesite.json).
# E2E_FULL=1 is the full run (e2e.yml on pushes to the trunk): O-18's
# 10-minute stream and 100 MB through the relay, where the default (pull
# requests, local runs) streams 90 s and relays 10 MB. Same assertions either
# way (e2e/README.md, "Short and full runs"). Under CI the browser suites
# retry a failed test once (e2e/tests/playwright.config.ts).
#
# Images: lem-e2e/<name>:dev-<checkout id> (scripts/lib/build.sh; E2E_TAG
# overrides), this checkout's alone, so checkouts running at once never run
# each other's code. Their IDs are taken from the build's own metadata
# (E2E_IMAGES, handed to the lanes), and before `up`, before every phase and
# on every phase's runner the run checks that the tags still name those IDs
# and that every container runs them; if not, it aborts rather than let
# compose recreate the topology from other images.
#
# The output directory (E2E_OUT, default e2e/out) is deleted before a run
# only if these scripts made it (lem_fresh_out in scripts/lib/build.sh).
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# The image pins the deployment bundle uses too (ADR-0006 §3.7): coturn.
set -a
# shellcheck source=../deploy/pins.env
. "$REPO_ROOT/deploy/pins.env"
set +a

# The project name says which checkout (scripts/e2e-clean.sh --mine finds a
# killed run's leftovers by it) and which run.
export E2E_PROJECT="${E2E_PROJECT:-lem-e2e-$LEM_CHECKOUT_ID-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')}"
export E2E_TAG="${E2E_TAG:-dev-$LEM_CHECKOUT_ID}"
OUT="${E2E_OUT:-$REPO_ROOT/e2e/out}"
RUNNER="$E2E_PROJECT-run"
PHASES="${E2E_PHASES:-enroll browsers probe revoke egress}"
PROJECTS="${E2E_PROJECTS:-chromium firefox webkit}"
LANES="${E2E_LANES:-chromium firefox webkit probe allowance samesite}"
started=$SECONDS

say() { printf '==> %s\n' "$*"; }

# A /24 under 172.30.0.0/16 that no Docker network on this host uses (the
# networks of other projects are only read, never touched), nor any given
# as arguments (the lanes of this run, picked before their networks exist).
pick_subnet() {
  local used n i
  # A failed listing would make every /24 look free: it fails the run.
  used="$(lem_used_subnets)" || return 1
  for i in "$@"; do used="$used"$'\n'"$i.0/24"; done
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
if [ -z "${E2E_NET:-}" ]; then E2E_NET="$(pick_subnet)" || exit 1; fi
# Machine c's network behind its router (compose.yaml, nat): another /24.
if [ -z "${E2E_LAN:-}" ]; then E2E_LAN="$(pick_subnet "$E2E_NET")" || exit 1; fi
export E2E_NET E2E_LAN
# Own tabs (ADR-0014) are on where the control plane's configuration turns
# them on and its frames are on another site than the dashboard's
# (app.lem.test): control.json. The samesite lane turns the switch on with
# frames same-site, the allowance lane leaves it off: both off. The suites
# (TestOwnTabs, own-tabs.spec.ts) expect what this says. Computed by each
# lane's own run, from its own configuration and suffix.
own_tabs_of() {
  local cfg="$REPO_ROOT/e2e/config/${E2E_CONTROL_CONFIG:-control.json}" site
  site="$(awk -F. '{ print $(NF-1) "." $NF }' <<<"${E2E_SUFFIX:-lemhost.test}")"
  if grep -q '"own_tabs": {"enabled": true}' "$cfg" && [ "$site" != lem.test ]; then echo 1; else echo 0; fi
}
E2E_OWN_TABS="$(own_tabs_of)"
export E2E_OWN_TABS
COMPOSE=(docker compose --file e2e/compose.yaml --project-name "$E2E_PROJECT")

# A watcher outside this script's process group and process tree: if the
# script dies without tearing down (SIGKILL, a killed CI step, a lost
# terminal), it does, once the script's PID is gone. After a normal exit
# it finds nothing to remove.
start_reaper() {
  local pid=$$ project="$E2E_PROJECT"
  # Forked twice, so it is not this script's descendant either: a kill of
  # the script's process tree (a CI runner, a supervisor) does not reach it.
  (
    setsid bash -c '
      trap "" INT TERM HUP
      while kill -0 "$1" 2>/dev/null; do sleep 2; done
      '"$(declare -f lem_teardown_project)"'
      lem_teardown_project "$2"
    ' reaper "$pid" "$project" </dev/null >/dev/null 2>&1 &
  )
}

cleanup() {
  local rc=$?
  set +e
  trap '' INT TERM
  say "collecting logs into $OUT"
  timeout 60 "${COMPOSE[@]}" --profile run logs --no-color --timestamps >"$OUT/compose.log" 2>&1
  timeout 60 "${COMPOSE[@]}" cp dns:/logs "$OUT/logs" >/dev/null 2>&1
  say "tearing down $E2E_PROJECT"
  lem_teardown_project "$E2E_PROJECT" || rc=1
  say "wall clock: $((SECONDS - started)) s"
  [ -n "${E2E_LANE:-}" ] || lem_checkout_footprint
  exit "$rc"
}

# Containment, checked on what Docker actually created rather than on what
# compose.yaml says. A machine's engine and app containers join its tmux
# container's namespaces (network mode container:<id>). Machine c's router
# (nat) and its one-shot route (c-route) are the only containers with a
# capability added, NET_ADMIN alone.
check_containment() {
  local net="${E2E_PROJECT}_e2e" lan="${E2E_PROJECT}_lan" bad=0 id name ids n
  for n in "$net" "$lan"; do
    if [ "$(docker network inspect --format '{{.Internal}}' "$n")" != "true" ]; then
      echo "containment: network $n is not internal" >&2
      bad=1
    fi
  done
  # A failed or empty listing fails the check: it must not pass unchecked.
  ids="$("${COMPOSE[@]}" ps --all --quiet)" && [ -n "$ids" ] ||
    { echo "containment: cannot list the containers of $E2E_PROJECT" >&2; return 1; }
  for id in $ids; do
    name="$(docker inspect --format '{{.Name}}' "$id")"
    docker inspect --format \
      '{{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} caps={{range .HostConfig.CapAdd}}{{.}},{{end}} {{range .Mounts}}{{.Type}} {{end}}' \
      "$id" | {
      read -r privileged mode ports caps mounts || true
      case "$mode" in
        "${net}" | "${lan}" | none | container:*) ;;
        *) echo "containment: $name uses network mode $mode" >&2; exit 1 ;;
      esac
      [ "$privileged" = "false" ] || { echo "containment: $name is privileged" >&2; exit 1; }
      case "$name:$caps" in
        *:caps= | "/${E2E_PROJECT}-nat-"*:caps=CAP_NET_ADMIN, | "/${E2E_PROJECT}-c-route-"*:caps=CAP_NET_ADMIN,) ;;
        *) echo "containment: $name adds capabilities: $caps" >&2; exit 1 ;;
      esac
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
        "restart a-engine" | "restart b-engine" | "restart edge-engine" | "restart control" | \
        "stop a-engine" | "start a-engine" | "stop b-engine" | "start b-engine" | \
        "stop control" | "start control" | "stop meter" | "start meter")
          say "asked: $action"
          if "${COMPOSE[@]}" ${action} >/dev/null 2>&1; then res=ok; else res="failed"; fi ;;
        "udp-block c" | "udp-open c")
          # Machine c's UDP out (config/nat.sh): blocked, it reaches coturn
          # over TCP only.
          say "asked: $action"
          if "${COMPOSE[@]}" exec -T nat sh /usr/local/bin/nat.sh udp "$([ "${action% c}" = udp-block ] && echo blocked || echo open)" >/dev/null 2>&1; then
            res=ok
          else res="failed"; fi ;;
        "reenrol b-engine")
          # A removed machine enrols again: its state directory moved aside,
          # as ErrRevoked tells the user, then the engine's container restarts
          # and machine-engine.sh runs lem enroll.
          say "asked: $action"
          if "${COMPOSE[@]}" exec -T b-engine sh -c 'mv "$XDG_STATE_HOME/lem" "$XDG_STATE_HOME/lem.removed"' &&
            "${COMPOSE[@]}" restart b-engine >/dev/null 2>&1; then res=ok; else res="failed"; fi ;;
        *) res="refused: not on the list" ;;
      esac
      # Written under another name and renamed: the probe reads the answer
      # as soon as <id>.done exists, and `echo >file` creates it empty first.
      "${COMPOSE[@]}" exec -T dns sh -c 'echo "$1" >"/logs/ctl/$2.done.tmp" && mv "/logs/ctl/$2.done.tmp" "/logs/ctl/$2.done" && rm -f "/logs/ctl/$3"' sh "$res" "$id" "$req"
    done
    sleep 1
  done
}

# The output directory: deleted only if these scripts made it (lib/build.sh).
OUT="$(lem_fresh_out "$OUT" "$REPO_ROOT/e2e/out")" || exit 1

# The images, once per run, under this checkout's tags, with Lem's builder;
# then what the rebuild left dangling goes, and the cache is kept bounded.
# The IDs are recorded for check_images from the build's own metadata
# (lem_compose_build), not read back from the tags; an image the topology
# names that the build did not make is recorded as not built.
build_images() {
  local refs r
  say "building images (lem-e2e/*:$E2E_TAG, builder $LEM_BUILDER)"
  lem_builder
  E2E_IMAGES="$(lem_compose_build "${COMPOSE[@]}" --profile run)"
  refs="$("${COMPOSE[@]}" --profile run config --images)"
  for r in $(sort -u <<<"$refs"); do
    awk -v r="$r" '$1 == r {f = 1} END {exit !f}' <<<"$E2E_IMAGES" || E2E_IMAGES="$E2E_IMAGES"$'\n'"$r -"
  done
  export E2E_IMAGES
  lem_after_build
  printf '%s\n' "$E2E_IMAGES" | sed 's/^/==> image /'
}

# A lane run on its own with E2E_SKIP_BUILD and no record: the tags as they
# are now (one checkout, one harness run at a time).
record_images() {
  E2E_IMAGES="$(lem_image_ids $("${COMPOSE[@]}" --profile run config --images | sort -u))"
  export E2E_IMAGES
  printf '%s\n' "$E2E_IMAGES" | sed 's/^/==> image /'
}

# The guard: the tags still name the IDs this run built, and every container
# of the topology runs them. Never a silent "Recreate" from other images.
check_images() {
  if ! lem_check_images "$E2E_IMAGES" "$E2E_PROJECT"; then
    echo "e2e: ABORTING before $1: the images changed under this run (another build moved lem-e2e/*:$E2E_TAG?), and compose would recreate the topology from them" >&2
    exit 1
  fi
}

# The full run: images once, then the lanes, each this script again on its
# own topology, in parallel; a lane's output is $OUT/<lane>.log and $OUT/<lane>/.
run_lanes() {
  local l nets=() pids=() names=() net lan phases i rc=0
  say "mode: $([ "${E2E_FULL:-}" = 1 ] && echo 'full (E2E_FULL=1)' || echo 'short (E2E_FULL=1 for the full soak and transfers)')"
  build_images
  trap 'kill "${pids[@]}" 2>/dev/null; wait' INT TERM
  for l in $LANES; do
    case "$l" in
      chromium) phases="enroll browsers revoke egress" ;;
      firefox | webkit) phases="enroll browsers egress" ;;
      probe | allowance) phases="probe egress" ;;
      samesite) phases="enroll browsers probe egress" ;;
      smoke) phases="enroll browsers egress" ;;
      *) echo "e2e: unknown lane $l" >&2; return 1 ;;
    esac
    local projects="$l" pw="${PW_ARGS:-}"
    if [ "$l" = smoke ]; then
      projects=chromium
      pw="$(for s in ${E2E_SMOKE_SPECS:-baseline signin workspace}; do printf 'specs/%s.spec.ts ' "$s"; done)$pw"
    fi
    # The allowance lane: its own control configuration and probe tests.
    # The samesite lane: frames under u.lem.test, same-site with the
    # dashboard (the self-host minimum); every other lane's are under
    # lemhost.test, another registrable domain (ADR-0013 §7.1).
    local cfg="${E2E_CONTROL_CONFIG:-}" run="" suffix="${E2E_SUFFIX:-}"
    # Its control plane leaves own tabs off on a cross-site layout: TestOwnTabs
    # checks the switch there (the samesite lane checks the site gate).
    if [ "$l" = allowance ]; then cfg=control-allowance.json run='^(TestRelayAllowance.*|TestOwnTabs)$'; fi
    if [ "$l" = samesite ]; then cfg=control-samesite.json suffix=u.lem.test; fi
    net="$(pick_subnet "${nets[@]}")"
    nets+=("$net")
    lan="$(pick_subnet "${nets[@]}")"
    nets+=("$lan")
    say "lane $l: $phases on $net.0/24 (machine c behind NAT on $lan.0/24)"
    E2E_LANE="$l" E2E_PROJECT="$E2E_PROJECT-$l" E2E_NET="$net" E2E_LAN="$lan" E2E_OUT="$OUT/$l" \
      E2E_PHASES="$phases" E2E_PROJECTS="$projects" PW_ARGS="$pw" E2E_SKIP_BUILD=1 E2E_CONTROL_CONFIG="$cfg" E2E_PROBE_RUN="$run" E2E_SUFFIX="$suffix" \
      bash "$REPO_ROOT/scripts/e2e.sh" "$@" >"$OUT/$l.log" 2>&1 &
    pids+=("$!")
    names+=("$l")
  done
  for i in "${!pids[@]}"; do
    if wait "${pids[$i]}"; then say "lane ${names[$i]}: ok"; else say "lane ${names[$i]}: FAILED"; rc=1; fi
    grep -E -- '^==> (phase .*: exit|wall clock)|--- FAIL|✘|[0-9]+ (passed|failed|flaky|skipped)|^(RETRIED|SECURE FLAKE):' "$OUT/${names[$i]}.log" | sed "s/^/  [${names[$i]}] /" || true
  done
  say "wall clock: $((SECONDS - started)) s"
  lem_checkout_footprint
  return "$rc"
}

if [ -z "${E2E_LANE:-}" ] && [ -z "${E2E_PHASES:-}" ] && [ -z "${E2E_PROJECTS:-}" ]; then
  run_lanes "$@"
  exit
fi

say "project $E2E_PROJECT on $E2E_NET.0/24 (machine c behind NAT on $E2E_LAN.0/24)"
if [ -z "${E2E_SKIP_BUILD:-}" ]; then
  build_images
elif [ -z "${E2E_IMAGES:-}" ]; then
  record_images
fi

trap cleanup EXIT
# A lane stopped by the full run, or a run interrupted, still tears its
# topology down (EXIT runs on these); one killed outright, by the reaper.
trap 'exit 143' INT TERM HUP
start_reaper

say "starting the topology"
check_images up
"${COMPOSE[@]}" up --detach --quiet-pull

say "checking containment"
check_containment

# The control plane runs signup "allowlist" (e2e/config/control.json): the
# fake providers' users are allowed through the real admin command, beside
# the running server, as an operator does (ADR-0006 §7.2). carol at the
# OIDC fake is left out, and bob-gh's address is unverified at the fake
# GitHub, so that entry admits nobody: e2e/tests/specs/signup.spec.ts.
# dave, a stranger to alice's shares, is allowed by his address; erin, whose
# address is unverified, by her subject (e2e/probe/probe_sharing_test.go).
say "allowing the harness's users (lem-control admin allow)"
for entry in "idp alice@lem.test" "idp bob@lem.test" "github alice@lem.test" "github bob@lem.test" \
  "idp dave@lem.test" "idp https://idp.lem.test erin"; do
  # shellcheck disable=SC2086 # the provider and the address are two words
  if ! "${COMPOSE[@]}" exec -T control lem-control admin allow $entry; then
    echo "e2e: lem-control admin allow $entry failed" >&2
    exit 1
  fi
done

# One phase: a runner container, the requests it makes, its exit status.
phase() {
  local name="$1" code
  shift
  say "phase $name"
  check_images "phase $name"
  docker rm -f "$RUNNER" >/dev/null 2>&1 || true
  "${COMPOSE[@]}" run --detach --name "$RUNNER" "$@" >/dev/null 2>"$OUT/run-$name.err" ||
    { cat "$OUT/run-$name.err" >&2; exit 1; }
  cat "$OUT/run-$name.err" >&2
  # The runner just made is checked too: a tag moved between the check
  # above and `run` would give a runner of other code.
  check_images "phase $name (its runner)"
  # The guard above should make this unreachable: compose recreating any
  # container would leave the phase testing a topology it did not enrol.
  if grep -q Recreate "$OUT/run-$name.err"; then
    echo "e2e: ABORTING: compose recreated containers of the topology for phase $name" >&2
    exit 1
  fi
  serve_requests
  code="$(docker inspect --format '{{.State.ExitCode}}' "$RUNNER")"
  docker logs "$RUNNER" >"$OUT/$name.log" 2>&1
  docker cp "$RUNNER:/e2e/tests/results" "$OUT/playwright-$name" >/dev/null 2>&1 || true
  grep -E -- '--- (PASS|FAIL|SKIP)|^(PASS|FAIL)$|✘|[0-9]+ (passed|failed|flaky|skipped)|^(RETRIED|SECURE FLAKE):' "$OUT/$name.log" | tail -80 || true
  say "phase $name: exit $code"
  [ "$code" = "0" ] || rc=1
}

rc=0
projects=()
for p in $PROJECTS; do projects+=(--project="$p"); done
for ph in $PHASES; do
  case "$ph" in
    enroll) phase enroll playwright pnpm exec playwright test --project=enroll ;;
    browsers) phase browsers playwright pnpm exec playwright test "${projects[@]}" ${PW_ARGS:-} ;;
    probe) phase probe probe -test.v -test.timeout 45m -test.skip '^TestZZEgress$' ${E2E_PROBE_RUN:+-test.run "$E2E_PROBE_RUN"} "$@" ;;
    revoke) phase revoke playwright pnpm exec playwright test --project=revoke ;;
    # Last: what every earlier phase of this topology asked the resolvers.
    egress) phase egress probe -test.v -test.run '^TestZZEgress$' ;;
    *) echo "e2e: unknown phase $ph" >&2; rc=1 ;;
  esac
  # A failed enrolment leaves nothing for the rest to test.
  if [ "$ph" = enroll ] && [ "$rc" != 0 ]; then break; fi
done
exit "$rc"
