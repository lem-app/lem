#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.
#
# A failing test fails the script that ran it, or no job would be red. Each
# suite's script runs here whole, in a tree of its own, against a docker whose
# containers end as told; what builds, waits for or cleans up the machine does
# nothing. bundle-test.sh alone is held by its end: most of it is what its
# containers answer.
SE=/tmp/se
rm -rf "$SE" && mkdir -p "$SE/bin" "$SE/tree/deploy/test" "$SE/tree/web/tests-runtime/tests/specs"
cp -r scripts "$SE/tree/"
cp -r /work/e2e-src "$SE/tree/e2e"
echo COTURN_IMAGE=turn >"$SE/tree/deploy/pins.env"
touch "$SE/tree/deploy/test/test-pins.env" "$SE/tree/web/tests-runtime/tests/specs/a.spec.ts"
cat >>"$SE/tree/scripts/lib/build.sh" <<'EOF'
docker() { command docker "$@"; }
for f in lem_builder lem_after_build lem_disk_room lem_checkout_footprint lem_teardown_project lem_reaper lem_clean_place \
  lem_clean lem_clean_alone lem_host_enter lem_host_leave lem_check_images lem_deps_contexts lem_waits; do
  eval "$f() { :; }"
done
lem_make_network() { REPLY=10.99.0; }
lem_pick_subnet() { echo 10.99.0; }
lem_compose_build() { echo "img sha256:1"; }
lem_build_retry() { while [ $# -gt 0 ]; do [ "$1" != --iidfile ] || echo sha256:1 >"$2"; shift; done; }
EOF
cat >>"$SE/tree/scripts/lib/cores.sh" <<'EOF'
for f in lem_cores_give lem_cores_on lem_all_engines_ok; do eval "$f() { :; }"; done
lem_cores_take() { LEM_CORES_GOT=2 LEM_CORES_CAP=2; }
lem_cores_browser() { REPLY="$1"; }
EOF
printf '#!/bin/sh\n[ "$*" != "rev-parse --show-toplevel" ] || echo /tmp/se/tree\n' >"$SE/bin/git"
# A container fails where its name and command, on one line, hold $SE_FAIL.
cat >"$SE/bin/docker" <<'EOF'
#!/usr/bin/env bash
all=" $* " S=/tmp/se/state
ends() { [ -z "${SE_FAIL:-}" ] || ! grep -qE -- "$SE_FAIL" <<<"$1"; }
code_of() { if [ -s "$S/$1" ] && ends "$(cat "$S/$1")"; then echo 0; else echo 1; fi; }
echo "$all" >>/tmp/se/calls
[[ "$all" != " run "*" -i "* ]] || cat >/dev/null
case "$all" in
  *" run --detach "*) for ((i = 1; i < $#; i++)); do [ "${!i}" != --name ] || { i=$((i + 1)); echo "$all" >"$S/${!i}"; }; done ;;
  " compose "*" config --images "*) echo img ;;
  " compose "*" ps "*) echo c1 ;;
  " network inspect "*) echo true ;;
  " inspect "*".State.ExitCode"*) code_of "${!#}" ;;
  " inspect "*".State.Running"*) echo false ;;
  " inspect "*"{{.Name}} {{.HostConfig"*) echo "/c1 false none 0 volume" ;;
  " inspect "*"{{.HostConfig"*) echo "false none 0 caps= volume" ;;
  " inspect "*) echo /c1 ;;
  " wait "*) code_of "$2" ;;
  " logs "*) echo "Running 3 tests using 1 worker" ;;
  " exec "*" getent "*) echo 0 ;;
  " exec "*" is-system-running "*) echo running ;;
  " exec "*"-g1"*lem-installer-test-entry*)
    echo "no root-owned marker; run as root; /home is a mount point; PID 1 is not systemd; PID 1 is not lem-installer-test-init"
    ! ends "$all" ;;
  " exec "*lem-installer-test-entry*)
    echo "installer-test: 5 passed, 0 failed"
    ends "$all" ;;
  " run -d "*) ;;
  " run "*mountinfo*) echo "cgroup2 rw" ;;
  " run "*" --part "*)
    p="${*: -1}"
    bash /work/repo/scripts/test/harness-test.sh --parts "${p#*/}" | sed -n "s/^${p%/*} /harness-test: seconds 1.0 /p"
    ends "$all" ;;
  " run "*) ends "$all" ;;
esac
EOF
chmod +x "$SE/bin/git" "$SE/bin/docker"
cat >"$SE/bundle.sh" <<'EOF'
# bundle-test.sh from its last "done" on, after a check that failed, or none.
f=/tmp/se/tree/scripts/bundle-test.sh
set -euo pipefail
say() { :; }; part() { false; }
lem_clean() { :; }; lem_teardown_project() { :; }; lem_checkout_footprint() { :; }
for v in P WORLD CP TURN; do eval "$v=$v"; done
declare -A LANE_PID=()
WORLDC=(docker) CPC=(docker) TURNC=(docker) OUT=/tmp/se/out RESULTS=/dev/null started=0 rc=0
eval "$(sed -n '/^fail() {/,/^}/p; /^cleanup() {/,/^}/p; /^trap /p' "$f")"
[ -z "$SE_FAIL" ] || fail "a check"
eval "$(sed -n '/^say "done"$/,$p' "$f")"
EOF
se() { # WHAT FAILS, or nothing, then the run: its status
  local fail="$1"
  shift
  rm -rf "$SE/state" "$SE/out" "$SE/calls" && mkdir -p "$SE/state" "$SE/out"
  (cd "$SE/tree" && env -u LEM_BUILDER -u LEM_HARNESS_BUDGET -u LEM_RETRIED_PASS PATH="$SE/bin:$PATH" SE_FAIL="$fail" GITHUB_ACTIONS=true LEM_CORES_OFF=1 \
    RT_OUT="$SE/out/rt" E2E_OUT="$SE/out/e2e" LEM_INSTALLER_OUT="$SE/out/installer" BURN_IN_OUT="$SE/out/burn-in" timeout 60 "$@") >"$SE/said" 2>&1
}
se_script() { grep -oE '(e2e|runtime-e2e|go-test|faults|harness-test|release-test|installer-test|merged-build|burn-in|bundle)\.sh' <<<"$1" | sed 's/^bundle\./bundle-test./'; }
se_red() { local rc=0; se "$1" "${SE_RUN[@]}" || rc=$?; [ "$rc" = 1 ]; }
se_lost() { # what fails, a sed script: with it in the suite's script the run is green all the same
  local f rc=0
  f="$SE/tree/scripts/$(se_script "${SE_RUN[*]}")"
  cp "$f" "$SE/keep"
  sed -i "$2" "$f"
  ! cmp -s "$f" "$SE/keep" && se "$1" "${SE_RUN[@]}" || rc=1
  cp "$SE/keep" "$f"
  return "$rc"
}
# What runs (% is a space in a word), what of it fails among others that pass,
# and an edit of the script that would lose that.
green=""
while IFS=$'\t' read -r run what plant; do
  read -ra SE_RUN <<<"$run"
  SE_RUN=("${SE_RUN[@]//%/ }")
  if [ "$run" != "$green" ]; then check "suite exits: ${run/#env /}: green when all of it is" se "" "${SE_RUN[@]}"; fi
  green="$run"
  check "suite exits: ... red when \`$what\` fails" se_red "$what"
  check "suite exits guard: ... which an edit of its script would lose: $plant" se_lost "$what" "$plant"
done <<'RUNS'
env E2E_LANES=firefox%webkit bash scripts/e2e.sh	-webkit-run .*--project=webkit	$s/^exit "$rc"$/exit 0/
env E2E_LANES=firefox%webkit bash scripts/e2e.sh	-webkit-run .*--project=webkit	s/FAILED"; rc=1; fi$/FAILED"; fi/
env E2E_LANES=firefox%webkit bash scripts/e2e.sh	-webkit-run .*--project=webkit	/^  \[ "$code" = "0" \] || rc=1$/d
env RT_SPLIT=2 bash scripts/runtime-e2e.sh	deal.mjs 2/2	/^for c in "${codes\[@\]}"; do/d
env RT_SPLIT=1 bash scripts/runtime-e2e.sh	playwright test	s/ && exit "${codes\[0\]}"$/ \&\& exit 0/
env LEM_GO_TEST_RACE=0 bash scripts/go-test.sh	--name lem-go-test-	s/^tests_end "$rc"$/exit 0/
env LEM_GO_TEST_RACE=cp bash scripts/go-test.sh	--name lem-go-test-	s/^  tests_end "$rc"$/  exit 0/
env LEM_GO_TEST_RACE=engine bash scripts/go-test.sh	--name lem-go-test-	s/^  \[ "$1" = 90 \] || exit "$1"$/  [ "$1" = 90 ] || exit 0/
env LEM_GO_TEST_RACE=holder bash scripts/go-test.sh	--name lem-go-test-	s/^set -euo pipefail$/set -eu/
bash scripts/harness-test.sh	--part 2/4	$s/^exit "$rc"$/exit 0/
bash scripts/release-test.sh	=release-test	$s/$/ || true/
bash scripts/installer-test.sh	-alma9-upgrades	$s/^exit "$rc"$/exit 0/
bash scripts/installer-test.sh	-debian12-lifecycle	s/^      rc=1$/      :/
bash scripts/installer-test.sh	-ubuntu2204-g1-bootstrap	/^\[ "$g" = 0 \] || rc=1$/d
bash scripts/merged-build.sh	VITEST_MAX_WORKERS	$s/^exit "$rc"$/exit 0/
bash scripts/merged-build.sh	--name lem-go-test-	s/^  rc=1$/  :/
bash scripts/faults.sh	--env LEM_FAULTS_AT_ONCE	s/ "${page\[@\]}" || bad=1$/ "${page[@]}" || :/
bash scripts/faults.sh	--env LEM_FAULTS_AT_ONCE	$s/^exit "$bad"$/exit 0/
bash scripts/burn-in.sh --repeat 3 specs/a.spec.ts	--project=chromium	$s/^exit "$rc"$/exit 0/
bash /tmp/se/bundle.sh	.	/^  \[ "$rc" = 0 \] || code=1$/d
RUNS
rm -rf "$SE"
