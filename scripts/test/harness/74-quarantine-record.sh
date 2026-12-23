#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A quarantined test fails no run: its record has to be there and be shown.
QR=/tmp/quarantine-record
rm -rf "$QR" && mkdir -p "$QR/results"
qr_rows() { jq -nc '[$ARGS.positional[] | {id: "runtime › chromium › a.spec.ts › \(.)", issue: 900, until: "2027-01-06", runs: 1, failed: 1, error: "Error: no\nmore"}]' --args "$@"; }
printf 'deal: part 1 of 2 has 3 of the 6 tests, about 12 s\nRunning 3 tests using 1 worker\ndeal: quarantined here: 2, run now and stopping nobody\n' >"$QR/log"
qr_ok() { lem_quarantine_record_ok "$QR/results" "$QR/log" 2>"$QR/err"; }
check "quarantine record: none, though tests were held, fails the runner and says so" eval '! qr_ok && grep -qF "2 quarantined test(s) ran here" "$QR/err"'
qr_rows one >"$QR/results/quarantine.json"
check "quarantine record: a row short fails it" eval '! qr_ok && grep -qF "quarantine.json records 1:" "$QR/err"'
echo '[{' >"$QR/results/quarantine.json"
check "quarantine record: half a file fails it" eval '! qr_ok && grep -qF "quarantine.json records none:" "$QR/err"'
qr_rows one two >"$QR/results/quarantine.json"
check "quarantine record: a row for each passes, failed or not" qr_ok
rm "$QR/results/quarantine.json"
echo 'quarantine | deal: quarantined here: 2, run now' >"$QR/log"
check "quarantine record: a runner that held none needs none" qr_ok
check "runtime-e2e.sh: a runner without its record fails the run" \
  grep -qF 'lem_quarantine_record_ok "$(results_of "$i")" "$STATE/$i.log" || : >"$STATE/failed"' scripts/runtime-e2e.sh

qr_rows 'a|b' two >"$QR/1.json"
jq -c 'map(.runs = 0 | .failed = 0 | .error = "::error::planted <b>") | .[:1] | .[0].id += "c"' "$QR/1.json" >"$QR/2.json"
jq -c 'map(.failed = 0 | .error = "") | .[1:]' "$QR/1.json" >"$QR/4.json"
qr_report() { GITHUB_STEP_SUMMARY="$QR/summary" bash scripts/quarantine-report.sh "chromium 1/8" "$@" >"$QR/said" 2>&1; }
check "quarantine-report: the counts, and each test with its owner and its date" \
  eval ': >"$QR/summary"; qr_report "$QR/1.json" "$QR/2.json" "$QR/none.json" && grep -qxF "### chromium 1/8: quarantined: 2 ran, 2 failed (not blocking)" "$QR/summary" && grep -qxF "| runtime › chromium › a.spec.ts › two | 1 / 1 | #900 | 2027-01-06 | Error: no |" "$QR/summary"'
check "quarantine-report: a warning for each that failed or did not run, one line, no command of its own" \
  eval '[ "$(grep -c "^::warning title=quarantined (chromium 1/8), not blocking::runtime" "$QR/said")" = 3 ] && [ "$(wc -l <"$QR/said")" = 3 ]'
check "quarantine-report: a test in several records is one line" \
  eval ': >"$QR/summary"; qr_report "$QR/4.json" "$QR/1.json" "$QR/4.json" && grep -qxF "| runtime › chromium › a.spec.ts › two | 1 / 3 | #900 | 2027-01-06 | Error: no |" "$QR/summary" && [ "$(grep -c "› two" "$QR/summary")" = 1 ]'
check "quarantine-report: no record, nothing to tell" eval ': >"$QR/summary"; qr_report "$QR/none.json" && [ ! -s "$QR/summary" ]'
echo '{' >"$QR/3.json"
check "quarantine-report: a record it cannot read fails" eval '! qr_report "$QR/3.json" && grep -qF "quarantine-report: a record that cannot be read" "$QR/said"'

qr_steps() { # workflow, job: told and kept, whatever the run's end
  local job
  job="$(sed -n "/^  $2:\$/,/^  [a-z0-9-]*:\$/p" "$1")"
  grep -qxF '        run: scripts/quarantine-report.sh "$WHAT" "$RT_OUT"/playwright*/quarantine.json' <<<"$job" &&
    [ "$(grep -c '^          path: ${{ runner.temp }}/rt-out/playwright\*/quarantine.json$' <<<"$job")" = 1 ]
}
check "gate.yml: the quarantined tests are told and kept" qr_steps .github/workflows/gate.yml runtime
check "runtime-e2e.yml: the quarantined tests are told and kept" qr_steps .github/workflows/runtime-e2e.yml runtime-e2e

qr_watch() { # flake-watch.yml: what the quarantined tests did is kept apart from the reports it counts, and told
  grep -qxF '            [ -s "$RT_OUT/$p/quarantine.json" ] && cp "$RT_OUT/$p/quarantine.json" "$DEST/quarantined-$p.json"' "$1" &&
    grep -qxF "          mapfile -t r < <(find \"\$REPORTS\" -name '*.json' ! -name 'quarantined-*' -size +0 | sort)" "$1" &&
    grep -qxF '          GITHUB_STEP_SUMMARY="$OUT/quarantined.md" scripts/quarantine-report.sh "Flake watch" "${q[@]}" || rc=1' "$1"
}
check "flake-watch.yml: a quarantined test is still watched" qr_watch .github/workflows/flake-watch.yml
