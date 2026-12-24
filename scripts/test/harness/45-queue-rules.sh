#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 31-
# Sourced by scripts/test/harness-test.sh; not run alone.

# queue.sh's pipeline rules, over 31-queue.sh's fake gh, which this one
# wraps: a pull request's files from $QU/files.N; an enqueue adds the pull
# request last viewed to $QU/order; a watched pull
# request's states from $QU/watch.N, a line a call, the last repeating
# ("MERGED none" without it); the newest flake-watch run from QU_FLAKE; the
# queue's run of a pull request from QU_MG ("id url"), its failed jobs from
# $QU/jobs and its failed log from $QU/log. QU_FILES_FAIL makes that read
# fail, QU_FILES_502 the first one only.
mkdir -p "$QU/bin2"
cat >"$QU/bin2/gh" <<'EOF'
#!/usr/bin/env bash
arg() { local i j; for ((i = 2; i < $#; i++)); do [ "${!i}" != "$1" ] || { j=$((i + 1)); echo "${!j}"; }; done; }
case "$1 $2" in
  "pr view") echo "$3" >"$QU/cur" ;;
  "api repos/"*)
    [ -z "${QU_FILES_FAIL:-}" ] || { echo "HTTP 502" >&2; exit 1; }
    if [ -n "${QU_FILES_502:-}" ] && [ ! -f "$QU/f502" ]; then touch "$QU/f502"; echo "HTTP 502: Bad gateway" >&2; exit 1; fi
    n="${2%/files}"; cat "$QU/files.${n##*/}" 2>/dev/null; exit 0 ;;
  "api graphql")
    case "$*" in
      *BASE_REF_CHANGED_EVENT*) ;;
      *'pullRequest(number'*)
        n=""; for a in "$@"; do case "$a" in n=*) n="${a#n=}" ;; esac; done
        f="$QU/watch.$n"
        [ -s "$f" ] || { echo "MERGED none"; exit 0; }
        head -1 "$f"; [ "$(wc -l <"$f")" -le 1 ] || sed -i 1d "$f"; exit 0 ;;
      *enqueuePullRequest*)
        PATH="$QU/bin:$PATH" "$QU/bin/gh" "$@" && cat "$QU/cur" >>"$QU/order"
        exit ;;
    esac ;;
  "run list")
    case "$(arg --workflow "$@") $(arg --event "$@")" in
      "flake-watch.yml "*) [ -z "${QU_FLAKE:-}" ] || echo "$QU_FLAKE"; exit 0 ;;
      "gate.yml merge_group") [ -z "${QU_MG:-}" ] || echo "$QU_MG"; exit 0 ;;
    esac ;;
  "run view")
    # The green Gate's own jobs, or a queue run's failed ones.
    case "$*" in *'.conclusion + " "'*) printf 'success %s\n' 'runtime (chromium 1/8)' 'e2e (smoke)' 'e2e / e2e (chromium:1/6)' ;; *--log-failed*) cat "$QU/log" 2>/dev/null ;; *) cat "$QU/jobs" 2>/dev/null ;; esac
    exit 0 ;;
esac
exec "$QU/bin/gh" "$@"
EOF
chmod +x "$QU/bin2/gh"
qr() { # files of each "N=path,path", then -- and queue.sh's arguments; the gate green
  rm -f "$QU"/files.* "$QU"/watch.* "$QU/order" "$QU/cur" "$QU/checks."* "$QU/n" "$QU/enqueued" "$QU/calls" "$QU/jobs" "$QU/log" \
    "$QU/f502"
  printf 'gate pass pull_request\n' >"$QU/checks.1"
  while [ "$1" != -- ]; do printf '%s\n' "${1#*=}" | tr , '\n' >"$QU/files.${1%%=*}"; shift; done
  shift
  qr_go "$@"
}
qr_go() { PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 LEM_QUEUE_WAIT_MAX="${QU_MAX:-60}" bash "${QR_SH:-scripts/queue.sh}" "$@" >"$QU/out" 2>&1; }
order() { [ "$(paste -sd' ' "$QU/order" 2>/dev/null)" = "$1" ]; }

check "queue.sh: files that cannot be read refuse" eval 'QU_FILES_FAIL=1 qr 7=docs/a.md -- $S7; [ $? = 1 ] && [ ! -f "$QU/order" ]'

# 1. Several, all green: by risk, as given otherwise.
at() { printf "%s@$QU_A " "$@"; }
check "queue.sh: several are queued docs, tests, code, reviewed, CI" eval '
  qr 5=internal/engine/x.go 6=docs/a.md 7=web/tests-runtime/tests/specs/a.spec.ts 9=scripts/a.sh 10=web/dashboard/src/a.tsx 11=README.md -- $(at 5 9 6 7 10 11) &&
  order "6 11 7 10 5 9" && grep -qx "queue: in this order: #6 #11 #7 #10 #5 #9 " "$QU/out"'
check "queue.sh: a rename out of scripts/ counts as a change to CI" eval 'qr 7=lib/x.sh,scripts/x.sh 8=internal/cp/x.go -- $(at 7 8) && order "8 7"'
check "queue.sh: one whose gate failed is skipped, the rest still queued" eval '
  qr -- --help; printf "docs/a.md\n" | tee "$QU/files.6" >"$QU/files.7"
  printf "gate fail pull_request\n" >"$QU/checks.1"; printf "gate pass pull_request\n" >"$QU/checks.2"
  ! qr_go $(at 6 7) && order "7" && grep -q "#6: gate failed" "$QU/out" && grep -qx "queue: #7 merged" "$QU/out"'
check "queue.sh: one whose gate still runs holds up no other" eval '
  qr -- --help; printf "docs/a.md\n" | tee "$QU/files.6" >"$QU/files.7"
  printf "gate pending pull_request\n" >"$QU/checks.1"; printf "gate pass pull_request\n" >"$QU/checks.2"
  qr_go $(at 6 7) && order "7 6"'

# 2. It stays until merged or out, and says where a failure lies.
check "queue.sh: stays until the pull request is merged" eval '
  qr 7=docs/a.md -- --help >/dev/null 2>&1; printf "OPEN AWAITING_CHECKS\nOPEN AWAITING_CHECKS\nMERGED none\n" >"$QU/watch.7"
  qr_go $S7 &&
  grep -qx "queue: #7 merged" "$QU/out" && [ "$(wc -l <"$QU/watch.7")" = 1 ]'
qr_left() { # FILES-OF-7 JOBS LOG: 7 queued, then out of the queue
  rm -f "$QU"/files.* "$QU/order" "$QU/checks."* "$QU/n" "$QU/calls"
  printf 'gate pass pull_request\n' >"$QU/checks.1"
  printf '%s\n' "$1" | tr , '\n' >"$QU/files.7"
  printf '%b' "$2" >"$QU/jobs"; printf '%b' "$3" >"$QU/log"
  printf 'OPEN QUEUED\nOPEN none\n' >"$QU/watch.7"
  ! QU_MG="77 https://github.com/o/r/actions/runs/77" qr_go $S7 &&
    grep -q "#7 left the queue" "$QU/out" && grep -q "run: https://github.com/o/r/actions/runs/77" "$QU/out" && [ "$(grep -c "queued at" "$QU/out")" = 1 ]
}
GOLOG='go\ttest\t2026-12-20T00:00:00Z --- FAIL: TestHolderEcho (0.31s)\ngo\ttest\t2026-12-20T00:00:00Z FAIL\tgithub.com/x/y/internal/engine/holder\t4.1s\n'
check "queue.sh: a failure in the pull request's own package is in its diff" eval '
  qr_left internal/engine/holder/echo.go "go\thttps://x/job/1\n" "$GOLOG" && grep -q "job: go https://x/job/1" "$QU/out" &&
  grep -q "test: --- FAIL: TestHolderEcho" "$QU/out" && grep -q "hint: likely in the pull request.s own diff" "$QU/out"'
check "queue.sh: a failure its paths run, not in its diff, is in its reach" eval '
  qr_left web/dashboard/src/a.tsx "runtime (chromium 1/8)\thttps://x/job/2\n" "r\tt\t2026-12-20T00:00:00Z   1) [chromium] › specs/other.spec.ts:10:3 › it stays\n" &&
  grep -q "test: 1) \[chromium\] › specs/other.spec.ts" "$QU/out" && grep -q "hint: likely in what its paths run" "$QU/out"'
check "queue.sh: a failure in a suite its paths do not run is unrelated" eval '
  qr_left docs/a.md "runtime (chromium 1/8)\thttps://x/job/2\n" "r\tt\t2026-12-20T00:00:00Z   1) [chromium] › specs/other.spec.ts:10:3 › it stays\n" &&
  grep -q "hint: likely unrelated to it" "$QU/out"'
check "queue.sh: a spec of the pull request's own is in its diff" eval '
  qr_left web/tests-runtime/tests/specs/mine.spec.ts "runtime (chromium 1/8)\thttps://x/job/2\n" "r\tt\t2026-12-20T00:00:00Z   ✘ 3 [chromium] › specs/mine.spec.ts:4:1 › x\n" &&
  grep -q "hint: likely in the pull request.s own diff" "$QU/out"'
check "queue.sh: one that left red is not queued again" eval '
  qr_left docs/a.md "" "" && [ "$(grep -c "enqueuePullRequest" "$QU/calls")" = 1 ]'

check "queue.sh: a queue run with no failed job left for another reason" eval '
  qr_left docs/a.md "" "" && grep -q "no failed job: it likely left for another reason (a new push, removed by hand, a conflict)" "$QU/out"'
check "queue.sh: out of the queue at one read and merged at the next is not reported" eval '
  qr 7=docs/a.md -- --help >/dev/null 2>&1; printf "OPEN none\nMERGED none\n" >"$QU/watch.7"
  qr_go $S7 &&
  grep -qx "queue: #7 merged" "$QU/out" && ! grep -q "left the queue" "$QU/out"'
check "queue.sh: says the whole run's cap" eval '
  qr 7=docs/a.md -- --help >/dev/null 2>&1; QU_MAX=1800 qr_go $S7 &&
  grep -q "waiting at most 30 min in all" "$QU/out"'
check "queue.sh: a passing fault of GitHub is read again" eval '
  QU_FILES_502=1 qr 7=docs/a.md -- $S7 && grep -qx 7 "$QU/order"'

# 3. A red flake watch is one warning line with its run.
check "queue.sh: a red flake-watch run is a warning with its URL" eval '
  QU_FLAKE="failure https://github.com/o/r/actions/runs/42" qr 7=docs/a.md -- $S7 &&
  [ "$(grep -c "flake-watch" "$QU/out")" = 1 ] && grep -q "warning: .*runs/42" "$QU/out" && grep -qx 7 "$QU/order"'
check "queue.sh: a green flake-watch run says nothing" eval '
  QU_FLAKE="success https://github.com/o/r/actions/runs/43" qr 7=docs/a.md -- $S7 && ! grep -q flake "$QU/out"'

# Seen failing without the rule.
QR_NO_RANK=/tmp/qr-no-rank.sh
sed 's/RANK="\${!v}"/RANK=0/' scripts/queue.sh >"$QR_NO_RANK"
check "queue.sh mutant: without the risk order, the order is as given" eval '
  ! cmp -s scripts/queue.sh "$QR_NO_RANK" && QR_SH="$QR_NO_RANK" qr 5=internal/engine/x.go 6=docs/a.md -- $(at 5 6) && order "5 6"'
