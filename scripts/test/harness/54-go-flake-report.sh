#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# scripts/go-flake-report.sh, and the watch's Go jobs that feed it.
GR=/tmp/gr
rm -rf "$GR" && mkdir -p "$GR"
grun() { # pass, round, exit status or empty; the log on stdin
  rm -rf "$GR/d/flake-watch-go-$1-$2" && mkdir -p "$GR/d/flake-watch-go-$1-$2" && cat >"$GR/d/flake-watch-go-$1-$2/log.txt"
  [ -z "$3" ] || echo "$3" >"$GR/d/flake-watch-go-$1-$2/exit.txt"
}
greport() { # rounds, passes, the jobs' result: the report's status, its text in $GR/md
  bash scripts/go-flake-report.sh --rounds "$1" --passes "$2" --result "$3" "$GR/d" >"$GR/md" 2>/dev/null
}
grow() { # test, package, pass, rounds: a row of the table
  grep -qxF "| \`$1\` | \`$2\` | \`$3\` | $4 |" "$GR/md"
}

printf 'ok  \tlem/a\t1.2s\n' | grun cp 1 0
printf 'ok  \tlem/a\t1.2s\n' | grun cp 2 0
check "go-flake-report: every run there and passed: green" greport 2 1 success
check "go-flake-report: ... a job that did not succeed: red" not greport 2 1 failure
check "go-flake-report: ... a job left out of the counts: red, and said" eval '! greport 3 1 success && grep -qF "2 of 3 runs left a log" "$GR/md"'
grun cp 2 '' <<<'==> go test'
check "go-flake-report: a run stopped before its end: red, and said" \
  eval '! greport 2 1 success && grow "(the run was stopped before its end)" "-" cp 1'
grun cp 2 1 <<<'vet: a.go:1: no'
check "go-flake-report: a run that failed with no package named: said" \
  eval '! greport 2 1 failure && grow "(the run failed and named no package: see its log)" "-" cp 1'

# One name in two packages and two passes; a subtest; a name twice in a run.
printf -- '--- FAIL: TestX (0.1s)\n    --- FAIL: TestX/sub (0.1s)\nFAIL\nFAIL\tlem/a\t1.2s\nok  \tlem/c\t1s\n--- FAIL: TestX (1s)\nFAIL\nFAIL\tlem/b\t2s\nFAIL\n' >"$GR/x"
grun cp 1 1 <"$GR/x"
cat "$GR/x" "$GR/x" | grun cp 2 1
grun engine 1 1 <"$GR/x"
printf 'panic: test timed out after 15m0s\n\trunning tests:\n\t\tTestSlow (14m)\n\t\tTestSub/one (3s)\n\ngoroutine 38 [running]:\nmain.f (0x1)\nFAIL\tlem/a\t900s\npanic: boom\n\ngoroutine 9 [running]:\nFAIL\tlem/b\t2s\nFAIL\tlem/c [build failed]\n--- FAIL: TestCut (1s)\n' | grun engine 2 1
check "go-flake-report: failures are red" not greport 2 2 failure
check "go-flake-report: a test's rounds are counted for its own package and pass, once a round" \
  eval 'grow "TestX" "lem/a" cp 2 && grow "TestX" "lem/b" cp 2 && grow "TestX" "lem/a" engine 1 && [ "$(grep -c "TestX" "$GR/md")" = 4 ]'
check "go-flake-report: no row for a subtest or a package that passed" not grep -qE 'TestX/|lem/c` \| `cp' "$GR/md"
check "go-flake-report: a time limit names the tests that were running" \
  eval 'grow "TestSlow (running at the time limit)" "lem/a" engine 1 && grow "TestSub (running at the time limit)" "lem/a" engine 1'
check "go-flake-report: a panic outside a test and a build error name the package" \
  eval 'grow "(no test named)" "lem/b" engine 1 && grow "(build failed)" "lem/c" engine 1'
check "go-flake-report: a name whose package never came is kept" grow 'TestCut' '(unknown)' engine 1
# What a test prints is text to the table, whatever it holds.
printf -- '--- FAIL: @someone (0.1s)\n--- FAIL: a|b`<img src=x> (0.1s)\n--- FAIL: \nFAIL\tlem/[x](y)|`z\t1s\n' | grun engine 2 1
check "go-flake-report: pipes, backquotes and markup in a log stay inside their cell" \
  eval '! greport 2 2 failure && grow "@someone" "lem/[x](y)\\|z" engine 1 && grow "a\\|b<img" "lem/[x](y)\\|z" engine 1 && [ "$(grep -c "lem/\[x\]" "$GR/md")" = 2 ]'
mkdir -p "$GR/d/other" && echo x >"$GR/d/other/log.txt"
check "go-flake-report: a log under no run's name exits 2" eval 'greport 2 2 success; [ $? = 2 ]'
check "go-flake-report: no counts given exits 2" bash -c 'bash scripts/go-flake-report.sh "$1" >/dev/null 2>&1; [ $? = 2 ]' _ "$GR/d"

# The step itself is run as the workflow has it.
gstep() { # workflow file, the step's name up to its script: its commands
  awk -v n="      - name: $2" 'index($0, n) == 1 {on = 1; next} on && /^        run: \|$/ {r = 1; next} r && !/^          / && NF {exit} r {print substr($0, 11)}' "$1"
}
gwatch() { # workflow file: the Go half is waited for, counted whole, and fails the report
  local passes rounds
  grep -qxF '    needs: [run, go]' "$1" && grep -qxF '          GO: ${{ needs.go.result }}' "$1" || return 1
  passes="$(sed -nE 's/^        pass: \[(.*)\]$/\1/p' "$1" | tr ',' '\n' | grep -c .)"
  rounds="$(sed -n '/^  go:$/,/^  report:$/p' "$1" | sed -nE 's/^        round: \[(.*)\]$/\1/p' | tr ',' '\n' | grep -c .)"
  gstep "$1" 'The Go tests that failed' >"$GR/step.sh"
  grep -qF -- "--rounds $rounds --passes $passes " "$GR/step.sh" || return 1
  rm -rf "$GR/night" && mkdir -p "$GR/night"
  local p r
  for p in 0 cp engine holder; do for ((r = 1; r <= rounds; r++)); do
    mkdir -p "$GR/night/flake-watch-go-$p-$r" && printf 'ok  \tlem/a\t1s\n' >"$GR/night/flake-watch-go-$p-$r/log.txt" && echo 0 >"$GR/night/flake-watch-go-$p-$r/exit.txt"
  done; done
  gnight() { env DEST="$GR/night" OUT="$GR/out" GO="$1" GITHUB_STEP_SUMMARY="$GR/sum" bash "$GR/step.sh" >/dev/null 2>&1; }
  gnight success && ! gnight failure && ! gnight cancelled || return 1
  echo 1 >"$GR/night/flake-watch-go-cp-1/exit.txt"
  ! gnight success
}
FW=.github/workflows/flake-watch.yml
check "flake-watch.yml: the Go jobs are waited for, counted whole, and red when one fails" gwatch "$FW"
gplant() { sed "$1" "$FW" >"$GR/fw.yml" && ! cmp -s "$FW" "$GR/fw.yml" && ! gwatch "$GR/fw.yml"; }
check "flake-watch.yml guard: go out of the report's needs fails" gplant 's/^    needs: \[run, go\]$/    needs: run/'
check "flake-watch.yml guard: the jobs' result not passed on fails" gplant 's/--result "\$GO"/--result success/'
check "flake-watch.yml guard: the report's status dropped fails" gplant 's/^            tee -a "\$OUT\/report.md" >>"\$GITHUB_STEP_SUMMARY"$/& || true/'
check "flake-watch.yml guard: a round added to the jobs alone fails" gplant '/^  go:$/,/^  report:$/s/round: \[1, 2, 3, 4, 5\]/round: [1, 2, 3, 4, 5, 6]/'
# go test's limit ends a hang with the names of the tests that were running, if
# it comes before the job's, with room for the build and the packages before it.
glimit() { # workflow file
  local job test
  job="$(sed -n '/^  go:$/,/^  report:$/p' "$1" | sed -nE 's/^    timeout-minutes: ([0-9]+)$/\1/p')"
  test="$(gstep "$1" 'Run the Go tests' | sed -nE 's/^.*go-test\.sh -timeout ([0-9]+)m .*$/\1/p')"
  [ -n "$job" ] && [ -n "$test" ] && [ "$((test + 10))" -le "$job" ]
}
check "flake-watch.yml: a Go test's limit comes well before its job's" glimit "$FW"
glplant() { sed "$1" "$FW" >"$GR/fw.yml" && ! cmp -s "$FW" "$GR/fw.yml" && ! glimit "$GR/fw.yml"; }
check "flake-watch.yml guard: go-test.sh left to its own limit fails" glplant 's/go-test\.sh -timeout 15m/go-test.sh/'
check "flake-watch.yml guard: a limit as long as the job's fails" glplant 's/-timeout 15m/-timeout 30m/'
# The run's own step: its status is kept, and written only at its end.
gstep "$FW" 'Run the Go tests' >"$GR/run.sh"
mkdir -p "$GR/w/scripts"
grunstep() { # the test script's body: the step's status, exit.txt in $GR/w/go
  printf '#!/usr/bin/env bash\n%s\n' "$1" >"$GR/w/scripts/go-test.sh" && chmod +x "$GR/w/scripts/go-test.sh"
  rm -rf "$GR/w/go"
  (cd "$GR/w" && DEST="$GR/w/go" bash "$GR/run.sh" >/dev/null 2>&1)
}
check "flake-watch.yml: a Go run that fails fails its job, its log and status kept" \
  eval '! grunstep "echo out; exit 3" && [ "$(cat "$GR/w/go/exit.txt")" = 3 ] && [ "$(cat "$GR/w/go/log.txt")" = out ]'
check "flake-watch.yml: a Go run that passes says so" eval 'grunstep "echo out" && [ "$(cat "$GR/w/go/exit.txt")" = 0 ]'
check "flake-watch.yml: a Go run killed midway leaves a log and no status" \
  eval '! grunstep "echo out; for i in {1..1000}; do [ ! -s \"\$DEST/log.txt\" ] || break; sleep 0.01; done; kill -9 \$PPID" && [ ! -e "$GR/w/go/exit.txt" ] && [ -e "$GR/w/go/log.txt" ]'
rm -rf "$GR"
