#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 16-
# needs: 29-
# Sourced by scripts/test/harness-test.sh; not run alone. It takes 16's fake
# GitHub (cr_*, proven, unproven) and 29's sv_expand and sv_reuse_jobs.

# Main's push runs, cut to what the merge queue does not prove, and no longer
# what staging waits for:
#   - e2e.yml's lanes are reused on main only when the queue ran every lane;
#     main then runs the full-size tests (E2E_FULL) alone, in its e2e-full
#     job, else every lane at the full size;
#   - publish-main.yml records whether the queue's run proved every suite
#     (scripts/ci-queue-proof.sh), which staging reads (lem-green);
#   - main-red.yml keeps one issue open while main is red.
declare -F not >/dev/null || not() { ! "$@"; }
MO=/tmp/main-only
rm -rf "$MO" && mkdir -p "$MO"

# --- What E2E_FULL makes bigger is exactly what the e2e-full job runs.
mo_full_specs() { # specs dir: the specs that read FULL, by name
  grep -lE '\bFULL\b' "$1"/*.spec.ts 2>/dev/null | sed 's#.*/##; s/\.spec\.ts$//' | sort | tr '\n' ' '
}
mo_size_vars() { # e2e.sh: FULL_SIZE_SPECS, sorted
  sed -n 's/^FULL_SIZE_SPECS="\(.*\)"$/\1/p' "$1" | tr ' ' '\n' | sort | tr '\n' ' '
}
mo_probe_full() { # probe dir: each function that reads E2E_FULL, then each Test that calls one
  awk 'FNR == 1 {fn = ""} /^[[:space:]]*\/\// {next} /^func [A-Za-z0-9_]+\(/ {fn = $2; sub(/\(.*/, "", fn)} /E2E_FULL/ && fn != "" {print fn}' "$1"/*.go | sort -u |
    while read -r f; do
      awk -v f="$f" '/^[[:space:]]*\/\// {next} /^func [A-Za-z0-9_]+\(/ {fn = $2; sub(/\(.*/, "", fn)} index($0, f "(") && fn != f && $0 !~ /^func / {print fn}' "$1"/*.go
    done | sort -u | tr '\n' ' '
}
# The one line under tests/lib that may name either: FULL's definition.
MO_LIB_FULL="export const FULL = process.env.E2E_FULL === '1';"
mo_job() { awk -v j="  $2:" '$0 == j {p = 1; print; next} p && /^  [A-Za-z0-9_-]+:$/ {p = 0} p' "$1"; }
mo_scope_ok() { # e2e.sh, e2e dir (its tree), e2e.yml
  local lanes full
  [ -n "$(mo_size_vars "$1")" ] && [ "$(mo_full_specs "$2/tests/specs")" = "$(mo_size_vars "$1")" ] || { echo "FULL read by $(mo_full_specs "$2/tests/specs"), FULL_SIZE_SPECS is $(mo_size_vars "$1")" >&2; return 1; }
  grep -qxF "FULL_SIZE_PROBE='^$(mo_probe_full "$2/probe" | sed 's/ $//')\$'" "$1" || { echo "the probe's full size is read in $(mo_probe_full "$2/probe")" >&2; return 1; }
  # Nothing else reads it: no helper under tests/lib, no other Go in e2e/.
  [ "$(grep -rhE '\bFULL\b|E2E_FULL' "$2/tests/lib" | grep -vE '^[[:space:]]*//' | grep -vxF "$MO_LIB_FULL")" = "" ] || { echo "a reader of FULL under e2e/tests/lib" >&2; return 1; }
  [ "$(grep -rlE 'E2E_FULL' --include='*.go' "$2" | sed "s#^$2/##" | sort | tr '\n' ' ')" = "probe/probe_test.go " ] || { echo "a reader of E2E_FULL in e2e's Go besides the probe's" >&2; return 1; }
  lanes="$(mo_job "$3" e2e)" full="$(mo_job "$3" e2e-full)"
  # The lanes at the full size on main's own runs, the short one in the
  # queue and on a pull request.
  [ "$(grep -c 'E2E_FULL' <<<"$lanes")" = 1 ] &&
    grep -qxF "          E2E_FULL: \${{ github.event_name != 'pull_request' && github.event_name != 'merge_group' && '1' || '' }}" <<<"$lanes" || { echo "e2e.yml's lanes: E2E_FULL other than main's alone" >&2; return 1; }
  grep -qxF '          E2E_FULL: "1"' <<<"$full" && grep -qxF '          E2E_FULL_ONLY: "1"' <<<"$full" || { echo "e2e.yml's e2e-full: not the full sizes alone" >&2; return 1; }
  # Every engine and both probe lanes, each once.
  [ "$(sed -n '/^        lanes:$/,/^    [a-z]/p' <<<"$full" | sed -n 's/^          - "\(.*\)"$/\1/p' | tr ' ' '\n' | sort | tr '\n' ' ')" = "chromium firefox probe samesite webkit " ] || { echo "e2e.yml's e2e-full: not every engine" >&2; return 1; }
  # Its tests run exactly when the queue's run proved the lanes, which the
  # lanes then skip.
  [ "$(grep -c "^        if: needs.reuse.outputs.proven == 'true'\$" <<<"$full")" = 3 ] &&
    [ "$(grep -c "^        if: \${{ always() && needs.reuse.outputs.proven == 'true' && steps.live.outcome != 'failure' }}\$" <<<"$full")" = 1 ] &&
    [ "$(grep -c "^        if: \${{ always() && needs.reuse.outputs.proven == 'true' && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}\$" <<<"$full")" = 2 ] &&
    [ "$(grep -c "^        if: \${{ failure() && needs.reuse.outputs.proven == 'true' && steps.live.outcome != 'failure' }}\$" <<<"$full")" = 1 ] &&
    [ "$(grep -c "^        if: needs.reuse.outputs.proven != 'true'\$" <<<"$full")" = 1 ] &&
    [ "$(grep -c '^      - ' <<<"$full")" = 9 ] || { echo "e2e.yml's e2e-full: its steps not on the proof" >&2; return 1; }
}
# The image holds e2e's specs, lib and Go outside the tree (docker/harness-test.Dockerfile).
MO_SRC=/work/e2e-src
mo_scope() { mo_scope_ok scripts/e2e.sh "$MO_SRC" .github/workflows/e2e.yml; }
check "main only: what E2E_FULL enlarges is the e2e-full job's, every engine, read nowhere else; the lanes full on main alone" mo_scope
mo_copy() { rm -rf "$MO/c" && mkdir -p "$MO/c" && cp -r "$MO_SRC" "$MO/c/e2e" && cp scripts/e2e.sh .github/workflows/e2e.yml "$MO/c/"; }
mo_cplant() { mo_scope_ok "$MO/c/e2e.sh" "$MO/c/e2e" "$MO/c/e2e.yml" 2>/dev/null; }
mo_copy
check "main only guard: the copy passes" mo_cplant
sed -i 's/^FULL_SIZE_SPECS="long baseline"$/FULL_SIZE_SPECS="long"/' "$MO/c/e2e.sh"
check "main only guard: baseline dropped from the full-size specs fails" not mo_cplant
mo_copy
printf "import { FULL } from '../lib/lem.ts';\nconst n = FULL ? 9 : 1;\n" >"$MO/c/e2e/tests/specs/relay.spec.ts"
check "main only guard: another spec reading FULL fails" not mo_cplant
mo_copy
printf "import { FULL } from './lem.ts';\nexport const bytes = () => (FULL ? 1e8 : 1e7);\n" >"$MO/c/e2e/tests/lib/sizes.ts"
check "main only guard: a helper under tests/lib reading FULL fails" not mo_cplant
mo_copy
printf 'package main\n\nimport "os"\n\nvar big = os.Getenv("E2E_FULL") == "1"\n' >"$MO/c/e2e/testapp/zz.go"
check "main only guard: other Go in e2e/ reading E2E_FULL fails" not mo_cplant
mo_copy
printf 'package probe\n\nfunc TestRelayBig(t *T) {\n\ttestBulk(t, nil, "", "")\n}\n' >"$MO/c/e2e/probe/zz_test.go"
check "main only guard: another probe test reaching the full-size transfer fails" not mo_cplant
mo_copy
sed -i "s/^          E2E_FULL: \${{ github.event_name != 'pull_request' .*/          E2E_FULL: \"1\"/" "$MO/c/e2e.yml"
check "main only guard: e2e.yml's lanes at the full size in the queue too fails" not mo_cplant
mo_copy
sed -i "/^          E2E_FULL: \${{ github.event_name != 'pull_request' .*/d" "$MO/c/e2e.yml"
check "main only guard: e2e.yml's lanes short on main too fails" not mo_cplant
mo_copy
sed -i '/^          - "firefox webkit"$/d' "$MO/c/e2e.yml"
check "main only guard: Firefox and WebKit dropped from the e2e-full job fails" not mo_cplant
mo_copy
sed -i "0,/^        if: needs.reuse.outputs.proven == 'true'\$/s//        if: always()/" "$MO/c/e2e.yml"
check "main only guard: a step of the e2e-full job off the proof fails" not mo_cplant
# e2e.sh's switch, without a topology: an unknown lane or a shard is refused.
mo_e2e_lane() { # lane, the refusal expected
  E2E_FULL=1 E2E_FULL_ONLY=1 bash -c '. <(sed -n "/^lanes_dealt() {\$/,/^}\$/p; /^run_lanes() {\$/,/^}\$/p" "$1"); build_images() { :; }; say() { :; }; pick_subnet() { echo 10.0.0; }; OUT=/tmp; LANES="$2"; run_lanes' _ scripts/e2e.sh "$1" 2>"$MO/lane.err" >/dev/null
  [ $? = 1 ] && grep -qF "$2" "$MO/lane.err"
}
check "main only: E2E_FULL_ONLY refuses a shard" mo_e2e_lane "chromium:1/6" "E2E_FULL_ONLY takes E2E_FULL=1 and whole lanes"
check "main only: E2E_FULL_ONLY refuses a lane with no full-size test" mo_e2e_lane cut "lane cut has no full-size test"

# --- ci-reuse.sh: main reuses e2e only on a queue run of every lane.
mo_lanes_ok() { # ci-reuse.sh, e2e.yml
  [ "$(sv_reuse_jobs "$1" e2e | sort)" = "$({ sv_expand "$2" | grep -vE '^(reuse|e2e verdict)$' | grep -v '^e2e full size ' | sed 's#^#e2e / #'; } | sort)" ] &&
    ! sv_expand "$2" | grep UNREADABLE >/dev/null
}
check "main only: ci-reuse.sh's e2e is every lane of e2e.yml, never a full-size job" mo_lanes_ok scripts/ci-reuse.sh .github/workflows/e2e.yml
sed 's/^      \[ "${CANDIDATE:-0}" = 1 \] ||$/      true ||/' scripts/ci-reuse.sh >"$MO/reuse-nofx.sh"
check "main only guard: ... which that plants" not cmp -s scripts/ci-reuse.sh "$MO/reuse-nofx.sh"
check "main only guard: ci-reuse.sh reading e2e without Firefox and WebKit fails" not mo_lanes_ok "$MO/reuse-nofx.sh" .github/workflows/e2e.yml
MO_LANES="$(sv_expand .github/workflows/e2e.yml | grep '^e2e (' | sed 's#^#e2e / #' | tr '\n' ';')"
mo_queue_e2e() { # green lanes joined by ';': run 101 of 16-ci-reuse.sh's base, with e2e's jobs
  cr_base
  cr_jobs 101 "$CR_FULL;$1" "$CR_FULL;$MO_LANES"
}
mo_cand() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash scripts/ci-reuse.sh --candidate e2e "$CR_SHA" 2>/dev/null | grep -x 'proven=true' >/dev/null; }
mo_queue_e2e "$MO_LANES"
check "main only: the queue ran every e2e lane green: main reuses e2e" proven e2e
mo_queue_e2e "$(tr ';' '\n' <<<"$MO_LANES" | grep -v 'firefox' | tr '\n' ';')"
check "main only: the queue ran e2e without Firefox and WebKit (a control-plane change): main runs e2e" unproven e2e
check "... while a candidate takes the lanes every plan runs, as before" mo_cand
mo_queue_e2e "$(tr ';' '\n' <<<"$MO_LANES" | grep -v '(cut)' | tr '\n' ';')"
cr_conclude 'e2e / e2e (cut)' failure
check "main only: one e2e lane failed in the queue: main runs e2e" unproven e2e
mo_queue_e2e "$MO_LANES"
cr_files ahead .github/workflows/e2e.yml
check "main only: a push that changes CI: main runs e2e" unproven e2e

# --- publish-main.yml's proof for staging (scripts/ci-queue-proof.sh).
printf '#!/usr/bin/env bash\necho "$*" >>%s/asked\nif [ "$2" = "${MO_NO:-none}" ]; then echo proven=false; else echo proven=true; fi\necho "reason=stub $2"\n' "$MO" >"$MO/reuse-stub.sh"
mo_qp() { REPO=lem-app/lem REUSE="$MO/reuse-stub.sh" bash scripts/ci-queue-proof.sh "${1:-$CR_SHA}" 2>/dev/null; }
mo_qp_says() { [ "$(mo_qp | sed -n 's/^proven=//p')" = "$1" ]; }
: >"$MO/asked"
check "queue proof: every suite proven: proven=true" mo_qp_says true
check "... each suite asked with --staging, every one ci-full-green.sh names" \
  test "$(cut -d' ' -f2 "$MO/asked" | sort -u | tr '\n' ' ')" = "$(bash scripts/ci-full-green.sh --candidate-suites | cut -d'|' -f2 | sort -u | tr '\n' ' ')"
check "... and only with --staging" test "$(cut -d' ' -f1 "$MO/asked" | sort -u)" = --staging
for s in $(bash scripts/ci-full-green.sh --candidate-suites | cut -d'|' -f2 | sort -u); do
  MO_NO="$s" check "queue proof: $s not proven: proven=false" mo_qp_says false
done
mo_qp_fgbad() { REPO=lem-app/lem REUSE="$MO/reuse-stub.sh" FULL_GREEN=/bin/false bash scripts/ci-queue-proof.sh "$CR_SHA" 2>/dev/null | grep -x proven=false >/dev/null; }
check "queue proof: no suites named: proven=false" mo_qp_fgbad
sed "s/^ci.yml|-|license-headers\$/&\nnew.yml|-|new/" scripts/ci-full-green.sh >"$MO/fg-new.sh"
mo_qp_new() { # a workflow main must run that no suite of the queue's stands for
  local o
  bash "$MO/fg-new.sh" --want | grep -x 'new.yml|-|new' >/dev/null || return 1
  o="$(REPO=lem-app/lem REUSE="$MO/reuse-stub.sh" FULL_GREEN="$MO/fg-new.sh" bash scripts/ci-queue-proof.sh "$CR_SHA" 2>/dev/null)"
  [ "$o" = $'reason=ci-full-green.sh did not name every suite\nproven=false' ]
}
check "queue proof: a workflow added to ci-full-green.sh's table without its suite: proven=false" mo_qp_new
printf '#!/usr/bin/env bash\nexit 1\n' >"$MO/reuse-err.sh"
mo_qp_err() { REPO=lem-app/lem REUSE="$MO/reuse-err.sh" bash scripts/ci-queue-proof.sh "$CR_SHA" 2>/dev/null | grep -x proven=false >/dev/null; }
check "queue proof: ci-reuse.sh failing: proven=false" mo_qp_err
mo_qp_usage() { REPO=lem-app/lem bash scripts/ci-queue-proof.sh 1234 >/dev/null 2>&1; [ $? = 2 ]; }
check "queue proof: a short sha is a usage error" mo_qp_usage
# The real ci-reuse.sh behind it, on 16-ci-reuse.sh's queue run: the gate run
# there has no dashboard job, so the proof is refused, and with the jobs of a
# whole run it is given.
mo_qp_real() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash scripts/ci-queue-proof.sh "$CR_SHA" 2>/dev/null | grep -x "proven=$1" >/dev/null; }
mo_queue_e2e "$MO_LANES"
check "queue proof, real: a queue run without the dashboard job: proven=false" mo_qp_real false
cr_jobs 101 "$CR_FULL;${MO_LANES}dashboard" "$CR_FULL;${MO_LANES}dashboard"
check "queue proof, real: every suite in the queue's run: proven=true" mo_qp_real true
# A push that changes CI itself: staging takes it once every suite ran green
# in the queue; a candidate and main's reuse still do not.
mo_reuse() { # ci-reuse.sh, its arguments: what it answers for CR_SHA
  PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash "$1" "${@:2}" "$CR_SHA" 2>/dev/null
}
mo_all="$CR_FULL;${MO_LANES}dashboard"
mo_ci() { # [green jobs]: run 101 of a push that changes CI
  cr_base
  cr_files ahead internal/cp/x.go .github/workflows/e2e.yml scripts/e2e.sh
  cr_jobs 101 "${1:-$mo_all}" "$mo_all"
}
mo_green_but() { tr ';' '\n' <<<"$mo_all" | grep -v "$1" | paste -sd';'; }
mo_not_ci() { # --candidate, or nothing for main's reuse: every suite refused, for the change to CI
  local s
  for s in runtime e2e go bundle installer macos macos_installer ${1:+dashboard license-headers}; do
    [ "$(mo_reuse scripts/ci-reuse.sh $1 "$s")" = $'proven=false\nreason=the push changes CI itself (.github/ or scripts/): main runs everything' ] || { echo "$s: not refused for the change to CI" >&2; return 1; }
  done
}
mo_ci
check "queue proof, CI changed: every suite green in the queue: proven=true" mo_qp_real true
check "... a candidate is refused every suite, as before" mo_not_ci --candidate
check "... and main's reuse too" mo_not_ci ""
STAGING=1 check "... a candidate too with STAGING=1 in the environment" mo_not_ci --candidate
STAGING=1 check "... and main's reuse with it" mo_not_ci ""
fx "repos/$CR_REPO/compare/$CR_B...$CR_SHA" '{"status":"ahead","files":[{"filename":"tools/x.sh","previous_filename":"scripts/x.sh","status":"renamed"}]}'
check "queue proof, CI changed: a file moved out of scripts/: proven=true" mo_qp_real true
# One suite at a time from here: the whole proof runs ci-reuse.sh nine times.
mo_staging() { mo_reuse "${MO_REUSE:-scripts/ci-reuse.sh}" --staging "$1" | grep -x 'proven=true' >/dev/null; }
mo_staging_no() { mo_reuse scripts/ci-reuse.sh --staging "$1" | grep -x 'proven=false' >/dev/null; }
while IFS='|' read -r s j; do
  mo_ci
  cr_conclude "$j" failure
  check "queue proof, CI changed: \"$j\" failed: $s not proven" mo_staging_no "$s"
  mo_ci "$(mo_green_but "^$j\$")"
  check "queue proof, CI changed: \"$j\" skipped: $s not proven" mo_staging_no "$s"
done <<'EOF'
go|go-full / go (harness tests)
macos|macos / darwin unit tests (macos-15 arm64)
e2e|e2e / e2e (firefox:1/3 webkit:1/3)
dashboard|dashboard
license-headers|license-headers
go|gate
EOF
check "... and with a red gate a candidate is refused every suite for the change to CI, as before" mo_not_ci --candidate
mo_ci "$CR_GATEONLY"
check "queue proof, CI changed: the plan left the full tier out: proven=false" mo_qp_real false
mo_ci
cr_refs 101 failure "refs/heads/$CR_BRANCH $CR_SHA"
check "queue proof, CI changed: the queue's run failed: not proven" mo_staging_no go
mo_ci
cr_runs "$(cr_run 101 pull_request)"
check "queue proof, CI changed: a pull request's run, not the queue's: not proven" mo_staging_no go
mo_ci
cr_runs "$(cr_run 101 merge_group "$CR_BRANCH" "$CR_REPO" completed "$CR_OTHER")"
check "queue proof, CI changed: a run of another commit: not proven" mo_staging_no go
mo_ci
cr_runs "$(cr_run 101 merge_group "$CR_BRANCH" "$CR_REPO" in_progress)"
check "queue proof, CI changed: the queue's run still going: not proven" mo_staging_no go
mo_ci
cr_files ahead $(seq -f 'scripts/f%g.sh' 1 300)
check "queue proof, CI changed: a diff cut at 300 files: not proven" mo_staging_no go
mo_ci
cr_activity "$(cr_push pr_merge)"
check "queue proof, CI changed: merged outside the queue: not proven" mo_staging_no go
mo_ci
fxdrop "repos/$CR_REPO/compare/$CR_B...$CR_SHA"
check "queue proof, CI changed: the push's diff unreadable: not proven" mo_staging_no go
# Firefox and WebKit missing from e2e: every plan of a change to CI has them.
mo_ci "$(mo_green_but firefox)"
check "queue proof, CI changed: e2e without Firefox and WebKit: not proven" mo_staging_no e2e
sed 's/^  mapfile -t want < <(CANDIDATE=0 jobs_of e2e)$/  :/' scripts/ci-reuse.sh >"$MO/reuse-nobrowsers.sh"
check "queue proof guard: ... and proven without the every-browser rule" eval '! cmp -s scripts/ci-reuse.sh "$MO/reuse-nobrowsers.sh" && MO_REUSE="$MO/reuse-nobrowsers.sh" mo_staging e2e'
cr_files ahead scripts/ci-paths.sh
check "queue proof, CI changed: ... nor when only scripts/ changed" mo_staging_no e2e
cr_files ahead .github/workflows/e2e.yml $(printf 'web/dashboard/src/components/pages/some/long/path/File%s.test.tsx\n' $(seq 298))
check "queue proof, CI changed: ... nor with 298 more files in the diff" mo_staging_no e2e
cr_files ahead internal/cp/x.go
check "queue proof: ... while a control-plane change without them is proven, as before" mo_staging e2e

# The job staging reads is the one publish-main.yml runs on the proof alone.
PM=.github/workflows/publish-main.yml
mo_marker_ok() { # publish-main.yml, lem-green
  local name b
  name="$(sed -n 's/^LEM_GREEN_QUEUE_JOB="\(.*\)"$/\1/p' "$2")"
  [ -n "$name" ] || return 1
  b="$(awk '/^  staging-may-deploy:$/ {p = 1; print; next} p && /^  [a-z]/ {p = 0} p' "$1")"
  grep -qxF "    name: $name" <<<"$b" && grep -qxF '    needs: queue-proof' <<<"$b" &&
    grep -qxF "    if: needs.queue-proof.outputs.proven == 'true'" <<<"$b" && grep -qxF '    permissions: {}' <<<"$b" &&
    [ "$(grep -c "^    name: $name\$" "$1")" = 1 ] &&
    grep -qxF '          out="$(scripts/ci-queue-proof.sh "$SHA")" || out="proven=false"' "$1" &&
    grep -qxF "          if grep -qx 'proven=true' <<<\"\$out\"; then echo proven=true; else echo proven=false; fi >>\"\$GITHUB_OUTPUT\"" "$1"
}
check "queue proof: lem-green reads publish-main.yml's job that runs only on proven=true" mo_marker_ok "$PM" deploy/bin/lem-green
sed 's/^    name: staging may deploy$/    name: staging may deploy now/' "$PM" >"$MO/pm1.yml"
check "queue proof guard: the job renamed in publish-main.yml alone fails" not mo_marker_ok "$MO/pm1.yml" deploy/bin/lem-green
sed "s/^    if: needs.queue-proof.outputs.proven == 'true'\$/    if: always()/" "$PM" >"$MO/pm2.yml"
check "queue proof guard: the job run whatever the proof fails" not mo_marker_ok "$MO/pm2.yml" deploy/bin/lem-green
sed 's/|| out="proven=false"$/|| out="proven=true"/' "$PM" >"$MO/pm3.yml"
check "queue proof guard: a failed proof read as proven fails" not mo_marker_ok "$MO/pm3.yml" deploy/bin/lem-green

# --- main-red.yml: every push workflow of main, read as data, an issue alone written.
MR=.github/workflows/main-red.yml
mo_push_names() { # workflows dir: the name of each workflow a push to main starts
  local f
  for f in "$1"/*.yml; do
    sed -n '/^on:$/,/^[a-z]/p' "$f" | grep -A1 -x '  push:' | grep -xF '    branches: [main]' >/dev/null && sed -n 's/^name: //p' "$f"
  done | sort
}
# This repository's main alone: a push run, or the watch's nightly or manual one.
MO_RED_IF=" github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.head_repository.full_name == github.repository && (github.event.workflow_run.path == '.github/workflows/flake-watch.yml' && (github.event.workflow_run.event == 'schedule' || github.event.workflow_run.event == 'workflow_dispatch') || github.event.workflow_run.path != '.github/workflows/flake-watch.yml' && github.event.workflow_run.event == 'push') "
mo_red_ok() { # workflows dir
  local f="$1/main-red.yml" b
  [ "$(sed -n '/^    workflows:$/,/^    [a-z]/p' "$f" | sed -n 's/^      - //p' | sort)" = "$({ mo_push_names "$1"; echo 'Flake watch'; } | sort)" ] || { echo "main-red.yml: not every push workflow of main, and the flake watch" >&2; return 1; }
  [ "$(sed -n '/^on:$/,/^[a-z]/p' "$f" | grep -E '^  [a-z_]+:' | tr -d ' ')" = "workflow_run:" ] || return 1
  grep -qx '    types: \[completed\]' "$f" && grep -qx '    branches: \[main\]' "$f" && grep -qx 'permissions: {}' "$f" || return 1
  b="$(sed -n '/^    permissions:$/,/^    [a-z]/p' "$f" | grep '^      ' | sort | tr -d ' ' | tr '\n' ' ')"
  [ "$b" = "actions:read contents:read issues:write " ] || { echo "main-red.yml: permissions $b" >&2; return 1; }
  [ "$(sed -n '/^    if: >-$/,/^    runs-on:/p' "$f" | sed '1d;$d' | tr -s ' \n' ' ')" = "$MO_RED_IF" ] || { echo "main-red.yml: another run than a push on main or the watch there counts" >&2; return 1; }
  grep -qxF "  group: main-red-\${{ github.event.workflow_run.path == '.github/workflows/flake-watch.yml' && 'watch' || github.event.workflow_run.event }}" "$f" && grep -qx '  cancel-in-progress: false' "$f" || { echo "main-red.yml: a push's alert and the watch's can drop each other" >&2; return 1; }
  # main's own script at main's commit, never the triggering run's head: its
  # commit reaches the script as data, in one environment line.
  ! grep -vxF '          RUN_SHA: ${{ github.event.workflow_run.head_sha }}' "$f" | grep -E 'workflow_run\.head_(sha|commit)|pull_request_target|secrets\.' >/dev/null &&
    grep -qxF "          WATCH: \${{ github.event.workflow_run.path == '.github/workflows/flake-watch.yml' && github.event.workflow_run.id || '' }}" "$f" &&
    grep -qxF '          ref: ${{ github.sha }}' "$f" || return 1
  [ "$(grep -c '^ *uses: ' "$f")" = "$(grep -cE '^ *uses: [a-z0-9-]+/[a-z0-9-]+@[0-9a-f]{40} # v' "$f")" ] || { echo "main-red.yml: an action not pinned by commit" >&2; return 1; }
}
check "main red: workflow_run on every push workflow of main, an issue to write, main's own script, pinned" mo_red_ok .github/workflows
mo_rplant() { rm -rf "$MO/wf" && cp -r .github/workflows "$MO/wf" && sed -i "$1" "$MO/wf/main-red.yml" && ! cmp -s "$MR" "$MO/wf/main-red.yml" && ! mo_red_ok "$MO/wf" 2>/dev/null; }
check "main red guard: a push workflow left out fails" mo_rplant '/^      - Go$/d'
check "main red guard: contents: write fails" mo_rplant 's/^      contents: read$/      contents: write/'
check "main red guard: the triggering run's head checked out fails" mo_rplant 's/^          ref: \${{ github.sha }}$/          ref: ${{ github.event.workflow_run.head_sha }}/'
check "main red guard: the run's commit put into the shell line fails" mo_rplant 's/^        run: scripts\/ci-main-red.sh$/        run: RUN_SHA=${{ github.event.workflow_run.head_sha }} scripts\/ci-main-red.sh/'
check "main red guard: any event's run counted fails" mo_rplant "s/ \&\& github.event.workflow_run.event == 'push')\$/)/"
check "main red guard: the watch on another branch counted fails" mo_rplant "s/^      github.event.workflow_run.head_branch == 'main' \&\& /      /"
check "main red guard: the watch's pull request runs counted fails" mo_rplant "/^      \&\& (github.event.workflow_run.event == 'schedule'/d"
check "main red guard: the flake watch left out fails" mo_rplant '/^      - Flake watch$/d'
check "main red guard: one group for both issues, where one waiting alert drops the other, fails" mo_rplant 's/^  group: main-red-.*/  group: main-red/'
check "main red guard: an alert cut short by the next fails" mo_rplant 's/^  cancel-in-progress: false$/  cancel-in-progress: true/'
check "main red guard: an action by tag fails" mo_rplant 's/actions\/checkout@[0-9a-f]\{40\} # v7.0.1/actions\/checkout@v7 # v7/'
rm -rf "$MO/wf" && cp -r .github/workflows "$MO/wf" && printf 'name: New push\non:\n  push:\n    branches: [main]\njobs: {}\n' >"$MO/wf/new.yml"
check "main red guard: a new push workflow of main not listed fails" not mo_red_ok "$MO/wf"

# scripts/ci-main-red.sh against a fake gh: main's commit H, its push runs,
# the open issues, each job's log; what it writes is recorded.
MRF="$MO/red"
mkdir -p "$MO/rbin"
cat >"$MO/rbin/gh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = api ] || exit 1
shift
m=GET jq="" body="" path=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) m="$2"; shift 2 ;;
    --jq) jq="$2"; shift 2 ;;
    --paginate) shift ;;
    -f | -F) body="$body $2"; [[ "$2" != body=@* ]] || cp "${2#body=@}" "$MRF/body.$m"; shift 2 ;;
    *) path="$1"; shift ;;
  esac
done
if [ "$m" != GET ]; then echo "$m $path$body" >>"$MRF/writes"; echo '{}'; exit 0; fi
f="$MRF/$(printf '%s' "$path" | tr '/?&=%' '_____')"
[ -f "$f" ] || { echo "gh: Not Found (HTTP 404): $path" >&2; exit 1; }
if [ -n "$jq" ]; then jq -r "$jq" "$f"; else cat "$f"; fi
EOF
chmod +x "$MO/rbin/gh"
export MRF
MR_H=b111111111111111111111111111111111111111
mrp() { printf '%s' "$1" | tr '/?&=%' '_____'; }
mrx() { printf '%s\n' "$2" >"$MRF/$(mrp "$1")"; }
mr_world() { # runs as "name|path|status|conclusion|id" ...: main's newest commit H's
  rm -rf "$MRF" && mkdir -p "$MRF" && : >"$MRF/writes"
  mrx "repos/lem-app/lem/commits/main" "{\"sha\":\"$MR_H\"}"
  mrx "repos/lem-app/lem/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100" '[]'
  mr_runs "$MR_H" "$@"
}
mr_runs() { # SHA, runs as mr_world's: that commit's push runs
  local sha="$1" r rows=() n p st c id
  shift
  for r in "$@"; do
    IFS='|' read -r n p st c id <<<"$r"
    [ "$c" = - ] && c=null || c="\"$c\""
    rows+=("{\"name\":\"$n\",\"path\":\"$p\",\"id\":$id,\"status\":\"$st\",\"conclusion\":$c,\"created_at\":\"2026-12-20T00:00:00Z\",\"head_branch\":\"main\",\"head_sha\":\"$sha\",\"head_repository\":{\"full_name\":\"lem-app/lem\"},\"html_url\":\"https://github.test/run/$id\"}")
  done
  mrx "repos/lem-app/lem/actions/runs?head_sha=$sha&event=push&per_page=100" "{\"workflow_runs\":[$(IFS=,; echo "${rows[*]}")]}"
}
mr_issue() { mrx "repos/lem-app/lem/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100" '[{"number":8,"title":"main is red","pull_request":{}},{"number":7,"title":"main is red"}]'; }
mr_job() { # run id, job id, name, conclusion, log
  local f="$MRF/$(mrp "repos/lem-app/lem/actions/runs/$1/jobs?filter=latest&per_page=100")"
  { [ -f "$f" ] && cat "$f" || echo '{"jobs":[]}'; } | jq -c --argjson id "$2" --arg n "$3" --arg c "$4" '.jobs += [{id: $id, name: $n, conclusion: $c}]' >"$f.x" && mv "$f.x" "$f"
  printf '%s\n' "$5" >"$MRF/$(mrp "repos/lem-app/lem/actions/jobs/$2/logs")"
}
mr() { PATH="$MO/rbin:$PATH" REPO=lem-app/lem RUN_SHA="${1:-$MR_H}" bash scripts/ci-main-red.sh >"$MRF/out" 2>&1; }
mr_wrote() { grep -q -- "$1" "$MRF/writes"; }
mr_none() { [ ! -s "$MRF/writes" ]; }

mr_world "Go|.github/workflows/go.yml|completed|failure|11" "E2E|.github/workflows/e2e.yml|completed|success|12"
mr_job 11 111 "go -race (engine, installer)" failure $'2026-12-20T00:00:01.000Z ok  \tlem/internal/x\n2026-12-20T00:00:02.000Z --- FAIL: TestHolderEvict (3.01s) ping @someone ```break```\n2026-12-20T00:00:03.000Z FAIL\tlem/internal/engine/holder'
mr_job 11 112 "go (harness tests)" success "fine"
mr
check "main red: a failed push run on main's newest commit opens the issue" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
check "... naming the workflow, its file, the commit and the failed job" bash -c 'grep -qF "## Go (.github/workflows/go.yml) on $2: failure" "$1" && grep -qF "### go -race (engine, installer): failure" "$1" && ! grep -qF "go (harness tests)" "$1"' _ "$MRF/body.POST" "$MR_H"
check "... with the failing test lines, no time stamps" bash -c 'grep -q "^--- FAIL: TestHolderEvict" "$1" && grep -q "^FAIL	lem/internal/engine/holder" "$1"' _ "$MRF/body.POST"
check "... a log's backquotes taken out: it cannot leave the code block" bash -c '[ "$(grep -c "\`\`\`" "$1")" = 2 ] && grep -qF "ping @someone break" "$1"' _ "$MRF/body.POST"
check "... and the @ of a log line only inside a code block" bash -c 'awk "/^\`\`\`/ {c = !c; next} !c && /@/ {f = 1} END {exit f}" "$1"' _ "$MRF/body.POST"
mr_issue
: >"$MRF/writes"
mr
check "main red: still red with the issue open: updated, not a second one" bash -c 'grep -q "^PATCH repos/lem-app/lem/issues/7 body=@" "$1" && ! grep -q "^POST" "$1"' _ "$MRF/writes"

mr_world "Go|.github/workflows/go.yml|completed|cancelled|11" "E2E|.github/workflows/e2e.yml|completed|success|12"
mr_issue
mr
check "main red: a cancelled run is not red: all ended, the issue closed" bash -c 'grep -q "^PATCH repos/lem-app/lem/issues/7 state=closed" "$1" && grep -q "^POST repos/lem-app/lem/issues/7/comments" "$1"' _ "$MRF/writes"
mr_world "Go|.github/workflows/go.yml|completed|success|11" "E2E|.github/workflows/e2e.yml|in_progress|-|12"
mr_issue
mr
check "main red: the newest commit green so far, a run still going: the issue stays as it is" mr_none
mr_world
mr_issue
mr
check "main red: no run yet on the newest commit: nothing changes" mr_none
mr_world "Go|.github/workflows/go.yml|completed|success|11" "E2E|.github/workflows/e2e.yml|completed|success|12"
mr
check "main red: green with no issue open: nothing written" mr_none
mr_world "Go|.github/workflows/go.yml|completed|timed_out|11"
mr_job 11 111 "go" timed_out "nothing useful"
mr
check "main red: a timed-out run is red" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
check "... a job with no test line says so" grep -qF "(no failing test line in the log)" "$MRF/body.POST"
mr_world "Go|.github/workflows/go.yml|completed|failure|11"
f="$MRF/$(mrp "repos/lem-app/lem/actions/runs?head_sha=$MR_H&event=push&per_page=100")"
jq -c '.workflow_runs[0].head_repository.full_name = "fork/lem"' "$f" >"$f.x" && mv "$f.x" "$f"
mr
check "main red: a run of another repository's branch named main never counts" mr_none

# A long run of failures: the body stays under GitHub's 65,536 characters,
# whole jobs only, the rest counted.
mr_world "Go|.github/workflows/go.yml|completed|failure|11"
mr_log="$(for i in $(seq 1 15); do printf -- '--- FAIL: TestLong%s (1.00s) %s\n' "$i" "$(head -c 280 /dev/zero | tr '\0' x)"; done)"
for i in $(seq 1 40); do mr_job 11 $((200 + i)) "go shard $i" failure "$mr_log"; done
mr
check "main red: 40 failed jobs: the issue opened" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
check "... its body under 65,536 characters" bash -c '[ "$(wc -m <"$1")" -lt 65536 ]' _ "$MRF/body.POST"
check "... whole jobs, then how many more" bash -c 'n="$(grep -c "^### go shard " "$1")"; [ "$n" -gt 0 ] && [ "$n" -lt 40 ] && grep -qx "+$((40 - n)) more failed jobs: see the runs above." "$1" && [ "$(grep -c "^\`\`\`" "$1")" = $((2 * n)) ]' _ "$MRF/body.POST"

# An older commit's run that ends red after main moved on.
MR_O=a222222222222222222222222222222222222222
mr_world "Go|.github/workflows/go.yml|in_progress|-|21"
mr_runs "$MR_O" "E2E|.github/workflows/e2e.yml|completed|failure|12" "Go|.github/workflows/go.yml|completed|success|11"
mr_job 12 121 "e2e (chromium:4/6)" failure $'  1) [chromium] \u203a specs/long.spec.ts:12:1 \u203a soak\n  1 failed'
mr "$MR_O"
check "main red: commit N red after N+1 landed, N+1 still running: reported" mr_wrote "^POST repos/lem-app/lem/issues title=main is red"
check "... naming N's run" grep -qF "## E2E (.github/workflows/e2e.yml) on $MR_O: failure" "$MRF/body.POST"
mr_world "Go|.github/workflows/go.yml|completed|success|21" "E2E|.github/workflows/e2e.yml|completed|success|22"
mr_runs "$MR_O" "E2E|.github/workflows/e2e.yml|completed|failure|12"
mr_job 12 121 "e2e (chromium:4/6)" failure "  1 failed"
mr_issue
mr "$MR_O"
check "main red: commit N red, N+1 already wholly green: not reported, the open issue closed" \
  bash -c 'grep -q "^PATCH repos/lem-app/lem/issues/7 state=closed" "$1" && ! grep -q "body=@" "$1"' _ "$MRF/writes"
mr_world "Go|.github/workflows/go.yml|in_progress|-|21"
mr_runs "$MR_O" "E2E|.github/workflows/e2e.yml|completed|failure|12"
f="$MRF/$(mrp "repos/lem-app/lem/actions/runs?head_sha=$MR_O&event=push&per_page=100")"
jq -c '.workflow_runs[0].head_branch = "other"' "$f" >"$f.x" && mv "$f.x" "$f"
mr "$MR_O"
check "main red: an older commit's red run of another branch never counts" mr_none
mr_world "Go|.github/workflows/go.yml|completed|success|21"
mr_rs() { PATH="$MO/rbin:$PATH" REPO=lem-app/lem RUN_SHA='$(touch /tmp/main-only/pwned)' bash scripts/ci-main-red.sh >/dev/null 2>&1; [ $? = 2 ] && [ ! -e "$MO/pwned" ]; }
check "main red: a run commit not of a commit's form is refused, never run" mr_rs
