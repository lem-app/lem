#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 16-
# Sourced by scripts/test/harness-test.sh; not run alone. It reads what
# section 16 (ci-reuse.sh against a made-up GitHub) defines:
# scripts/harness-test.sh 16- 55-

# Every way a job of a suite can end badly in the queue's run, for every
# suite: ci-reuse.sh takes none of them. The runs it still reads are those of
# commits older than full.yml, so the names are what those runs hold.
SR_CANDIDATE_E2E='^e2e / e2e \((firefox|webkit):'
sr_names() { # suite: its jobs in a queue run that planned everything
  case "$1" in
    runtime) tr ';' '\n' <<<"$CR_FULL" | grep -E '^runtime( \(chromium|-full / )' ;;
    go) tr ';' '\n' <<<"$CR_FULL" | grep '^go-full / ' ;;
    macos_installer) tr ';' '\n' <<<"$CR_FULL" | grep '^macos-installer / ' ;;
    e2e) printf 'e2e / e2e (%s)\n' chromium:{1..6}/6 'probe:1/4' 'probe:2/4' 'probe:3/4 probe:4/4' 'lock:1/3' 'lock:2/3' 'lock:3/3' \
      'samesite:1/3' 'samesite:2/3 allowance' 'samesite:3/3' 'cut' 'firefox:1/3 webkit:1/3' 'firefox:2/3 webkit:2/3' 'firefox:3/3 webkit:3/3' ;;
    bundle | installer) tr ';' '\n' <<<"$CR_FULL" | grep "^$1 / " ;;
  esac
}
SR_SUITES="runtime go bundle installer macos_installer e2e"
SR_ALL="gate;macos / darwin unit tests (macos-15 arm64);$(for s in $SR_SUITES; do sr_names "$s"; done | paste -sd';')"
# Skipped in a queue run, whatever the suite did: its verdict is main's own.
SR_VERDICTS="runtime-full / runtime-e2e verdict;go-full / go verdict;bundle / bundle verdict;installer / installer verdict;macos-installer / macos-installer verdict;e2e / e2e verdict"
sr_run() { # [job conclusion]: the queue's run with everything green but that job (missing: not in the list at all)
  local job="${1:-}" c="${2:-}" f
  cr_jobs 101 "$SR_ALL" "$SR_ALL;$SR_VERDICTS"
  [ -n "$job" ] || return 0
  [ "$c" = missing ] || { cr_conclude "$job" "$c"; return; }
  f="$CRF/$(fxp "repos/$CR_REPO/actions/runs/101/jobs?filter=latest&per_page=100")"
  jq -c --arg n "$job" '.jobs |= map(select(.name != $n))' "$f" >"$f.x" && mv "$f.x" "$f"
}
sr_candidate() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash "$CR_SCRIPT" --candidate "$1" "$CR_SHA" 2>/dev/null | grep -x 'proven=true' >/dev/null; }
sr_refused() { # suite, job, how it ended, [main or candidate: that reader alone]
  sr_run "$2" "$3"
  [ "${4:-}" = candidate ] || unproven "$1" || { echo "$1 reused on main with \"$2\" $3" >&2; return 1; }
  # A plan without Firefox and WebKit has no lane of theirs, and a candidate
  # takes that; one that ran and did not pass is refused all the same.
  if [ "$1" = e2e ] && [[ "$2" =~ $SR_CANDIDATE_E2E ]] && [[ "$3" = missing || "$3" = skipped ]]; then return 0; fi
  [ "${4:-}" = main ] || ! sr_candidate "$1" || { echo "a candidate takes $1 with \"$2\" $3" >&2; return 1; }
}
sr_every() { # suite: its first job every way for both readers, each of the others one way in turn, for one of them
  local jobs j c i=0 ways=(failure cancelled timed_out skipped missing) who=(main candidate)
  mapfile -t jobs < <(sr_names "$1")
  [ "${#jobs[@]}" -ge 2 ] || { echo "$1: only ${#jobs[@]} jobs read" >&2; return 1; }
  for c in "${ways[@]}"; do sr_refused "$1" "${jobs[0]}" "$c" || return 1; done
  for j in "${jobs[@]:1}"; do sr_refused "$1" "$j" "${ways[i % 5]}" "${who[i % 2]}" || return 1; i=$((i + 1)); done
}
cr_base
CR_SCRIPT=scripts/ci-reuse.sh
sr_run
for s in $SR_SUITES; do
  check "suite results: $s green in the queue is taken, by main and by a candidate" eval 'proven "$s" && sr_candidate "$s"'
done
for s in $SR_SUITES; do
  check "suite results: $s with any job failed, cancelled, timed out, skipped or missing is taken by neither" sr_every "$s"
done

cr_base
