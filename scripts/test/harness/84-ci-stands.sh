#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# scripts/ci-stands.sh, in a repository of its own with GitHub faked: a job ends
# green on an earlier run's word only where nothing it reads has changed.
ST=/tmp/stands
rm -rf "$ST" && mkdir -p "$ST/bin" "$ST/gh" "$ST/w/scripts/lib"
cp scripts/ci-stands.sh scripts/ci-paths.sh scripts/ci-table.txt "$ST/w/scripts/" && cp scripts/lib/gh-retry.sh "$ST/w/scripts/lib/"
# The real .dockerignore files, so that what a suite reads here is what it reads.
(cd /work/deps && find . -name '*.dockerignore' -exec cp --parents {} "$ST/w" \;)
cat >"$ST/bin/gh" <<'EOF'
#!/usr/bin/env bash
# gh api: the canned answer of a path, through the caller's own filter.
p="" q=.
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) q="$2"; shift ;;
    --method | -f | -F) shift ;;
    repos/*) p="$1" ;;
  esac
  shift
done
case "$p" in
  */workflows/gate.yml/runs) f=mine ;;
  */workflows/full.yml/runs*) f=mains ;;
  */jobs\?*) f="${p#*/runs/}"; f="jobs.${f%%/*}" ;;
  */runs/*) f="run.${p##*/}" ;;
  *) exit 1 ;;
esac
exec jq -r "$q" "${0%/bin/gh}/gh/$f"
EOF
printf '#!/bin/sh\nexit 0\n' >"$ST/bin/sleep" && chmod +x "$ST/bin/gh" "$ST/bin/sleep"
st_git() { /usr/bin/git -C "$ST/w" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@"; }
st_put() { mkdir -p "$ST/w/$(dirname "$1")" && printf '%b' "$2" >"$ST/w/$1"; }
ST_GO=internal/engine/host/control.go ST_PAGE=web/dashboard/src/runtime/x.ts
ST_CODE='package host\n\nvar supportedProto = []int{wire.Version}'
st_put "$ST_GO" "$ST_CODE\n" && st_put "$ST_PAGE" 'one\n' && st_put docs/x.md 'one\n' && st_put deploy/pins.env 'A=1\n' && st_put .github/workflows/x.yml 'x\n' && st_put quarantine.json '[]\n'
st_git init -qb main && st_git add -A && st_git commit -qm base
ST_BASE="$(st_git rev-parse HEAD)"
st_merge() { # what the pull request changes, path then text: prints the merge commit GitHub would test
  st_git checkout -q --detach "$ST_BASE" && while [ $# -gt 0 ]; do st_put "$1" "$2"; shift 2; done
  st_git add -A && st_git commit -qm change --allow-empty && local c
  c="$(st_git rev-parse HEAD)" && st_git checkout -q --detach "$ST_BASE" && st_git merge -q --no-ff -m merge "$c" && st_git rev-parse HEAD
}
st_jobs() { # RUN, then "conclusion name" ...; every job of the plan green besides
  local c names
  names="$(sed -nE 's/^job (both|pull) +[^ ]+ +//p' scripts/ci-table.txt)"
  { for c in "${@:2}"; do printf '%s\t%s\n' "${c%% *}" "${c#* }"; done
    while IFS= read -r c; do printf '%s\n' "${@:2}" | cut -d' ' -f2- | grep -xF -- "$c" >/dev/null || printf 'success\t%s\n' "$c"; done <<<"$names"; } |
    jq -Rnc '{jobs: [inputs | split("\t") | {name: .[1], conclusion: .[0]}]}' >"$ST/gh/jobs.$1"
}
st_runs() { # RUN COMMIT ...: the pull request's earlier runs, the newest first
  local ids=()
  while [ $# -gt 0 ]; do
    ids+=("$1") && st_jobs "$1"
    printf '{"path": ".github/workflows/gate.yml", "referenced_workflows": [{"ref": "refs/pull/9/merge", "sha": "%s"}, {"ref": "refs/pull/9/merge", "sha": "%s"}]}' "$2" "$2" >"$ST/gh/run.$1"
    shift 2
  done
  printf '%s\n' "${ids[@]}" | jq -Rnc '{workflow_runs: [inputs | select(. != "") | {id: tonumber}]}' >"$ST/gh/mine"
}
st_main() { # RUN COMMIT: main's full run, or none
  st_jobs "${1:-0}"
  jq -nc --arg id "${1:-}" --arg sha "${2:-}" '{workflow_runs: [select($id != "") | {id: ($id | tonumber), head_sha: $sha, head_branch: "main", head_repository: {full_name: "o/r"}, event: "push"}]}' >"$ST/gh/mains"
}
st() { # COMMIT under test: the jobs that stand, one a line
  st_git checkout -q --detach "$1" && (cd "$ST/w" && PATH="$ST/bin:/usr/bin:/bin" GITHUB_RUN_ID=99 REPO=o/r PR=9 HEAD_REF=b bash "${ST_SH:-scripts/ci-stands.sh}" 2>"$ST/err") >"$ST/out"
  [ "$(wc -l <"$ST/out")" = 1 ] && sed -n 's/^stands=//p' "$ST/out" | jq -r '.[]'
}
st_has() { grep -qxF -- "$1" <<<"$ST_GOT"; }
st_none() { [ -z "$(st "$1")" ] && grep -qx 'stands=\[\]' "$ST/out"; }
st_suites() { local s; for s; do sed -nE "s/^job (both|pull) +$s +//p" scripts/ci-table.txt; done | sort; }
st_kept() { # CASE, its suites that run again, the paths and texts that differ from run 1's: every other job stands
  local run
  run="$(st_suites $2)"
  ST_GOT="$(st "$(st_merge "$ST_PAGE" 'two\n' "${@:3}")" | sort)"
  [ -z "$2" ] || check "stands: $1" test -z "$(comm -12 <(echo "$ST_GOT") <(echo "$run"))"
  check "stands: ${2:+... and every other job stands, }${1%%:*}" test "$ST_GOT" = "$(comm -23 <(st_suites $ST_ALL) <(echo "$run"))"
}
ST_ALL="go race-cp race-engine race-holder harness page page-ffwk smoke e2e probe samesite cut lock ffwk bundle installer"
ST_E2E="smoke e2e probe samesite cut lock ffwk" ST_RACE="go / go -race (engine, installer)"

ST_A="$(st_merge "$ST_PAGE" 'two\n')"
st_runs 1 "$ST_A"
ST_GOT="$(st "$ST_A")"
check "stands: the same tree again: every job of a suite that says what it reads" test "$(sort <<<"$ST_GOT")" = "$(st_suites $ST_ALL)"
check "stands: ... with the run that tested it named" grep -qF "$ST_RACE: tested on the same inputs by run 1" "$ST/err"
check "stands: ... and never the dashboard, Lock, macOS or the burn-in" eval '! grep -E "^(dashboard|lock-net|macos|burn-in|static)" <<<"$ST_GOT"'
st_kept "a document that no suite reads changed since" "" docs/x.md 'two\n'
st_kept "the dashboard changed since: what shows it runs" "page page-ffwk $ST_E2E bundle" "$ST_PAGE" 'three\n'
st_kept "a browser spec changed since: its suite runs" "page page-ffwk" web/tests-runtime/tests/specs/x.spec.ts 'x\n'
st_kept "a Go file outside the module's image: gofmt reads it" "go page page-ffwk" web/tests-runtime/fakehost/x.go 'package main\n'

# Each of these stood on changed inputs once: the table says what a change runs,
# and no more than that of what a suite reads.
ST_GOSUITES="go race-cp race-engine race-holder page page-ffwk $ST_E2E bundle installer"
st_kept "a comment after a line that the e2e image greps for: what builds from it runs" "$ST_GOSUITES" "$ST_GO" "$ST_CODE // all\n"
st_kept "the engine's sessions: the page's fakehost, the installer and the control plane's race pass run" "$ST_GOSUITES" internal/engine/session/x.go 'package session\n'
st_kept "the control plane's server: the installer runs" "$ST_GOSUITES" internal/cp/server/server.go 'package server\n'
st_kept "the browser runtime: the bundle runs" "$ST_GOSUITES" internal/control/web/x.js 'x\n'
ST_HELD="$(st_merge "$ST_PAGE" 'broken\n' quarantine.json '[{"id": "x"}]\n')"
st_runs 1 "$ST_HELD"
ST_GOT="$(st "$(st_merge "$ST_PAGE" 'broken\n')")"
check "stands: a test taken out of quarantine.json: the page's jobs, which it had let pass, run" eval '! grep "^runtime / " <<<"$ST_GOT" && grep -qxF "$ST_RACE" <<<"$ST_GOT"'
st_runs 1 "$ST_A"

for f in scripts/x.sh scripts/ci-stands.sh scripts/ci-table.txt .github/workflows/x.yml docker/x.Dockerfile deploy/pins.env go.sum; do
  c="$(st_merge "$ST_PAGE" 'two\n' "$f" "$([ ! -f "$ST/w/$f" ] || sed 's/\\/&&/g' "$ST/w/$f")\n# x\n")"
  check "stands: $f changed since: none" st_none "$c"
done
st_ignore() { # what takes the place of the e2e image's .dockerignore, in both commits
  local c
  c="$(st_merge "$ST_PAGE" 'two\n' e2e/images/Dockerfile.dockerignore "$1")"
  st_runs 1 "$c"
  ST_GOT="$(st "$c")"
  ! grep "^e2e / " <<<"$ST_GOT" && grep -qxF "$ST_RACE" <<<"$ST_GOT"
}
check "stands: an image whose .dockerignore lets everything in, or is not there, holds its suite to no set: it runs" eval 'st_ignore "node_modules\n" && st_ignore ""'

# On a pull request a job has nothing of the tree but what its suite declares.
st_untouched() { (cd "$ST/w" && PATH="$ST/bin:/usr/bin:/bin" bash scripts/ci-stands.sh --untouched "$ST_BASE" | paste -sd' '); }
st_only() { (cd "$ST/w" && PATH="$ST/bin:/usr/bin:/bin" GITHUB_ACTIONS="${ST_RUNNER-true}" bash scripts/ci-stands.sh --only "$1" >"$ST/out" 2>"$ST/err"); }
st_git checkout -q --detach "$ST_BASE"
sed -i 's/^reads page,.*/reads page,page-ffwk quarantine.json web/' "$ST/w/scripts/ci-table.txt"
check "stands: a file its suite does not declare is not there for a job to read" eval 'st_only "runtime / runtime-e2e (chromium 1/5)" && [ ! -e "$ST/w/docs/x.md" ] && [ ! -e "$ST/w/$ST_GO" ]'
check "stands: ... what it declares is, and the scripts" eval '[ -e "$ST/w/$ST_PAGE" ] && [ -e "$ST/w/quarantine.json" ] && [ -e "$ST/w/scripts/ci-stands.sh" ]'
st_git checkout -q -f "$ST_BASE"
check "stands: ... a job of no suite, or of one that declares nothing, is refused" eval '! st_only "runtime / x" && ! st_only "dashboard / dashboard" && [ -e "$ST/w/docs/x.md" ]'
check "stands: ... and so is a declared path that is not there" eval '! st_only "go / go" && grep -q "which is not there" "$ST/err" && [ -e "$ST/w/docs/x.md" ]'
check "stands: ... nor is anything deleted outside a runner" eval '! ST_RUNNER= st_only "runtime / runtime-e2e (chromium 1/5)" && [ -e "$ST/w/docs/x.md" ]'
st_git checkout -q -f "$ST_BASE"
st_put "$ST_PAGE" 'four\n'
check "stands: --untouched names the suites that read nothing of a checkout's change" test "$(st_untouched)" = \
  "go race-cp race-engine race-holder harness installer"
st_git checkout -q -f "$ST_BASE" && st_put internal/new.go 'package x\n'
check "stands: ... a new file counts" test "$(st_untouched)" = harness
rm "$ST/w/internal/new.go"

# Whose word counts.
ST_B="$(st_merge "$ST_GO" "$ST_CODE // b\n")"
st_runs 2 "$ST_B" 1 "$ST_B"; st_jobs 2 "failure $ST_RACE" "cancelled go / go"
ST_GOT="$(st "$ST_B")"
check "stands: red in the newest run on these inputs, green before: it runs" eval '! st_has "$ST_RACE"'
check "stands: cancelled in the newest says nothing: the one before it counts" st_has "go / go"
st_runs 1 "$ST_B"; st_jobs 1 "success $ST_RACE" "failure $ST_RACE"
ST_GOT="$(st "$ST_B")"
check "stands: red in a run's first attempt, green when run again: it runs" eval '! st_has "$ST_RACE" && st_has "go / go"'
for c in "another pull request's merge|refs/pull/9/merge|refs/pull/8/merge" "a branch's own files|refs/pull/9/merge|refs/heads/b" "another workflow|gate.yml|x.yml"; do
  IFS='|' read -r what from to <<<"$c"
  st_runs 1 "$ST_B"; sed -i "s#$from#$to#g" "$ST/gh/run.1"
  check "stands: a run of $what counts for nothing" st_none "$ST_B"
done
st_runs 1 "$ST_B"; sed -i "s/$ST_B/$ST_A/" "$ST/gh/run.1"
check "stands: a run of two commits counts for nothing" st_none "$ST_B"
st_runs; st_main 5 "$ST_BASE"
check "stands: main's run, where a pass only on retry is green, counts for nothing" st_none "$(st_merge docs/x.md 'two\n')"
st_runs 1 "$ST_B"; rm "$ST/gh/jobs.1"
check "stands: jobs that cannot be read: all run" st_none "$ST_B"
st_runs 1 "$ST_B"; rm "$ST/gh/mine"
check "stands: runs that cannot be read: all run" st_none "$ST_B"
st_runs 1 "$ST_B"
check "stands: a commit that is no merge: all run" st_none "$ST_BASE"
rm -rf "$ST"
