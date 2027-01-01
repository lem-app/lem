#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# scripts/ci-stands.sh, in a repository of its own with GitHub faked: a job ends
# green on an earlier run's word only where nothing it reads has changed.
ST=/tmp/stands
rm -rf "$ST" && mkdir -p "$ST/bin" "$ST/gh" "$ST/w/scripts/lib"
cp scripts/ci-stands.sh scripts/ci-paths.sh scripts/ci-table.txt "$ST/w/scripts/" && cp scripts/lib/gh-retry.sh "$ST/w/scripts/lib/"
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
ST_GO=internal/engine/x.go ST_PAGE=web/dashboard/src/runtime/x.ts
ST_CODE='//go:build linux\n\npackage x\n\n// One.\nvar u = "https://x.example/a" // two\n'
st_put "$ST_GO" "$ST_CODE" && st_put "$ST_PAGE" 'one\n'
st_put docs/x.md 'one\n'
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
ST_RACE="go / go -race (engine, installer)" ST_CHROME="runtime / runtime-e2e (chromium 1/5)" ST_FOX="runtime / runtime-e2e (firefox 1/4)"

st_main
ST_A="$(st_merge "$ST_GO" "${ST_CODE}var a = 1\n" "$ST_PAGE" 'two\n')"
st_runs 1 "$ST_A"
ST_GOT="$(st "$ST_A")"
check "stands: the same tree again: every job that asks" test "$(sort <<<"$ST_GOT")" = \
  "$(sed -nE 's/^job both +[^ ]+ +//p' scripts/ci-table.txt | grep -E '^(go|runtime|e2e|bundle|installer) / ' | sort)"
check "stands: ... with the run that tested it named" grep -qF "$ST_RACE: tested on the same inputs by run 1" "$ST/err"

ST_GOT="$(st "$(st_merge "$ST_GO" "${ST_CODE}var a = 1\n" "$ST_PAGE" 'three\n')")"
check "stands: the page changed since: the Go jobs stand" st_has "$ST_RACE"
check "stands: ... and the browsers' do not" eval '! st_has "$ST_CHROME" && ! st_has "e2e / e2e (cut)"'
check "stands: ... nor Firefox's, which the table may leave to main" eval '! st_has "$ST_FOX" && ! st_has "e2e / e2e (firefox:1/3 webkit:1/3)"'
ST_GOT="$(st "$(st_merge "$ST_GO" "${ST_CODE}var a = 2\n" "$ST_PAGE" 'two\n')")"
check "stands: Go code changed since: its jobs run" eval '! st_has "$ST_RACE" && ! st_has "go / go" && ! st_has "e2e / e2e (cut)"'
ST_GOT="$(st "$(st_merge "$ST_GO" "${ST_CODE}var a = 1\n" "$ST_PAGE" 'two\n' web/tests-runtime/tests/specs/x.spec.ts 'x\n')")"
check "stands: a browser spec changed since: its suite runs" eval '! st_has "$ST_CHROME" && st_has "$ST_RACE"'
for f in scripts/x.sh .github/workflows/x.yml docker/x.Dockerfile; do
  check "stands: $f changed since: none" st_none "$(st_merge "$ST_GO" "${ST_CODE}var a = 1\n" "$ST_PAGE" 'two\n' "$f" 'x\n')"
done
check "stands: a path no class knows: none" st_none "$(st_merge "$ST_PAGE" 'two\n' unknown/x 'x\n')"

# Comments alone, against main's own run: the first run of a pull request.
st_runs
st_main 5 "$ST_BASE"
st_code() { ST_GOT="$(st "$(st_merge "$ST_GO" "$1")")"; }
st_code '//go:build linux\n\npackage x\n\n// Another word, "quoted".\n// And a line.\nvar u = "https://x.example/a" /* three */\n'
check "stands: a Go comment changed: the race and end-to-end jobs stand" eval 'st_has "$ST_RACE" && st_has "e2e / e2e (cut)"'
check "stands: ... and go / go runs, where tests read the sources as text" eval '! st_has "go / go"'
for c in "a build tag|//go:build darwin\n\npackage x\n\n// One.\nvar u = \"https://x.example/a\" // two\n" \
  "what looks like a comment in a string|//go:build linux\n\npackage x\n\n// One.\nvar u = \"https://x.example/b\" // two\n" \
  "a line commented out|//go:build linux\n\npackage x\n\n// One.\n// var u = \"https://x.example/a\" // two\n" \
  "a comment that ends a line's statement|//go:build linux\n\npackage x\n\n// One.\nvar u = /*\n*/ \"https://x.example/a\" // two\n" \
  "an example's output|${ST_CODE}// Output: 1\n"; do
  st_code "${c#*|}"
  check "stands: ${c%%|*} changed: it is code" eval '! st_has "$ST_RACE"'
done
ST_CGO='package x\n\n// int f(void);\nimport "C"\n'
check "stands: a comment over import \"C\" is code" eval 'ST_BASE0="$ST_BASE"; st_git checkout -q --detach "$ST_BASE"; st_put "$ST_GO" "$ST_CGO"; st_git add -A; st_git commit -qm cgo
  ST_BASE="$(st_git rev-parse HEAD)"; st_main 5 "$ST_BASE"; st_code "${ST_CGO/f(void)/g(void)}"; ST_BASE="$ST_BASE0"; ! st_has "$ST_RACE"'

# Whose word counts.
st_main
ST_B="$(st_merge "$ST_GO" "${ST_CODE}var b = 1\n")"
st_runs 2 "$ST_B" 1 "$ST_B"; st_jobs 2 "failure $ST_RACE" "cancelled go / go"
ST_GOT="$(st "$ST_B")"
check "stands: red in the newest run on these inputs, green before: it runs" eval '! st_has "$ST_RACE"'
check "stands: cancelled in the newest says nothing: the one before it counts" st_has "go / go"
check "stands: never the smoke lane, the dashboard, Lock, macOS or the burn-in" eval '! grep -E "smoke|^(dashboard|lock-net|macos|burn-in|static)" <<<"$ST_GOT"'
for c in "another pull request's merge|refs/pull/9/merge|refs/pull/8/merge" "a branch's own files|refs/pull/9/merge|refs/heads/b" "another workflow|gate.yml|x.yml"; do
  IFS='|' read -r what from to <<<"$c"
  st_runs 1 "$ST_B"; sed -i "s#$from#$to#g" "$ST/gh/run.1"
  check "stands: a run of $what counts for nothing" st_none "$ST_B"
done
st_runs 1 "$ST_B"; sed -i "s/$ST_B/$ST_A/" "$ST/gh/run.1"
check "stands: a run of two commits counts for nothing" st_none "$ST_B"
st_runs; st_main 5 "$ST_A"
check "stands: a full run of a commit this one does not hold counts for nothing" st_none "$ST_B"
st_runs 1 "$ST_B"; rm "$ST/gh/jobs.1"
check "stands: jobs that cannot be read: all run" st_none "$ST_B"
st_runs 1 "$ST_B"; rm "$ST/gh/mine"
check "stands: runs that cannot be read: all run" st_none "$ST_B"
st_runs 1 "$ST_B"
check "stands: a commit that is no merge: all run" st_none "$ST_BASE"
rm -rf "$ST"
