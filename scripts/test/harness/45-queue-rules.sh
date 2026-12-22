#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 31-
# Sourced by scripts/test/harness-test.sh; not run alone.

# queue.sh's pipeline rules, over 31-queue.sh's fake gh, which this one
# wraps: a pull request's files from $QU/files.N; the queue from $QU/queue,
# to which an enqueue adds the pull request last viewed; a watched pull
# request's states from $QU/watch.N, a line a call, the last repeating
# ("MERGED none" without it); the newest flake-watch run from QU_FLAKE; the
# queue's run of a pull request from QU_MG ("id url"), its failed jobs from
# $QU/jobs and its failed log from $QU/log. QU_FILES_FAIL and QU_QUEUE_FAIL
# make those reads fail, QU_FILES_502 the first files read only; the head is
# read from $QU/heads, a line a call, when it is there; QU_DRAIN_AFTER empties
# the queue after that many reads of it.
mkdir -p "$QU/bin2"
cat >"$QU/bin2/gh" <<'EOF'
#!/usr/bin/env bash
arg() { local i j; for ((i = 2; i < $#; i++)); do [ "${!i}" != "$1" ] || { j=$((i + 1)); echo "${!j}"; }; done; }
case "$1 $2" in
  "pr view")
    echo "$3" >"$QU/cur"
    if [ -s "$QU/heads" ]; then h="$(head -1 "$QU/heads")"; [ "$(wc -l <"$QU/heads")" -le 1 ] || sed -i 1d "$QU/heads"; echo "OPEN $h PR_node"; exit 0; fi ;;
  # The Gate run left nothing to a batch.
  "api repos/"*/actions/runs/*/jobs*) echo skipped; exit 0 ;;
  "api repos/"*)
    [ -z "${QU_FILES_FAIL:-}" ] || { echo "HTTP 502" >&2; exit 1; }
    if [ -n "${QU_FILES_502:-}" ] && [ ! -f "$QU/f502" ]; then touch "$QU/f502"; echo "HTTP 502: Bad gateway" >&2; exit 1; fi
    n="${2%/files}"; cat "$QU/files.${n##*/}" 2>/dev/null; exit 0 ;;
  "api graphql")
    case "$*" in
      *'mergeQueue(branch'*)
        [ -z "${QU_QUEUE_FAIL:-}" ] || { echo "HTTP 502" >&2; exit 1; }
        c=$(($(cat "$QU/qreads" 2>/dev/null || echo 0) + 1)); echo "$c" >"$QU/qreads"
        if [ -n "${QU_DRAIN_AFTER:-}" ] && [ "$c" -gt "$QU_DRAIN_AFTER" ]; then : >"$QU/queue"; fi
        cat "$QU/queue" 2>/dev/null; exit 0 ;;
      *'pullRequest(number'*)
        n=""; for a in "$@"; do case "$a" in n=*) n="${a#n=}" ;; esac; done
        f="$QU/watch.$n"
        [ -s "$f" ] || { echo "MERGED none"; exit 0; }
        head -1 "$f"; [ "$(wc -l <"$f")" -le 1 ] || sed -i 1d "$f"; exit 0 ;;
      *enqueuePullRequest*)
        PATH="$QU/bin:$PATH" "$QU/bin/gh" "$@" && { cat "$QU/cur" >>"$QU/queue"; cat "$QU/cur" >>"$QU/order"; }
        exit ;;
    esac ;;
  "run list")
    case "$(arg --workflow "$@") $(arg --event "$@")" in
      "flake-watch.yml "*) [ -z "${QU_FLAKE:-}" ] || echo "$QU_FLAKE"; exit 0 ;;
      "gate.yml merge_group") [ -z "${QU_MG:-}" ] || echo "$QU_MG"; exit 0 ;;
    esac ;;
  "run view")
    case "$*" in *--log-failed*) cat "$QU/log" 2>/dev/null ;; *) cat "$QU/jobs" 2>/dev/null ;; esac
    exit 0 ;;
esac
exec "$QU/bin/gh" "$@"
EOF
chmod +x "$QU/bin2/gh"
qr() { # files of each "N=path,path", then -- and queue.sh's arguments; the gate green
  rm -f "$QU"/files.* "$QU"/watch.* "$QU/queue" "$QU/order" "$QU/cur" "$QU/checks."* "$QU/n" "$QU/enqueued" "$QU/calls" "$QU/jobs" "$QU/log" \
    "$QU/heads" "$QU/qreads" "$QU/f502"
  printf 'gate pass pull_request\n' >"$QU/checks.1"
  while [ "$1" != -- ]; do printf '%s\n' "${1#*=}" | tr , '\n' >"$QU/files.${1%%=*}"; shift; done
  shift
  PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh "$@" >"$QU/out" 2>&1
}
order() { [ "$(paste -sd' ' "$QU/order" 2>/dev/null)" = "$1" ]; }

# 1. A change to CI is kept apart from changes that make none, both ways.
qr_apart() { # FILES-OF-7 FILES-OF-8 [queue.sh options]: 8 in the queue, then queue 7
  local a="$1" b="$2"
  shift 2
  qr "7=$a" "8=$b" -- --help >/dev/null 2>&1
  echo 8 >"$QU/queue"
  PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh "$@" 7 >"$QU/out" 2>&1
}
check "queue.sh: a change to CI beside a queued change to docs is refused, saying why and the override" eval '
  ! qr_apart scripts/x.sh docs/a.md && ! grep -qx 7 "$QU/order" 2>/dev/null && grep -q "the queue holds #8" "$QU/out" &&
  grep -q -- "--with-ci-paths" "$QU/out" && grep -q "main run everything again" "$QU/out"'
check "queue.sh: a change to docs beside a queued change to CI is refused" eval '! qr_apart docs/a.md .github/workflows/gate.yml && grep -q "which change CI" "$QU/out"'
check "queue.sh: a rename out of scripts/ counts as a change to CI" eval '! qr_apart lib/x.sh,scripts/x.sh internal/cp/x.go'
check "queue.sh: --with-ci-paths queues a change to CI beside one that is not" eval 'qr_apart scripts/x.sh docs/a.md --with-ci-paths && grep -qx 7 "$QU/order"'
check "queue.sh: two changes to CI queue together" eval 'qr_apart scripts/x.sh .github/workflows/go.yml && grep -qx 7 "$QU/order"'
check "queue.sh: two changes to no CI path queue together" eval 'qr_apart internal/engine/a.go docs/a.md && grep -qx 7 "$QU/order"'
check "queue.sh: the queue that cannot be read refuses" eval 'QU_QUEUE_FAIL=1 qr 7=docs/a.md -- 7; [ $? = 1 ] && ! grep -qx 7 "$QU/order" 2>/dev/null'
check "queue.sh: files that cannot be read refuse" eval 'QU_FILES_FAIL=1 qr 7=docs/a.md -- 7; [ $? = 1 ] && [ ! -f "$QU/order" ]'

# 2. Several numbers: no CI first (the queue empty), each kind by risk, as given otherwise.
check "queue.sh: several are queued docs, tests, code, reviewed; a change to CI then waits its turn" eval '
  ! qr 5=internal/engine/x.go 6=docs/a.md 7=web/tests-runtime/tests/specs/a.spec.ts 9=scripts/a.sh 10=web/dashboard/src/a.tsx 11=README.md -- 5 9 6 7 10 11 &&
  order "6 11 7 10 5" && grep -q "queue: in this order: #6 #11 #7 #10 #5 #9" "$QU/out" && grep -q "#9 changes CI" "$QU/out"'
check "queue.sh: with changes to CI in the queue, those go first" eval '
  qr 8=.github/x.yml 5=internal/engine/x.go 9=scripts/a.sh -- --help >/dev/null 2>&1; echo 8 >"$QU/queue"
  ! PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh 5 9 >"$QU/out" 2>&1 && order "9"'
check "queue.sh: one whose gate failed is skipped, the rest still queued" eval '
  rm -f "$QU"/files.* "$QU/queue" "$QU/order" "$QU/checks."* "$QU/n"
  printf "docs/a.md\n" >"$QU/files.6"; printf "docs/b.md\n" >"$QU/files.7"
  printf "gate fail pull_request\n" >"$QU/checks.1"; printf "gate pass pull_request\n" >"$QU/checks.2"
  ! PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh 6 7 >"$QU/out" 2>&1 && order "7" && grep -q "#6: gate failed" "$QU/out"'

# 3. --wait stays until merged or out, and says where a failure lies.
check "queue.sh --wait: stays until the pull request is merged" eval '
  qr 7=docs/a.md -- --help >/dev/null 2>&1; printf "OPEN AWAITING_CHECKS\nOPEN AWAITING_CHECKS\nMERGED none\n" >"$QU/watch.7"
  PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh --wait 7 >"$QU/out" 2>&1 &&
  grep -qx "queue: #7 merged" "$QU/out" && [ "$(wc -l <"$QU/watch.7")" = 1 ]'
qr_left() { # FILES-OF-7 JOBS LOG: 7 queued with --wait, then out of the queue
  rm -f "$QU"/files.* "$QU/queue" "$QU/order" "$QU/checks."* "$QU/n" "$QU/calls"
  printf 'gate pass pull_request\n' >"$QU/checks.1"
  printf '%s\n' "$1" | tr , '\n' >"$QU/files.7"
  printf '%b' "$2" >"$QU/jobs"; printf '%b' "$3" >"$QU/log"
  printf 'OPEN QUEUED\nOPEN none\n' >"$QU/watch.7"
  ! QU_MG="77 https://github.com/o/r/actions/runs/77" PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh --wait 7 >"$QU/out" 2>&1 &&
    grep -q "#7 left the queue" "$QU/out" && grep -q "run: https://github.com/o/r/actions/runs/77" "$QU/out" && [ "$(grep -c "queued at" "$QU/out")" = 1 ]
}
GOLOG='go\ttest\t2026-12-20T00:00:00Z --- FAIL: TestHolderEcho (0.31s)\ngo\ttest\t2026-12-20T00:00:00Z FAIL\tgithub.com/x/y/internal/engine/holder\t4.1s\n'
check "queue.sh --wait: a failure in the pull request's own package is in its diff" eval '
  qr_left internal/engine/holder/echo.go "go\thttps://x/job/1\n" "$GOLOG" && grep -q "job: go https://x/job/1" "$QU/out" &&
  grep -q "test: --- FAIL: TestHolderEcho" "$QU/out" && grep -q "hint: likely in the pull request.s own diff" "$QU/out"'
check "queue.sh --wait: a failure its paths run, not in its diff, is in its reach" eval '
  qr_left web/dashboard/src/a.tsx "runtime (chromium 1/8)\thttps://x/job/2\n" "r\tt\t2026-12-20T00:00:00Z   1) [chromium] › specs/other.spec.ts:10:3 › it stays\n" &&
  grep -q "test: 1) \[chromium\] › specs/other.spec.ts" "$QU/out" && grep -q "hint: likely in what its paths run" "$QU/out"'
check "queue.sh --wait: a failure in a suite its paths do not run is unrelated" eval '
  qr_left docs/a.md "runtime (chromium 1/8)\thttps://x/job/2\n" "r\tt\t2026-12-20T00:00:00Z   1) [chromium] › specs/other.spec.ts:10:3 › it stays\n" &&
  grep -q "hint: likely unrelated to it" "$QU/out"'
check "queue.sh --wait: a spec of the pull request's own is in its diff" eval '
  qr_left web/tests-runtime/tests/specs/mine.spec.ts "runtime (chromium 1/8)\thttps://x/job/2\n" "r\tt\t2026-12-20T00:00:00Z   ✘ 3 [chromium] › specs/mine.spec.ts:4:1 › x\n" &&
  grep -q "hint: likely in the pull request.s own diff" "$QU/out"'
check "queue.sh --wait: it never queues again" eval '
  qr_left docs/a.md "" "" && [ "$(grep -c "enqueuePullRequest" "$QU/calls")" = 1 ]'

check "queue.sh --wait: a queue run with no failed job left for another reason" eval '
  qr_left docs/a.md "" "" && grep -q "no failed job: it likely left for another reason (a new push, removed by hand, a conflict)" "$QU/out"'
check "queue.sh --wait: out of the queue at one read and merged at the next is not reported" eval '
  qr 7=docs/a.md -- --help >/dev/null 2>&1; printf "OPEN none\nMERGED none\n" >"$QU/watch.7"
  PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh --wait 7 >"$QU/out" 2>&1 &&
  grep -qx "queue: #7 merged" "$QU/out" && ! grep -q "left the queue" "$QU/out"'
check "queue.sh --wait: says the whole run's cap" eval '
  qr 7=docs/a.md -- --help >/dev/null 2>&1; PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 LEM_QUEUE_WAIT_MAX=1800 scripts/queue.sh --wait 7 >"$QU/out" 2>&1 &&
  grep -q "waiting at most 30 min in all" "$QU/out"'
check "queue.sh: a passing fault of GitHub is read again" eval '
  QU_FILES_502=1 qr 7=docs/a.md -- 7 && grep -qx 7 "$QU/order"'
check "queue.sh --wait: apart, it waits for the queue, reads the gate again and queues the head pushed meanwhile" eval '
  qr 7=scripts/x.sh 8=docs/a.md -- --help >/dev/null 2>&1; echo 8 >"$QU/queue"; printf "aaa\nbbb\n" >"$QU/heads"
  printf "gate pass pull_request 1\ngate pass pull_request 2\n" >"$QU/checks.1"
  QU_RUNS="1 completed success aaa\n2 completed success bbb\n" QU_HEAD_NOW=bbb QU_DRAIN_AFTER=1 \
    PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh --wait 7 >"$QU/out" 2>&1 && grep -qx 7 "$QU/order"'

# 4. A red flake watch is one warning line with its run.
check "queue.sh: a red flake-watch run is a warning with its URL" eval '
  QU_FLAKE="failure https://github.com/o/r/actions/runs/42" qr 7=docs/a.md -- 7 &&
  [ "$(grep -c "flake-watch" "$QU/out")" = 1 ] && grep -q "warning: .*runs/42" "$QU/out" && grep -qx 7 "$QU/order"'
check "queue.sh: a green flake-watch run says nothing" eval '
  QU_FLAKE="success https://github.com/o/r/actions/runs/43" qr 7=docs/a.md -- 7 && ! grep -q flake "$QU/out"'

# Each rule seen failing without it: queue.sh with the rule taken out.
QM=/tmp/qm
rm -rf "$QM"; mkdir -p "$QM/scripts"
cp scripts/ci-paths.sh "$QM/scripts/"
qm() { # SED-EXPRESSION: a mutant queue.sh in $QM, run in place of the real one by the next command
  sed "$1" scripts/queue.sh >"$QM/scripts/queue.sh"
  ! cmp -s scripts/queue.sh "$QM/scripts/queue.sh"
}
qm_run() { (cd "$QM" && PATH="$QU/bin2:$QU/bin:$PATH" LEM_QUEUE_POLL=0 REPO=/work/repo bash scripts/queue.sh "$@") >"$QU/out" 2>&1; }
check "queue.sh mutant: without the apart rule, a change to CI is queued beside docs" eval '
  qm "s/^  \[ -z \"\$with_ci\" \] || return 0\$/  return 0/" &&
  qr 7=scripts/x.sh 8=docs/a.md -- --help >/dev/null 2>&1; echo 8 >"$QU/queue"; qm_run 7 && grep -qx 7 "$QU/order"'
check "queue.sh mutant: without the risk order, the order is as given" eval '
  qm "s/\[ \"\${rank\[\$n\]}\" = \"\$r\" \] \&\& //" &&
  qr 5=internal/engine/x.go 6=docs/a.md -- --help >/dev/null 2>&1; rm -f "$QU/queue"; qm_run 5 6 && order "5 6"'
