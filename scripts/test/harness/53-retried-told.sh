#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The 48-hour window overlaps itself: a retried pass makes the first flake
# watch that lists it red, and no other.
TG=/tmp/tg
rm -rf "$TG" && mkdir -p "$TG/bin" "$TG/api" "$TG/runs/101/retried-tests-a-1" "$TG/runs/202/retried-tests-a-1"
trow() { printf '{"test":"%s","engine":"%s","runs":1,"passed_on_retry":1,"failed":0,"failures":1}' "$1" "$2"; }
echo "[$(trow a webkit),$(trow b chromium)]" >"$TG/runs/101/retried-tests-a-1/retried.json"
echo "[$(trow a webkit)]" >"$TG/runs/202/retried-tests-a-1/retried.json"
told() { # the list told before: the report's status, its text in $TG/md
  printf '%s\n' "$1" >"$TG/told.json"
  bash scripts/retried-report.sh --title T --json "$TG/rows.json" --told "$TG/told.json" "$TG/runs" >"$TG/md" 2>/dev/null
}
ta='{"test":"a","engine":"webkit","run_ids":["101","202"],"records":["101/retried-tests-a-1","202/retried-tests-a-1"]}' tb='{"test":"b","engine":"chromium","run_ids":["101"],"records":["101/retried-tests-a-1"]}'
check "retried-report --told: nothing told before: red" not told '[]'
check "retried-report --told: everything told before: green, and still listed" \
  eval 'told "[$ta,$tb]" && grep -qx "In the last report already:" "$TG/md" && grep -qxF "| a | webkit | 2 | 101 202 |" "$TG/md"'
check "retried-report --told: ... and in the list the next report is given" test "$(jq -c 'map(.test)' "$TG/rows.json")" = '["a","b"]'
check "retried-report --told: a told test retried in one more run: red" not told "[{\"test\":\"a\",\"engine\":\"webkit\",\"run_ids\":[\"101\"],\"records\":[\"101/retried-tests-a-1\"]},$tb]"
check "retried-report --told: ... listed as news, the other apart" \
  bash -c '[ "$(grep -nxF "| a | webkit | 2 | 101 202 |" "$1" | cut -d: -f1)" -lt "$(grep -nx "In the last report already:" "$1" | cut -d: -f1)" ]' _ "$TG/md"
check "retried-report --told: told on another engine: red" not told "[{\"test\":\"a\",\"engine\":\"firefox\",\"run_ids\":[\"101\",\"202\"],\"records\":[\"101/retried-tests-a-1\",\"202/retried-tests-a-1\"]},$tb]"
mkdir -p "$TG/runs/202/retried-tests-a-2" && cp "$TG/runs/202/retried-tests-a-1/retried.json" "$TG/runs/202/retried-tests-a-2/"
check "retried-report --told: a told run's second attempt, retried again: red" not told "[$ta,$tb]"
rm -r "$TG/runs/202/retried-tests-a-2"
check "retried-report --told: another test of a told run: red" not told "[$ta]"
mkdir -p "$TG/runs/303/retried-tests-a-1"
echo '[{"test":"a","engine":"webkit","runs":1,"passed_on_retry":0,"failed":0,"failures":0,"first_error":"never committed"}]' >"$TG/runs/303/retried-tests-a-1/retried.json"
tagain='{"test":"a","engine":"webkit","run_ids":["303"],"records":["303/retried-tests-a-1"]}'
tparts() { # the report's part on retries, and its part on navigations
  sed '/^### Passed, with a navigation asked for again$/,$d' "$TG/md" >"$TG/md.retried"
  sed -n '/^### Passed, with a navigation asked for again$/,$p' "$TG/md" >"$TG/md.again"
}
check "retried-report: a navigation asked for again does not turn the watch red" told "[$ta,$tb]"
tparts
check "retried-report: ... under its own heading, with what it said" \
  eval 'grep -qxF "| a | webkit | 1 | 303 |" "$TG/md.again" && grep -qxF "a (webkit), run 303:" "$TG/md.again" && grep -qx "never committed" "$TG/md.again"'
check "retried-report: ... and not as a pass on retry of the same test" \
  eval 'grep -qxF "| a | webkit | 2 | 101 202 |" "$TG/md.retried" && ! grep -q 303 "$TG/md.retried" && ! grep -q "only on" "$TG/md.again"'
check "retried-report: ... and once told, green and still listed there" \
  eval 'told "[$ta,$tb,$tagain]" && tparts && grep -qxF "| a | webkit | 1 | 303 |" "$TG/md.again"'
rm -r "$TG/runs/303"
check "retried-report: no navigation asked for again: no heading for it" eval 'told "[$ta,$tb]" && ! grep -q navigation "$TG/md"'
for bad in '' '{}' '[{"test":"a"}]' 'x'; do
  check "retried-report --told: '$bad' is no list: exits 2, not a green" eval 'told "$bad"; [ $? = 2 ]'
done
check "retried-report --told: a missing list exits 2" bash -c 'bash scripts/retried-report.sh --told "$1/none" "$1/runs" >/dev/null 2>&1; [ $? = 2 ]' _ "$TG"

# The collector finds the newest completed watch on main that has the list.
cat >"$TG/bin/gh" <<'EOF2'
#!/usr/bin/env bash
F=/tmp/tg/api
if [ "$1" = api ]; then
  case "$3" in
    */workflows/flake-watch.yml/runs\?*) k=watches ;;
    */workflows/*) k=none ;;
    */runs/*/artifacts\?*) k="artifacts-$(sed -E 's#.*/runs/([0-9]+)/artifacts.*#\1#' <<<"$3")" ;;
    *) exit 3 ;;
  esac
  [ "${GH_FAIL:-}" = "$k" ] && exit 1
  [ -f "$F/$k.json" ] || { echo '{"workflow_runs":[],"artifacts":[]}' | jq -r "$5"; exit 0; }
  exec jq -r "$5" "$F/$k.json"
fi
[ "$1 $2 $7" = "run download flake-watch-report" ] && [ "${GH_FAIL:-}" != "download-$3" ] || exit 1
mkdir -p "$9" && echo x >"$9/report.md"
[ ! -f "$F/list-$3.json" ] || cp "$F/list-$3.json" "$9/queue-retries.json"
EOF2
chmod +x "$TG/bin/gh"
twatch() { # id, status, branch, event, conclusion
  printf '{"id":%s,"status":"%s","head_branch":"%s","event":"%s","conclusion":"%s"}' "$1" "$2" "$3" "${4:-schedule}" "${5:-failure}"
}
tart='{"artifacts":[{"name":"flake-watch-report","expired":false}]}'
for i in 1 2 3 4 5; do echo "$tart" >"$TG/api/artifacts-$i.json"; echo "[{\"n\":$i}]" >"$TG/api/list-$i.json"; done
tcollect() { # what fails: the collector's status, the list in $TG/out/told.json
  rm -rf "$TG/out"
  PATH="$TG/bin:$PATH" REPO=lem-app/lem GH_FAIL="${1:-}" bash scripts/retried-collect.sh "$TG/out" >/dev/null 2>&1
}
check "retried-collect: no watch in the window: nothing told" eval 'tcollect && [ "$(cat "$TG/out/told.json")" = "[]" ]'
printf '{"workflow_runs":[%s,%s,%s,%s]}\n' "$(twatch 5 in_progress main)" "$(twatch 4 completed other)" "$(twatch 2 completed main)" "$(twatch 3 completed main)" >"$TG/api/watches.json"
check "retried-collect: the newest completed watch on main" eval 'tcollect && [ "$(cat "$TG/out/told.json")" = "[{\"n\":3}]" ]'
cp "$TG/api/watches.json" "$TG/watches.json"
for w in "schedule cancelled 3" "push success 3" "workflow_dispatch success 4"; do
  read -r e c n <<<"$w"
  jq -c --argjson w "$(twatch 4 completed main "$e" "$c")" '.workflow_runs += [$w]' "$TG/watches.json" >"$TG/api/watches.json"
  check "retried-collect: a newer watch on main, $e and $c: the list of $n" eval 'tcollect && [ "$(cat "$TG/out/told.json")" = "[{\"n\":$n}]" ]'
done
cp "$TG/watches.json" "$TG/api/watches.json"
rm "$TG/api/list-3.json"
check "retried-collect: a watch that could not collect: the one before it" eval 'tcollect && [ "$(cat "$TG/out/told.json")" = "[{\"n\":2}]" ]'
for x in watches artifacts-3 download-3; do
  check "retried-collect: $x failing fails it" not tcollect "$x"
done
printf '{"workflow_runs":[%s]}\n' '{"id":"1; rm -rf /","status":"completed","head_branch":"main","event":"schedule","conclusion":"failure"}' >"$TG/api/watches.json"
check "retried-collect: a listing of watches that is not ids fails it" not tcollect
check "flake-watch.yml: the report is given the list told before" grep -qF -- '--told "$DEST/told.json" "$DEST/runs"' .github/workflows/flake-watch.yml
rm -rf "$TG"
