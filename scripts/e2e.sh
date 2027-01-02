#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The end-to-end harness (e2e/README.md): builds this checkout's images once
# (the only step with network), then runs the lanes in parallel, each on its
# own project and /24.
#
#   scripts/e2e.sh                                  # every default lane
#   E2E_LANES="chromium probe:1/2" scripts/e2e.sh   # some lanes, or shards
#   E2E_PHASES="enroll probe" scripts/e2e.sh -test.run 'TestTerminals'
#
# Extra arguments go to the probe's test binary, PW_ARGS to Playwright.
# Before `up`, every phase and every runner, the run checks that the tags still
# name the image IDs it built and that every container runs them, so compose
# never recreates the topology from another checkout's images.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args probe "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"
set -a
# shellcheck source=../deploy/pins.env
. "$REPO_ROOT/deploy/pins.env"
set +a

# scripts/e2e-clean.sh --mine finds a killed run's leftovers by the checkout id.
export E2E_PROJECT="${E2E_PROJECT:-lem-e2e-$LEM_CHECKOUT_ID-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')}"
export E2E_TAG="${E2E_TAG:-dev-$LEM_CHECKOUT_ID}"
OUT="${E2E_OUT:-$REPO_ROOT/e2e/out}"
RUNNER="$E2E_PROJECT-run"
PHASES="${E2E_PHASES:-enroll browsers probe revoke egress}"
PROJECTS="${E2E_PROJECTS:-chromium firefox webkit}"
LANES="${E2E_LANES:-chromium firefox webkit probe allowance samesite}"
started=$SECONDS

say() { printf '==> %s\n' "$*"; }

# Measured seconds per test or spec, to deal shards by; an unlisted one counts 60.
# A spec dealt test by test has those of its tests, in the order of the file.
PROBE_SECONDS="TestMachinesForABrowser=0 TestSharingApps=332 TestSharing=316 TestApp=180 TestRelayQuotaPerUser=77 TestBehindNAT=44 TestControlChannelBlipKeepsTheTerminal=31 TestRelayBandwidth=21 TestRelaySecond=23 TestRelayPoolsApart=13 TestRelayEgressPerUser=11 TestTerminals=4 TestRelayAllowanceCut=4 TestControlChannelCannotBeTakenOver=4 TestTerminalSurvivesEngineRestart=3 TestProxyTargetCannotBeChosen=3 TestPeerConnectionReachesOnlyItsOwnApp=3 TestForeignOriginIsRefusedByTheEngine=2 TestTURNCredentials=62 TestSignOutClosesLiveTerminals=1 TestTURNExpiry=0 TestSignIn=0 TestSecondAccountGetsUniformNotFound=0 TestRelayAllowanceMeterDown=0 TestRelayAbandoned=0 TestOwnTabs=0 TestOtherIDIsNeverTheSameID=0 TestEnrollmentAndMachinesOnline=0 TestCoturn=0 TestBundleTerminatorIdle=0 TestBundleTerminator=0 TestBundleSignUp=0 TestBundleRestored=0 TestBundleRelayDeniesInward=0 TestBundleRateLimit=0 TestBundlePageLoad=0 TestBundleHealthz=0 TestBundleHeaderTimeout=0 TestBundleHeaders=0 TestBundleConnLimitH2=0 TestBundleConnLimit=0 TestBundleBeforeSnapshot=0 TestAppDiscover=0 TestBundleTLS=0"
PROBE_SECONDS_samesite="TestMachinesForABrowser=0 TestSharing=314 TestApp=184 TestRelayQuotaPerUser=77 TestBehindNAT=43 TestControlChannelBlipKeepsTheTerminal=16 TestRelayBandwidth=21 TestRelaySecond=23 TestRelayPoolsApart=13 TestRelayEgressPerUser=11 TestTerminals=4 TestControlChannelCannotBeTakenOver=4 TestProxyTargetCannotBeChosen=3 TestPeerConnectionReachesOnlyItsOwnApp=3 TestTerminalSurvivesEngineRestart=2 TestSharingApps=2 TestForeignOriginIsRefusedByTheEngine=2 TestTURNCredentials=62 TestSignOutClosesLiveTerminals=1 TestTURNExpiry=0 TestSignIn=0 TestSecondAccountGetsUniformNotFound=0 TestRelayAllowanceMeterDown=0 TestRelayAllowanceCut=0 TestRelayAbandoned=0 TestOwnTabs=0 TestOtherIDIsNeverTheSameID=0 TestEnrollmentAndMachinesOnline=0 TestCoturn=0 TestBundleTLS=0 TestBundleTerminatorIdle=0 TestBundleTerminator=0 TestBundleSignUp=0 TestBundleRestored=0 TestBundleRelayDeniesInward=0 TestBundleRateLimit=0 TestBundlePageLoad=0 TestBundleHealthz=0 TestBundleHeaderTimeout=0 TestBundleHeaders=0 TestBundleConnLimitH2=0 TestBundleConnLimit=0 TestBundleBeforeSnapshot=0 TestAppDiscover=0"
SPEC_SECONDS="own-tabs=13,13,12,18,17,13,48,51,125,51,16,42,0 machines=25 baseline=195 long=115 hostile=100 sharing-apps=94 relay=79 signout=49 nat=66 path=170 frame-site=44 sharing=43 mobile=42 sessions=255 workspace=33 admin=16 restart=11 signin=52 signup=8"
SPEC_SECONDS_firefox="baseline=193 own-tabs=133 long=119 hostile=106 relay=88 signout=64 sharing-apps=56 nat=52 path=170 frame-site=50 workspace=31 signin=14 restart=12 signup=9 sessions=261"
SPEC_SECONDS_webkit="baseline=217 hostile=136 relay=95 signout=72 sharing-apps=60 frame-site=53 nat=52 path=170 workspace=41 long=24 restart=16 signin=14 signup=9 own-tabs=0 sessions=271"
SPEC_SECONDS_samesite="hostile=99 signout=47 frame-site=45 own-tabs=8 sharing-apps=8"
SPEC_SECONDS_lock="lock-base=47 lock-journeys=120,39,33,38,37,90,53,39,43,44,38,32,42,72,60,49,72,144,43,51,50,34,36,32,36,33,72,33,42,39,57,42,36,29,47,41,45,37,60"
REVOKE_SECONDS=98
SPEC_SPLIT_chromium="own-tabs"
SPEC_SPLIT_lock="lock-journeys"
# What E2E_FULL makes bigger (scripts/test/harness/48-main-only.sh checks):
# the soak and transfers of these specs, and the probe's transfers in TestApp.
FULL_SIZE_SPECS="long baseline"
FULL_SIZE_PROBE='^TestApp$'

# deal I N WEIGHTS [SECONDS]: shard I of N of the items on stdin, the last shard
# with SECONDS of other work. Ties break by name so every runner deals the same.
deal() {
  awk -v i="$1" -v n="$2" -v w="$3" -v other="${4:-0}" '
    BEGIN { m = split(w, kv, " "); for (k = 1; k <= m; k++) { split(kv[k], p, "="); sec[p[1]] = p[2] } }
    NF { c++; t[c] = $0; b = $0; sub(/:.*/, "", b); f[c] = b; l[c] = substr($0, length(b) + 2) + 0; per[b]++ }
    END {
      for (a = 1; a <= c; a++) {
        m = split((f[a] in sec) ? sec[f[a]] : 60, each, ",")
        for (k = sum = 0; k < m;) sum += each[++k]
        for (k = nth = 1; k <= c; k++) if (f[k] == f[a] && l[k] < l[a]) nth++
        s[a] = t[a] == f[a] ? sum : m == per[f[a]] ? each[nth] + 0 : sum / per[f[a]]
      }
      for (a = 1; a <= c; a++) for (b = a + 1; b <= c; b++)
        if (s[b] > s[a] || (s[b] == s[a] && t[b] < t[a])) { x = t[a]; t[a] = t[b]; t[b] = x; y = s[a]; s[a] = s[b]; s[b] = y }
      for (k = 1; k <= n; k++) load[k] = k == n ? other + 0 : 0
      for (a = 1; a <= c; a++) {
        best = 1
        for (k = 2; k <= n; k++) if (load[k] < load[best]) best = k
        load[best] += s[a]; got[best] = got[best] t[a] "\n"
      }
      if (got[i] == "") { print "e2e: shard " i "/" n " is empty: fewer items than shards" > "/dev/stderr"; exit 1 }
      printf "%s", got[i]
    }'
}

# Each shard checks the whole deal before taking its own: a deal that dropped
# or repeated an item fails every shard rather than passing one short.
deal_check() {
  local n="$1" w="$2" other="${3:-0}" items k got all=""
  items="$(sed '/^$/d' | sort -u)"
  for ((k = 1; k <= n; k++)); do
    got="$(deal "$k" "$n" "$w" "$other" <<<"$items")" || return 1
    all+="$got"$'\n'
  done
  if [ "$(sed '/^$/d' <<<"$all" | sort)" != "$items" ]; then
    echo "e2e: the $n shards do not hold every item exactly once" >&2
    return 1
  fi
}

# spec_list LOG [SPLIT]: specs in Playwright's --list output, the SPLIT ones
# as name:line. A line it cannot read fails rather than dropping a spec.
spec_list() {
  local line on=0 n=0 total="" re='^  \[[^]]+\] › ([a-z0-9-]+)\.spec\.ts:([0-9]+):[0-9]+ › '
  local -A seen=() items=()
  while IFS= read -r line; do
    if [ "$on" = 0 ]; then
      [ "$line" != "Listing tests:" ] || on=1
      continue
    fi
    if [[ $line =~ ^Total:\ ([0-9]+)\ tests?\ in\ ([0-9]+)\ files?$ ]]; then
      total="${BASH_REMATCH[1]} ${BASH_REMATCH[2]}"
      break
    fi
    if [[ $line =~ $re ]]; then
      seen[${BASH_REMATCH[1]}]=1
      if [[ " ${2:-} " == *" ${BASH_REMATCH[1]} "* ]]; then items["${BASH_REMATCH[1]}:${BASH_REMATCH[2]}"]=1; else items[${BASH_REMATCH[1]}]=1; fi
      n=$((n + 1))
      continue
    fi
    echo "e2e: a line of Playwright's list that is not a test this script can read: $line" >&2
    return 1
  done <"$1"
  [ -n "$total" ] || { echo "e2e: Playwright's list has no \"Listing tests:\" ... \"Total:\" block" >&2; return 1; }
  if [ "$n ${#seen[@]}" != "$total" ]; then
    echo "e2e: read $n tests in ${#seen[@]} files from Playwright's list, which says ${total% *} in ${total#* }" >&2
    return 1
  fi
  printf '%s\n' "${!items[@]}" | sort
}

spec_args() { sed -E 's#^([a-z0-9-]+)(:[0-9]+)?$#specs/\1.spec.ts\2#'; }

probe_shard() {
  local tests w got
  tests="$( (grep -ho '^func Test[A-Za-z0-9_]*' "$REPO_ROOT"/e2e/probe/*_test.go || true) | sed 's/^func //' | (grep -vx TestZZEgress || true) | sort -u)"
  [ -n "$tests" ] || { echo "e2e: no tests in e2e/probe" >&2; return 1; }
  w="PROBE_SECONDS_${E2E_LANE:-}"
  deal_check "$2" "${!w:-$PROBE_SECONDS}" <<<"$tests" || return 1
  got="$(deal "$1" "$2" "${!w:-$PROBE_SECONDS}" <<<"$tests")" || return 1
  printf '^(%s)$\n' "$(paste -sd'|' <<<"$got")"
}

pick_subnet() { lem_pick_subnet e2e "$@"; }
if [ -z "${E2E_NET:-}" ]; then E2E_NET="$(pick_subnet)" || exit 1; fi
if [ -z "${E2E_LAN:-}" ]; then E2E_LAN="$(pick_subnet "$E2E_NET")" || exit 1; fi
export E2E_NET E2E_LAN
# Own tabs need the switch on and frames on another site than app.lem.test;
# the suites expect what this says.
own_tabs_of() {
  local cfg="$REPO_ROOT/e2e/config/${E2E_CONTROL_CONFIG:-control.json}" site
  site="$(awk -F. '{ print $(NF-1) "." $NF }' <<<"${E2E_SUFFIX:-lemhost.test}")"
  if grep -q '"own_tabs": {"enabled": true}' "$cfg" && [ "$site" != lem.test ]; then echo 1; else echo 0; fi
}
E2E_OWN_TABS="$(own_tabs_of)"
export E2E_OWN_TABS
lock_count() { # spec files: how many tests they hold
  ! grep -nE '(^|[^.a-zA-Z])test\(`[^`]*\$\{' "$@" >&2 || { echo "e2e: a lock test made in a loop cannot be counted: write each out" >&2; return 1; }
  cat "$@" | grep -cE '^ *test\('
}
lock_owners() { # specs dir, playwright.config.ts: an account for every try of every journey
  local n tries
  local -a own
  mapfile -t own < <(grep -lE '^ +const who: Person = `owner-' "$1"/lock-*.spec.ts)
  tries="$(sed -nE 's/^  retries: process\.env\.CI \? ([0-9]+) : [0-9]+,$/\1/p' "$2")"
  [ "${#own[@]}" -gt 0 ] && [ -n "$tries" ] || { echo "e2e: the lock journeys' accounts or Playwright's retries cannot be read" >&2; return 1; }
  n="$(lock_count "${own[@]}")" || return 1
  echo $((n * (tries + 1)))
}
# The lock lane's journeys, each on an account of its own (owner-<n>@lem.test):
# the control plane counts what one person asks in a minute, and one journey's
# is not to be spent by the one before.
if [ "${E2E_LANE:-}" = lock ]; then
  LOCK_OWNERS="$(lock_owners "$REPO_ROOT/e2e/tests/specs" "$REPO_ROOT/e2e/tests/playwright.config.ts")" || exit 1
  E2E_MORE_USERS="$(for ((i = 1; i <= LOCK_OWNERS; i++)); do
    printf ',{"sub":"owner-%d","email":"owner-%d@lem.test","email_verified":true,"name":"Owner %d"}' "$i" "$i" "$i"
  done)"
  export E2E_MORE_USERS
fi
COMPOSE=(docker compose --file e2e/compose.yaml --project-name "$E2E_PROJECT")

# Tears the topology down if the script dies without doing so (SIGKILL, a
# killed CI step).
start_reaper() { lem_reaper 'lem_teardown_project "$1"' "$E2E_PROJECT"; }

cleanup() {
  local rc=$?
  set +e
  trap '' INT TERM HUP
  # What is left to do needs few: the next lane may start.
  lem_cores_give
  say "collecting logs into $OUT"
  timeout 60 "${COMPOSE[@]}" --profile run logs --no-color --timestamps >"$OUT/compose.log" 2>&1
  timeout 60 "${COMPOSE[@]}" cp dns:/logs "$OUT/logs" >/dev/null 2>&1
  say "tearing down $E2E_PROJECT"
  lem_clean_place
  lem_teardown_project "$E2E_PROJECT" || rc=1
  say "wall clock: $((SECONDS - started)) s"
  [ -n "${E2E_LANE:-}" ] || lem_checkout_footprint
  exit "$rc"
}

# Containment, checked on what Docker created rather than on compose.yaml.
check_containment() {
  local net="${E2E_PROJECT}_e2e" lan="${E2E_PROJECT}_lan" bad=0 id name ids n
  for n in "$net" "$lan"; do
    if [ "$(docker network inspect --format '{{.Internal}}' "$n")" != "true" ]; then
      echo "containment: network $n is not internal" >&2
      bad=1
    fi
  done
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

# Answered once it listens again (port 8082), or the next page would get the
# edge's 502.
control_again() {
  "${COMPOSE[@]}" restart control >/dev/null 2>&1 &&
    timeout 30 "${COMPOSE[@]}" exec -T control sh -c 'until grep -qs ":1F92 0*:0000 0A" /proc/net/tcp /proc/net/tcp6; do sleep 0.1; done' >/dev/null 2>&1
}

turn_back() {
  local i
  for i in $(seq 1 60); do
    if "${COMPOSE[@]}" exec -T meter sh -c 'grep -q ":0D96 " /proc/net/udp && grep -q ":01BB 00000000:0000 0A" /proc/net/tcp &&
      [ "$(cat /var/lib/lem-control/meter-status 2>/dev/null)" = ok ]' >/dev/null 2>&1; then
      say "coturn listens and the meter reports again ($((i / 2)) s)"
      return 0
    fi
    sleep 0.5
  done
  say "coturn or the meter not back within 30 s"
  return 1
}

# The probe asks for actions in <logs>/ctl/<id>.req; only those listed here run.
serve_requests() {
  local req id action res how note out
  while [ "$(docker inspect --format '{{.State.Running}}' "$RUNNER" 2>/dev/null)" = "true" ]; do
    for req in $("${COMPOSE[@]}" exec -T dns sh -c 'cd /logs/ctl 2>/dev/null && ls *.req 2>/dev/null' || true); do
      id="${req%.req}"
      action="$("${COMPOSE[@]}" exec -T dns cat "/logs/ctl/$req" | tr -d '\r\n')"
      case "$action" in
        "restart a-engine" | "restart b-engine" | "restart edge-engine" | "restart control" | \
        "stop a-engine" | "start a-engine" | "stop b-engine" | "start b-engine" | \
        "stop c-engine" | "start c-engine" | \
        "stop control" | "start control" | "stop meter" | "start meter")
          say "asked: $action"
          if "${COMPOSE[@]}" ${action} >/dev/null 2>&1; then res=ok; else res="failed"; fi ;;
        "udp-block c" | "udp-open c")
          say "asked: $action"
          if "${COMPOSE[@]}" exec -T nat sh /usr/local/bin/nat.sh udp "$([ "${action% c}" = udp-block ] && echo blocked || echo open)" >/dev/null 2>&1; then
            res=ok
          else res="failed"; fi ;;
        "udp-block browsers" | "udp-open browsers")
          say "asked: $action"
          if "${COMPOSE[@]}" run --rm --no-deps -T relay-door browsers-udp "$([ "${action% browsers}" = udp-block ] && echo blocked || echo open)" >/dev/null 2>&1; then
            res=ok
          else res="failed"; fi ;;
        "cut c" | "outage c" | "uncut c" | "direct c" | "nodirect c" | "stall c")
          say "asked: $action"
          case "$action" in
            "cut c") how="cut on" ;;
            "outage c") how="cut all" ;;
            "direct c") how="direct on" ;;
            "nodirect c") how="direct off" ;;
            "stall c") how="direct stall" ;;
            *) how="cut off" ;;
          esac
          # shellcheck disable=SC2086 # two words
          if out="$("${COMPOSE[@]}" exec -T nat sh /usr/local/bin/nat.sh $how 2>&1)"; then
            res=ok
          else res="failed"; fi
          say "$out" ;;
        "relay-cancel "*)
          # What a test left on the relay and nothing gives back any more (e2e/tests/lib/leave.ts).
          say "asked: $action"
          # shellcheck disable=SC2086 # the sessions' ids
          if [[ "$action" =~ ^relay-cancel(\ [0-9]{18})+$ ]] &&
            timeout 60 "${COMPOSE[@]}" exec -T coturn bash /usr/local/bin/relay-cancel.sh ${action#relay-cancel } >/dev/null 2>&1; then res=ok; else res="failed"; fi ;;
        "relayed c")
          # The suites see only the logs volume.
          if "${COMPOSE[@]}" exec -T nat sh /usr/local/bin/nat.sh relayed 2>/dev/null |
            "${COMPOSE[@]}" exec -T dns sh -c 'cat >/logs/c-relayed.tmp && mv /logs/c-relayed.tmp /logs/c-relayed.log'; then
            res=ok
          else res="failed"; fi ;;
        "delay c "[0-9] | "delay c "[0-9][0-9] | "delay c "[0-9][0-9][0-9])
          say "asked: $action"
          # shellcheck disable=SC2086 # two words
          if out="$("${COMPOSE[@]}" exec -T nat sh /usr/local/bin/nat.sh delay ${action#delay c } 2>&1)"; then
            res=ok
          else res="failed"; fi
          say "$out" ;;
        "coturn-edge 0" | "coturn-edge 500")
          say "asked: $action"
          if timeout 60 "${COMPOSE[@]}" exec -T coturn sh /usr/local/bin/coturn-edge.sh "${action#* }" >/dev/null; then res=ok; else res="failed"; fi ;;
        "restart coturn")
          # The meter shares coturn's network namespace and loses it with the
          # old container, so it restarts too. The cut lane only: no relay
          # accounting runs there. Answered once both are back, or the spec
          # would meet a relay not up yet.
          say "asked: $action"
          if [ "${E2E_LANE:-}" = cut ] &&
            "${COMPOSE[@]}" exec -T meter rm -f /var/lib/lem-control/meter-status &&
            "${COMPOSE[@]}" restart coturn >/dev/null 2>&1 &&
            "${COMPOSE[@]}" restart meter >/dev/null 2>&1 &&
            turn_back; then res=ok; else res="failed"; fi ;;
        "dump control meter")
          # The suites see only the logs volume.
          say "asked: $action"
          if "${COMPOSE[@]}" logs --no-color --timestamps control meter 2>&1 |
            "${COMPOSE[@]}" exec -T dns sh -c 'cat >/logs/control-meter.log.tmp && mv /logs/control-meter.log.tmp /logs/control-meter.log'; then
            res=ok
          else res="failed"; fi ;;
        "reenrol b-engine")
          # The state directory moved aside, as lem install does when the person says yes.
          say "asked: $action"
          if "${COMPOSE[@]}" exec -T b-engine sh -c 'mv "$XDG_STATE_HOME/lem" "$XDG_STATE_HOME/lem.removed"' &&
            "${COMPOSE[@]}" restart b-engine >/dev/null 2>&1; then res=ok; else res="failed"; fi ;;
        "agent-view off u_"* | "agent-view default u_"*)
          # Off for this account, or as for every other again, as an operator
          # does it. A machine hears it as its engine connects.
          say "asked: $action"
          how="${action#agent-view }" note=()
          [ "${how% *}" = default ] || note=(--note "a spec of the suites")
          if [[ "$how" =~ ^(off|default)\ u_[0-9A-Z]{26}$ ]] &&
            "${COMPOSE[@]}" exec -T control lem-control admin entitle "${how#* }" "agent_view=${how% *}" "${note[@]}" >/dev/null 2>&1; then res=ok; else res="failed"; fi ;;
        "lock-status "[abc] | "lock-off "[abc] | "damage-lock "[abc] | "make-old-lock "[abc] | "old-lock "[abc] | "read-state "[abc] | "write-state "[abc])
          # The lock lane only: a machine under Lock, or with a damaged one,
          # refuses the browsers of every other spec.
          say "asked: $action"
          if [ "${E2E_LANE:-}" = lock ] &&
            timeout 60 "${COMPOSE[@]}" exec -T "${action##* }-engine" lock-cli.sh "${action% *}" >/dev/null 2>&1; then
            res=ok
          else res="failed"; fi ;;
        "offer-lock "true | "offer-lock "false)
          # The lock lane only: whether this deployment offers Lock, which the
          # control plane reads as it starts.
          say "asked: $action"
          # shellcheck disable=SC2016 # expanded in the container
          if [ "${E2E_LANE:-}" = lock ] &&
            "${COMPOSE[@]}" exec -T -u 0 control sh -c 'sed -i "s/\"lock\": {\"enabled\": [a-z]*}/\"lock\": {\"enabled\": $1}/" "$LEM_CONFIG" && grep -q "\"enabled\": $1}," "$LEM_CONFIG"' sh "${action##* }" >/dev/null 2>&1 &&
            control_again; then res=ok; else res="failed"; fi ;;
        "control-is proto16" | "control-is lies" | "control-is shipped")
          # The lock lane only: the control plane from before machines reached each other, one that lies about who
          # is in a network, or the one that ships (e2e/config/control.sh).
          say "asked: $action"
          how="rm -f /etc/lem-control/program"
          [ "${action#* }" = shipped ] || how="echo ${action#* } >/etc/lem-control/program"
          if [ "${E2E_LANE:-}" = lock ] &&
            "${COMPOSE[@]}" exec -T -u 0 control sh -c "$how" >/dev/null 2>&1 &&
            control_again; then res=ok; else res="failed"; fi ;;
        "offers shipped")
          # Asked of the program that runs, by the versions it says it offers.
          # shellcheck disable=SC2016 # expanded in the container
          if out="$("${COMPOSE[@]}" exec -T control sh -c 'for p in /proc/[0-9]*/exe; do
              e="$(readlink "$p")" || continue
              case "$e" in */lem-control*) echo "${e##*/}: $("$e" version --protocol | sort -n | tail -n 1)" ;; esac
            done' 2>/dev/null)" && [ "$out" = "lem-control: 17" ]; then res=ok; else res="the control plane is ${out:-not running}"; fi ;;
        "reenrol all")
          # The lock lane only: the machines go to another account, with nothing
          # left of the one before. Its log goes too, or a link shown there
          # earlier would be taken for the new one. The control plane counts the
          # machines added in an hour in memory, and the lane adds more than one
          # network may: it starts anew for each account.
          say "asked: $action"
          res=ok
          if [ "${E2E_LANE:-}" != lock ] || ! "${COMPOSE[@]}" start a-engine b-engine c-engine >/dev/null 2>&1; then res="failed"; fi
          for how in a b c; do
            [ "$res" = ok ] || break
            # shellcheck disable=SC2016 # expanded in the container
            "${COMPOSE[@]}" exec -T "$how-engine" sh -c 'rm -rf "${XDG_STATE_HOME:?}/lem" "/logs/$MACHINE-enroll.log"' >/dev/null 2>&1 || res="failed"
          done
          if [ "$res" = ok ] && ! { control_again && "${COMPOSE[@]}" restart a-engine b-engine c-engine >/dev/null 2>&1; }; then res="failed"; fi ;;
        *) res="refused: not on the list" ;;
      esac
      # Renamed into place: the probe reads <id>.done as soon as it exists.
      "${COMPOSE[@]}" exec -T dns sh -c 'echo "$1" >"/logs/ctl/$2.done.tmp" && mv "/logs/ctl/$2.done.tmp" "/logs/ctl/$2.done" && rm -f "/logs/ctl/$3"' sh "$res" "$id" "$req"
    done
    sleep 1
  done
}

OUT="$(lem_fresh_out "$OUT" "$REPO_ROOT/e2e/out")" || exit 1

# IDs come from the build's own metadata, not read back from the tags, which
# another build may move. Prints the record; what it says goes to stderr.
build_record() {
  local rec refs r
  say "building images (lem-e2e/*:$E2E_TAG, builder $LEM_BUILDER)" >&2
  lem_builder >&2 || return 1
  rec="$(lem_compose_build "${COMPOSE[@]}" --profile run)" || return 1
  refs="$("${COMPOSE[@]}" --profile run config --images)" || return 1
  for r in $(sort -u <<<"$refs"); do
    awk -v r="$r" '$1 == r {f = 1} END {exit !f}' <<<"$rec" || rec="$rec"$'\n'"$r -"
  done
  lem_after_build
  printf '%s\n' "$rec"
}

# With E2E_IMAGES_FILE, runs given the same file share one build.
build_images() {
  if [ -n "${E2E_IMAGES_FILE:-}" ]; then
    E2E_IMAGES="$(lem_build_once "$E2E_IMAGES_FILE" build_record)"
  else
    E2E_IMAGES="$(build_record)"
  fi
  export E2E_IMAGES
  printf '%s\n' "$E2E_IMAGES" | sed 's/^/==> image /'
}

record_images() {
  E2E_IMAGES="$(lem_image_ids $("${COMPOSE[@]}" --profile run config --images | sort -u))"
  export E2E_IMAGES
  printf '%s\n' "$E2E_IMAGES" | sed 's/^/==> image /'
}

check_images() {
  if ! lem_check_images "$E2E_IMAGES" "$E2E_PROJECT"; then
    echo "e2e: ABORTING before $1: the images changed under this run (another build moved lem-e2e/*:$E2E_TAG?), and compose would recreate the topology from them" >&2
    exit 1
  fi
}

# lanes_dealt LANES [PROBE-ARGS...]: the whole probe is two topologies. Its
# tests invite as one owner, who in one topology would pass the limit on a
# user's invitations for a day. A run of chosen tests stays one.
lanes_dealt() {
  local tok
  for tok in $1; do
    if [ "$tok" = probe ] && [ $# = 1 ] && [ "${E2E_FULL_ONLY:-}" != 1 ]; then tok="probe:1/2 probe:2/2"; fi
    printf '%s ' "$tok"
  done
}

run_lanes() {
  local l nets=() pids=() names=() net lan phases i rc=0
  [ "${LEM_RETRIED_PASS:-}" != report ] || say "a test that passes only on its retry is reported, not fatal (the merge queue, main)"
  say "mode: $([ "${E2E_FULL:-}" = 1 ] && echo 'full (E2E_FULL=1)' || echo 'short (E2E_FULL=1 for the full soak and transfers)')"
  build_images
  # Each lane writes to a log of its own.
  [ -n "${LEM_WAITS:-}" ] || lem_waits "$OUT/waits"
  trap 'kill "${pids[@]}" ${LEM_WAITS_PID:-} 2>/dev/null; wait' INT TERM
  local tok shard name
  for tok in $(lanes_dealt "$LANES" "$@"); do
    l="${tok%%:*}" shard="" name="$tok"
    if [ "$tok" != "$l" ]; then
      shard="${tok#*:}"
      if ! [[ $shard =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
        echo "e2e: lane $tok: a shard is lane:i/n, 1 <= i <= n" >&2
        return 1
      fi
      case "$l" in chromium | firefox | webkit | probe | samesite | lock) ;; *) echo "e2e: lane $l is not sharded" >&2; return 1 ;; esac
      name="$l-${shard%/*}"
    fi
    case "$l" in
      # Removal runs once, in the first shard: spec_shard counts its seconds.
      chromium)
        phases="enroll browsers egress"
        if [ -z "$shard" ] || [ "${shard%/*}" = 1 ]; then phases="enroll browsers revoke egress"; fi
        ;;
      firefox | webkit) phases="enroll browsers egress" ;;
      probe | allowance) phases="probe egress" ;;
      samesite) phases="enroll browsers probe egress" ;;
      smoke | cut | lock) phases="enroll browsers egress" ;;
      *) echo "e2e: unknown lane $l" >&2; return 1 ;;
    esac
    local projects="$l" pw="${PW_ARGS:-}" run=""
    # Main's full-size job (e2e.yml's e2e-full): only what E2E_FULL changes, the
    # rest being the queue's to prove at the short size.
    if [ "${E2E_FULL_ONLY:-}" = 1 ]; then
      [ "${E2E_FULL:-}" = 1 ] && [ -z "$shard" ] || { echo "e2e: E2E_FULL_ONLY takes E2E_FULL=1 and whole lanes" >&2; return 1; }
      case "$l" in
        chromium | firefox | webkit) pw="${pw:+$pw }$(printf 'specs/%s.spec.ts ' $FULL_SIZE_SPECS)" ;;
        probe | samesite) phases="probe egress" run="$FULL_SIZE_PROBE" ;;
        *) echo "e2e: lane $l has no full-size test" >&2; return 1 ;;
      esac
    fi
    if [ "$l" = smoke ]; then
      projects=chromium
      # Playwright drops a renamed spec without a word.
      for s in ${E2E_SMOKE_SPECS:-baseline signin workspace}; do
        [ -f "$REPO_ROOT/e2e/tests/specs/$s.spec.ts" ] || { echo "e2e: smoke spec e2e/tests/specs/$s.spec.ts does not exist" >&2; return 1; }
        pw="${pw:+$pw }specs/$s.spec.ts"
      done
    fi
    local cfg="${E2E_CONTROL_CONFIG:-}" suffix="${E2E_SUFFIX:-}"
    # The allowance lane leaves own tabs off on a cross-site layout, so
    # TestOwnTabs checks the switch there; samesite checks the site gate.
    if [ "$l" = allowance ]; then cfg=control-allowance.json run='^(TestRelayAllowance.*|TestOwnTabs)$'; fi
    if [ "$l" = samesite ]; then cfg=control-samesite.json suffix=u.lem.test; fi
    # Off by default: no other lane is offered Lock.
    if [ "$l" = lock ]; then cfg=control-lock.json; fi
    net="$(pick_subnet "${nets[@]}")"
    nets+=("$net")
    lan="$(pick_subnet "${nets[@]}")"
    nets+=("$lan")
    say "lane $name: $phases on $net.0/24 (machine c behind NAT on $lan.0/24)"
    E2E_LANE="$l" E2E_SHARD="$shard" E2E_PROJECT="$E2E_PROJECT-$name" E2E_NET="$net" E2E_LAN="$lan" E2E_OUT="$OUT/$name" \
      E2E_PHASES="$phases" E2E_PROJECTS="$projects" PW_ARGS="$pw" E2E_SKIP_BUILD=1 E2E_CONTROL_CONFIG="$cfg" E2E_PROBE_RUN="$run" E2E_SUFFIX="$suffix" \
      LEM_CORES_RUN="$LEM_RUN" bash "$REPO_ROOT/scripts/e2e.sh" "$@" >"$OUT/$name.log" 2>&1 &
    pids+=("$!")
    # Not counted, so one after the other.
    [ "${LEM_CORES_OFF:-}" != 1 ] || wait "$!" || true
    names+=("$name")
  done
  for i in "${!pids[@]}"; do
    if wait "${pids[$i]}"; then say "lane ${names[$i]}: ok"; else say "lane ${names[$i]}: FAILED"; rc=1; fi
    grep -E -- '^==> (phase .*: exit|wall clock)|--- FAIL|✘|[0-9]+ (passed|failed|flaky|skipped)|^PASSED ONLY ON RETRY:' "$OUT/${names[$i]}.log" | sed "s/^/  [${names[$i]}] /" || true
  done
  [ -z "${LEM_WAITS_PID:-}" ] || kill "$LEM_WAITS_PID" 2>/dev/null || true
  say "wall clock: $((SECONDS - started)) s"
  lem_checkout_footprint
  return "$rc"
}

if [ -z "${E2E_LANE:-}" ] && [ -z "${E2E_PHASES:-}" ] && [ -z "${E2E_PROJECTS:-}" ]; then
  # So that it knows when they cannot be counted.
  lem_cores_on || true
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
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP
start_reaper

lem_cores_browser lane "--project=$PROJECTS"
lem_cores_take "$REPLY"
say "starting the topology"
check_images up
"${COMPOSE[@]}" up --detach --quiet-pull

say "checking containment"
check_containment

# carol is left out on purpose, and bob's GitHub address is unverified so that
# entry admits nobody (signup.spec.ts). erin is allowed by subject because her
# address is unverified (probe_sharing_test.go).
say "allowing the harness's users (lem-control admin allow)"
for entry in "idp alice@lem.test" "idp bob@lem.test" "github alice@lem.test" "github bob@lem.test" \
  "idp dave@lem.test" "idp https://idp.lem.test erin"; do
  # shellcheck disable=SC2086 # the provider and the address are two words
  if ! "${COMPOSE[@]}" exec -T control lem-control admin allow $entry; then
    echo "e2e: lem-control admin allow $entry failed" >&2
    exit 1
  fi
done

if [ "${E2E_LANE:-}" = lock ]; then
  # shellcheck disable=SC2016 # expanded in the container
  "${COMPOSE[@]}" exec -T control sh -c 'i=1; while [ "$i" -le "$1" ]; do lem-control admin allow idp "owner-$i@lem.test" || exit 1; i=$((i + 1)); done' sh "$LOCK_OWNERS" >/dev/null ||
    { echo "e2e: lem-control admin allow failed for the lock lane's accounts" >&2; exit 1; }
fi

phase() {
  local name="$1" code
  shift
  say "phase $name"
  check_images "phase $name"
  docker rm -f "$RUNNER" >/dev/null 2>&1 || true
  "${COMPOSE[@]}" run --detach --name "$RUNNER" "$@" >/dev/null 2>"$OUT/run-$name.err" ||
    { cat "$OUT/run-$name.err" >&2; exit 1; }
  cat "$OUT/run-$name.err" >&2
  # A tag moved between the check above and `run` would give a runner of other code.
  check_images "phase $name (its runner)"
  if grep -q Recreate "$OUT/run-$name.err"; then
    echo "e2e: ABORTING: compose recreated containers of the topology for phase $name" >&2
    exit 1
  fi
  serve_requests
  code="$(docker inspect --format '{{.State.ExitCode}}' "$RUNNER")"
  docker logs "$RUNNER" >"$OUT/$name.log" 2>&1
  local copied=0
  docker cp "$RUNNER:/e2e/tests/results" "$OUT/playwright-$name" >/dev/null 2>&1 || copied=$?
  grep -E -- '--- (PASS|FAIL|SKIP)|^(PASS|FAIL)$|✘|[0-9]+ (passed|failed|flaky|skipped)|^PASSED ONLY ON RETRY:' "$OUT/$name.log" | tail -80 || true
  say "phase $name: exit $code"
  [ "$code" = "0" ] || rc=1
  if [ "$1" = playwright ] && ! lem_retried_record_ok "$copied" "$OUT/playwright-$name" "$OUT/$name.log"; then rc=1; fi
}

# The lock lane's tests are what shows that a machine refuses a browser, so
# none may drop out unseen: how many there are, and the reasons for which one
# may be skipped, a pattern. No reason: none may.
LOCK_TESTS=47
# lock_lane_ok RESULTS LIST ARG...: RESULTS is Playwright's JSON report; LIST
# its --list output, with the ARGs of this shard, or - for a whole lane. Every
# test ran and passed: a skipped one is red too. Says it in one line.
lock_lane_ok() {
  local results="$1" list="$2" all want a n passed line
  shift 2
  if ! n="$(jq -e '[.. | objects | select(has("specs")) | .specs[].tests[]] | length' "$results" 2>/dev/null)"; then
    echo "e2e: the lock lane ran no browser test: $results does not say what passed" >&2
    return 1
  fi
  all="$n" want="$n"
  if [ "$list" != - ]; then
    all="$(grep -c '^  \[lock\] › ' "$list")" || all=0
    want=0
    for a in "$@"; do want=$((want + $(grep -cF "[lock] › ${a#specs/}:" "$list" || true))); done
  fi
  passed="$(jq '[.. | objects | select(has("specs")) | .specs[].tests[] | select(.results[-1].status == "passed")] | length' "$results")" || return 1
  line="lock lane: $passed of $n tests passed"
  say "$line"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf -- '- %s\n' "$line" >>"$GITHUB_STEP_SUMMARY"
  [ "$all" -ge "$LOCK_TESTS" ] || { echo "e2e: the lock lane has $all tests, fewer than $LOCK_TESTS (LOCK_TESTS)" >&2; return 1; }
  [ "$n" = "$want" ] && [ "$n" -gt 0 ] || { echo "e2e: $n tests ran in the lock lane, of $want" >&2; return 1; }
  [ "$passed" = "$n" ] || { echo "e2e: not every test of the lock lane ran and passed" >&2; return 1; }
}

rc=0
projects=()
for p in $PROJECTS; do projects+=(--project="$p"); done
# No --pass-with-no-tests anywhere: an empty shard fails.
pw_shard=() probe_run="${E2E_PROBE_RUN:-}"
if [ -n "${E2E_SHARD:-}" ] && [[ " $PHASES " == *" probe "* ]]; then
  [ -z "$probe_run" ] || { echo "e2e: E2E_SHARD and E2E_PROBE_RUN together: the shard would not hold" >&2; exit 2; }
  probe_run="$(probe_shard "${E2E_SHARD%/*}" "${E2E_SHARD#*/}")" || exit 1
  say "probe shard $E2E_SHARD: $probe_run"
fi
spec_shard() {
  local i="${E2E_SHARD%/*}" n="${E2E_SHARD#*/}" specs w got split other=0
  phase list playwright pnpm exec playwright test --list "${projects[@]}"
  split="SPEC_SPLIT_${E2E_LANE:-}"
  specs="$(spec_list "$OUT/list.log" "${!split:-}")" || exit 1
  [ -n "$specs" ] || { echo "e2e: Playwright listed no spec for ${PROJECTS}" >&2; exit 1; }
  w="SPEC_SECONDS_${E2E_LANE:-}"
  case "${E2E_LANE:-}" in chromium) other="$REVOKE_SECONDS" ;; esac
  deal_check "$n" "${!w:-$SPEC_SECONDS}" "$other" <<<"$specs" || exit 1
  # Dealt from the other end: a lane's first shard has the removal, or the
  # heaviest probes.
  got="$(deal "$((n + 1 - i))" "$n" "${!w:-$SPEC_SECONDS}" "$other" <<<"$specs")" || exit 1
  mapfile -t pw_shard < <(spec_args <<<"$got")
  say "browser shard $E2E_SHARD: ${pw_shard[*]}"
}
# Milliseconds. What is left of the job's 30 minutes builds the images, starts
# the topology and uploads the logs. A green shard takes up to 18 minutes.
shard_limit() { if [ "${E2E_LANE:-}" = lock ]; then echo 1200000; else echo 1440000; fi; }
for ph in $PHASES; do
  case "$ph" in
    enroll) phase enroll playwright pnpm exec playwright test --project=enroll ;;
    browsers)
      [ -z "${E2E_SHARD:-}" ] || spec_shard
      # The limits of a part's tests, each run twice, come to more than the
      # job's (e2e.yml): stopped here, a bad run still says what it did.
      limit=()
      [ -z "${E2E_SHARD:-}" ] || limit=(--global-timeout="$(shard_limit)")
      phase browsers playwright pnpm exec playwright test "${projects[@]}" "${pw_shard[@]}" "${limit[@]}" ${PW_ARGS:-}
      ;;
    probe) phase probe probe -test.v -test.timeout 45m -test.skip '^TestZZEgress$' ${probe_run:+-test.run "$probe_run"} "$@" ;;
    revoke) phase revoke playwright pnpm exec playwright test --project=revoke ;;
    # scripts/term-bench.sh's measurements, with its TERM_BENCH_* settings. No
    # lane has this phase: it asserts nothing about Lem.
    bench)
      # Quiet is judged here and not when the script started: the build is
      # behind, the machines are enrolled, and the first figure is next. Busy
      # is another harness run's containers, or a load average above an eighth
      # of the processors: the browser, the engine and the terminal server
      # each want a core to themselves.
      bench_others() { docker ps --filter "label=$LEM_LABEL" --format '{{.Names}}' | grep -vc "^$E2E_PROJECT-" || true; }
      bench_busy() {
        local limit
        limit="$(($(nproc) / 8))"
        [ "$(bench_others)" != 0 ] || awk -v l="$((limit > 0 ? limit : 1))" '{ exit !($1 > l) }' /proc/loadavg
      }
      # The build's own load takes a minute to leave the average.
      waited=0
      while bench_busy && [ "$waited" -lt "$([ -n "${TERM_BENCH_WAIT:-}" ] && echo 1800 || echo 60)" ]; do
        [ "$((waited % 300))" != 0 ] || say "waiting for a quiet machine: load $(cut -d' ' -f1-3 /proc/loadavg); containers of other harness runs: $(bench_others)"
        sleep 15
        waited=$((waited + 15))
      done
      if bench_busy; then
        bench_host="TAKEN UNDER LOAD: load average $(cut -d' ' -f1-3 /proc/loadavg) and $(bench_others) containers of other harness runs just before the first section"
      else
        bench_host="quiet just before the first section: load average $(cut -d' ' -f1-3 /proc/loadavg), no other harness run"
      fi
      say "$bench_host"
      # By name: the runner has no use for a path on the host.
      bench_env=("TERM_BENCH_HOST=$bench_host")
      for v in TERM_BENCH_ONLY TERM_BENCH_PATH TERM_BENCH_DELAY TERM_BENCH_KEYS TERM_BENCH_QUERIES TERM_BENCH_MB TERM_BENCH_RUNS TERM_BENCH_ATTACHES TERM_BENCH_TERMINALS; do
        [ -z "${!v:-}" ] || bench_env+=("$v=${!v}")
      done
      phase bench playwright env "${bench_env[@]}" pnpm exec playwright test --config=bench/playwright.config.ts
      ;;
    # Last: it checks what every earlier phase asked the resolvers.
    egress) phase egress probe -test.v -test.run '^TestZZEgress$' ;;
    *) echo "e2e: unknown phase $ph" >&2; rc=1 ;;
  esac
  if [ "$ph" = enroll ] && [ "$rc" != 0 ]; then break; fi
done
# Whatever the phases were. A person's own choice of tests is not the lane.
if [ "${E2E_LANE:-}" = lock ] && { [ -z "${PW_ARGS:-}" ] || [ -n "${CI:-}" ]; }; then
  lock_list=-
  [ -z "${E2E_SHARD:-}" ] || lock_list="$OUT/list.log"
  lock_lane_ok "$OUT/playwright-browsers/results.json" "$lock_list" "${pw_shard[@]}" || rc=1
fi
exit "$rc"
