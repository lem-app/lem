#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A red flake watch keeps one issue open, whose text says what to fix, and a
# test that passed on its retry leaves what its first attempt failed with.
declare -F not >/dev/null || not() { ! "$@"; }
FR=/tmp/watch-red
rm -rf "$FR" && mkdir -p "$FR/bin"
cat >"$FR/bin/gh" <<'EOF'
#!/usr/bin/env bash
if [ "$1 $2" = "run download" ]; then
  id="$3" dir="" name=""
  while [ $# -gt 0 ]; do case "$1" in --dir) dir="$2"; shift 2 ;; --name) name="$2"; shift 2 ;; *) shift ;; esac; done
  [ -f "$FR/w/$id-$name.md" ] || { echo "no valid artifacts found" >&2; exit 1; }
  cp "$FR/w/$id-$name.md" "$dir/report.md"
  exit 0
fi
[ "$1" = api ] || exit 1
shift
m=GET jq="" body="" path=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) m="$2"; shift 2 ;;
    --jq) jq="$2"; shift 2 ;;
    --paginate) shift ;;
    -f | -F) body="$body $2"; [[ "$2" != body=@* ]] || cp "${2#body=@}" "$FR/w/body"; shift 2 ;;
    *) path="$1"; shift ;;
  esac
done
if [ "$m" != GET ]; then echo "$m $path$body" >>"$FR/w/writes"; exit 0; fi
case "$path" in
  */workflows/flake-watch.yml/runs\?*) f=runs ;;
  */issues\?*) f=issues ;;
  */runs/*/jobs\?*) f=jobs ;;
  */jobs/*/logs) f=log ;;
  *) echo "gh: Not Found (HTTP 404): $path" >&2; exit 1 ;;
esac
[ -f "$FR/w/$f" ] || { echo "gh: $path" >&2; exit 1; }
if [ -n "$jq" ]; then jq -r "$jq" "$FR/w/$f"; else cat "$FR/w/$f"; fi
EOF
chmod +x "$FR/bin/gh"
export FR
FH=c333333333333333333333333333333333333333
w_runs() { # "id|status|conclusion|event|branch|repository" ...
  local r rows=() i s c e b o
  for r in "$@"; do
    IFS='|' read -r i s c e b o <<<"$r"
    [ "$c" = - ] && c=null || c="\"$c\""
    rows+=("{\"id\":$i,\"path\":\".github/workflows/flake-watch.yml\",\"name\":\"Flake watch\",\"status\":\"$s\",\"conclusion\":$c,\"event\":\"${e:-schedule}\",\"created_at\":\"2026-12-20T00:00:00Z\",\"head_branch\":\"${b:-main}\",\"head_sha\":\"$FH\",\"head_repository\":{\"full_name\":\"${o:-lem-app/lem}\"},\"html_url\":\"https://github.test/run/$i\"}")
  done
  echo "{\"workflow_runs\":[$(IFS=,; echo "${rows[*]}")]}" >"$FR/w/runs"
}
w_world() { # runs: no issue open, one failed job
  rm -rf "$FR/w" && mkdir -p "$FR/w" && : >"$FR/w/writes"
  echo '[]' >"$FR/w/issues"
  echo '{"jobs":[{"id":5,"name":"report","conclusion":"failure"},{"id":6,"name":"run (webkit 1/2, round 1)","conclusion":"success"}]}' >"$FR/w/jobs"
  echo '2026-12-20T00:00:01.000Z ##[error]Process completed with exit code 1.' >"$FR/w/log"
  w_runs "$@"
}
w_issue() { echo '[{"number":3,"title":"main is red"},{"number":10,"title":"The flake watch is red","pull_request":{}},{"number":9,"title":"The flake watch is red"}]' >"$FR/w/issues"; }
w_report() { printf '%s\n' "$2" >"$FR/w/$1-flake-watch-report.md"; } # run id, text
w_run() { PATH="$FR/bin:$PATH" REPO=lem-app/lem RUN_SHA="$FH" WATCH="$1" bash scripts/ci-main-red.sh >"$FR/w/out" 2>&1; }
w_wrote() { grep -qE -- "$1" "$FR/w/writes"; }
w_none() { w_run "$1" && [ ! -s "$FR/w/writes" ]; }
w_outside() { awk '/^```/ {c = !c; next} !c' "$FR/w/body"; }
w_fences() { grep -c '^```' "$FR/w/body"; }

w_world "500000000|completed|success" "600000000|completed|failure"
w_report 600000000 $'### Passed only on retry\n| signout.spec.ts › one tab | firefox | 1 | 509000001 |\n```text\nError: ping @someone\n```'
w_run 600000000
check "watch red: a red watch opens its own issue" w_wrote '^POST repos/lem-app/lem/issues title=The flake watch is red'
check "... with the tests that turned it red" grep -qF '| signout.spec.ts › one tab | firefox | 1 | 509000001 |' "$FR/w/body"
check "... a link to the watch and to each run named" bash -c 'grep -qx "https://github.test/run/600000000" "$1" && grep -qx -- "- https://github.com/lem-app/lem/actions/runs/509000001" "$1"' _ "$FR/w/body"
check "... and the jobs that failed" grep -qx '### report: failure' "$FR/w/body"
w_contained() { [ "$(w_fences)" = 4 ] && grep -q '@someone' "$FR/w/body" && ! w_outside | grep '@' >/dev/null; }
check "... the report's own fences gone: it can neither leave its code block nor mention anyone" w_contained
w_issue && : >"$FR/w/writes"
w_run 600000000
w_updated() { w_wrote '^PATCH repos/lem-app/lem/issues/9 body=@' && [ "$(wc -l <"$FR/w/writes")" = 1 ]; }
check "watch red: red again with its issue open: that one updated, no other" w_updated

w_world "600000000|completed|failure"
w_run 600000000
w_noreport() { w_wrote '^POST repos/lem-app/lem/issues ' && grep -q 'left no report' "$FR/w/body" && grep -qx '### report: failure' "$FR/w/body"; }
check "watch red: a watch that left no report still opens the issue, and says so" w_noreport

w_world "600000000|completed|failure" "700000000|completed|success"
w_issue
w_run 700000000
w_closed() { w_wrote '^PATCH repos/lem-app/lem/issues/9 state=closed' && w_wrote '^POST repos/lem-app/lem/issues/9/comments' && ! w_wrote 'issues/3'; }
check "watch red: the next green watch closes it, and not main's" w_closed
w_world "700000000|completed|success"
check "watch red: green with no issue open: nothing written" w_none 700000000
w_world "600000000|completed|failure" "700000000|completed|cancelled"
w_issue
check "watch red: a cancelled watch changes nothing" w_none 700000000
w_run 600000000
check "watch red: ... and the red one before it still counts" w_wrote '^PATCH repos/lem-app/lem/issues/9 body=@'
w_world "600000000|completed|failure" "700000000|completed|skipped"
w_issue
check "watch red: a watch that ended neither red nor green leaves the issue open" w_none 700000000
for c in success failure; do
  w_world "600000000|completed|$c" "700000000|completed|success"
  w_issue
  check "watch red: an older watch tried again, $c: nothing changes" w_none 600000000
done
for r in "failure|pull_request|main|" "failure|schedule|other|" "failure|schedule|main|fork/lem"; do
  w_world "600000000|completed|$r"
  check "watch red: a run that is not main's own watch ($r) changes nothing" w_none 600000000
done
w_world "600000000|completed|failure"
rm "$FR/w/runs"
check "watch red: a listing that fails is a failure" not w_run 600000000
check "watch red: ... and writes nothing" test ! -s "$FR/w/writes"
w_bad() { PATH="$FR/bin:$PATH" REPO=lem-app/lem WATCH='$(touch /tmp/watch-red/pwned)' bash scripts/ci-main-red.sh >/dev/null 2>&1; [ $? = 2 ] && [ ! -e "$FR/pwned" ]; }
check "watch red: an id not of a run's form is refused, never run" w_bad

w_world "600000000|completed|failure"
w_report 600000000 "$(for i in $(seq 500000001 500000060); do echo "| test | $i |"; done)"
w_run 600000000
check "watch red: 60 runs named: 40 links" test "$(grep -c '^- https://github.com/lem-app/lem/actions/runs/' "$FR/w/body")" = 40
w_world "600000000|completed|failure"
w_long="$(head -c 280 /dev/zero | tr '\0' x)"
w_report 600000000 "$(for i in $(seq 1 900); do echo "| test $i $w_long |"; done)"
echo "{\"jobs\":[$(for i in $(seq 1 60); do printf '{"id":%s,"name":"run %s","conclusion":"failure"},' "$i" "$i"; done | sed 's/,$//')]}" >"$FR/w/jobs"
for i in $(seq 1 15); do echo "--- FAIL: TestLong$i $w_long"; done >"$FR/w/log"
w_run 600000000
w_bounded() {
  [ "$(wc -m <"$FR/w/body")" -lt 65536 ] && grep -qx '(cut here: the rest is in the run)' "$FR/w/body" &&
    grep -qE '^\+[0-9]+ more failed jobs' "$FR/w/body" && [ $(($(w_fences) % 2)) = 0 ]
}
check "watch red: a long report and 60 failed jobs: under 65,536 characters, cut at whole lines, the cut said" w_bounded

# What the first attempt failed with, in the report the issue is made of.
FA="$FR/runs/101/retried-tests-runtime-firefox-1-1"
mkdir -p "$FA" "$FR/runs/202/retried-tests-e2e-smoke-1"
jq -n '[{test: "a.spec.ts › a", engine: "firefox", runs: 1, passed_on_retry: 1, failed: 0, failures: 1, first_error: "Error: gone\n```\nExpected: 1 @someone", kept: ["retried/1/trace.zip"]}]' >"$FA/retried.json"
echo '[{"test":"b.spec.ts › b","engine":"webkit","runs":1,"passed_on_retry":1,"failed":0,"failures":1}]' >"$FR/runs/202/retried-tests-e2e-smoke-1/retried.json"
fa_report() { bash scripts/retried-report.sh "$@" "$FR/runs" >"$FR/md" 2>/dev/null; }
fa_report --json "$FR/told.json"
fa_said() {
  grep -qxF 'a.spec.ts › a (firefox), first attempt, run 101, its trace in the artifact retried-traces-runtime-firefox-1-1:' "$FR/md" &&
    grep -qx 'Error: gone' "$FR/md" && grep -qx 'Expected: 1 @someone' "$FR/md" && [ "$(grep -c '```' "$FR/md")" = 2 ]
}
check "retried-report: a first attempt's error, its run and the artifact with its trace" fa_said
check "retried-report: a record that has no error is still listed" grep -qxF '| b.spec.ts › b | webkit | 1 | 202 |' "$FR/md"
fa_told() { fa_report --told "$FR/told.json" && ! grep -q 'Error: gone' "$FR/md"; }
check "retried-report: told the night before: listed without its error" fa_told
jq -n '[{test: "c.spec.ts › c", engine: "webkit", runs: 1, passed_on_retry: 1, failed: 0, failures: 1, first_error: "Error: new"}]' >"$FR/runs/202/retried-tests-e2e-smoke-1/retried.json"
fa_news() { ! fa_report --told "$FR/told.json" && grep -qx 'Error: new' "$FR/md" && ! grep -q 'Error: gone' "$FR/md"; }
check "retried-report: ... also beside one that is news" fa_news

# Beside each record its first attempts, by the same rule.
fa_ok() { # workflows directory
  local f want got
  for f in gate e2e runtime-e2e; do
    want="$(sed -n "/- name: Upload the retried tests' record/,/if-no-files-found/p" "$1/$f.yml" | sed "s/' record/' first attempts/; s/retried-tests-/retried-traces-/; s/retried\.json/retried\//" | sed '/^          path: |$/{N;s/|\n *//;n;d}')"
    got="$(sed -n "/- name: Upload the retried tests' first attempts/,/if-no-files-found/p" "$1/$f.yml")"
    [ -n "$want" ] && [ "$got" = "$want" ] || { echo "$f.yml: a record without its first attempts" >&2; return 1; }
  done
  grep -A1 -xF '            ${{ runner.temp }}/rt-out/playwright*/retried/' "$1/flake-watch.yml" | grep -xF '            ${{ runner.temp }}/retried' >/dev/null
}
check "the retried tests' first attempts are uploaded wherever their record is" fa_ok .github/workflows
fa_plant() { rm -rf "$FR/wf" && cp -r .github/workflows "$FR/wf" && sed -i "/first attempts/,/if-no-files-found/d" "$FR/wf/$1.yml" && ! cmp -s ".github/workflows/$1.yml" "$FR/wf/$1.yml" && ! fa_ok "$FR/wf" 2>/dev/null; }
for f in gate e2e runtime-e2e flake-watch; do
  check "first attempts guard: $f.yml without them fails" fa_plant "$f"
done
