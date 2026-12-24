# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What passed only on its one retry, outside the browser suites: a record in
# the form of their retry-reporter.ts, one directory each under
# LEM_RETRIED_OUT, which the job uploads as retried-tests-*. LEM_RETRIED_PASS
# (scripts/retried-pass.sh) decides what such a pass is worth, as it does there.

# lem_retried_ready: a run whose record would have nowhere to go does not start.
lem_retried_ready() {
  [ "${LEM_RETRIED_PASS:-}" = report ] || return 0
  [ -n "${LEM_RETRIED_OUT:-}" ] && mkdir -p "$LEM_RETRIED_OUT" ||
    { echo "lem: a pass on retry is to be reported, which needs LEM_RETRIED_OUT, a directory the job uploads as retried-tests-*: none is taken without its record" >&2; return 2; }
}

lem_retried_row() { # ENGINE TEST FIRST-LINE LOG: LOG is the first attempt's, and FIRST-LINE where TEST failed in it
  local dir
  lem_retried_ready && dir="$(mktemp -d "$LEM_RETRIED_OUT/XXXXXX")" && cp -- "$4" "$dir/first.txt" &&
    { grep -m1 -A40 -F -- "$3" "$4" || true; } | head -c 4000 |
    jq -Rs --arg test "$2" --arg engine "$1" \
      '[{test: $test, engine: $engine, runs: 1, passed_on_retry: 1, failed: 0, failures: 1, first_error: .}]' >"$dir/retried.json" &&
    jq -e --arg test "$2" '.[0].test == $test and .[0].test != ""' "$dir/retried.json" >/dev/null ||
    { echo "lem: '$2' passed only on retry and could not be recorded, so it fails" >&2; return 1; }
  [ "${GITHUB_ACTIONS:-}" != true ] || echo "::warning title=passed only on retry ($1)::$2"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf -- '- passed only on retry, reported (%s): %s\n' "$1" "$2" >>"$GITHUB_STEP_SUMMARY"
}

# lem_retried ENGINE LOG, with "TEST<tab>FIRST-LINE" lines on stdin: succeeds
# only where these passes are reported, and only with every one recorded.
lem_retried() {
  local test first n=0 rc=0
  while IFS=$'\t' read -r test first; do
    n=$((n + 1))
    echo "PASSED ONLY ON RETRY: [$1] $test"
    if [ "${LEM_RETRIED_PASS:-}" = report ]; then lem_retried_row "$1" "$test" "$first" "$2" || rc=1; fi
  done
  [ "$n" -gt 0 ] || { echo "lem: a retry passed and named no test, so it fails" >&2; return 1; }
  [ "${LEM_RETRIED_PASS:-}" = report ] ||
    { echo "lem: passed only on retry, which fails this run: find why the first attempt failed. The merge queue and main record it instead" >&2; return 1; }
  return "$rc"
}

# lem_infra_cause LOG: what of the network or the daemon a build that failed
# says it failed on, or nothing. Only words that no compiler or test of ours
# prints: what is not listed is the change's until someone adds it here.
lem_infra_cause() {
  local cause re
  while IFS='|' read -r cause re; do
    ! grep -qE -- "$re" "$1" || { echo "$cause"; return 0; }
  done <<'CAUSES'
image registry|failed to resolve source metadata for|failed to fetch oauth token|toomanyrequests: |unexpected status from (GET|HEAD|POST) request to https://[^ ]*: (403|429|5[0-9][0-9])
package mirror|fetching https?://[^ ]*/APKINDEX\.tar\.gz: |E: Failed to fetch https?://|Temporary failure resolving '
download|curl .* did not complete successfully: exit code: (5|6|7|16|18|22|28|35|52|55|56|92)$
module proxy|(Get|reading) "?https://(proxy|sum)\.golang\.org/[^ ]*: .*(dial tcp|timeout|connection reset|EOF|5[0-9][0-9] )
package registry|ERR_PNPM_(META_)?FETCH_FAIL|registry\.npmjs\.org.*(ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND)
docker daemon|rpc error: code = Unavailable|Cannot connect to the Docker daemon
network|(TLS handshake|i/o) timeout$|: connection reset by peer$|dial tcp: lookup .*: (no such host|server misbehaving)
CAUSES
  return 1
}
