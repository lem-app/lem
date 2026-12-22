#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone. It reads what
# sections 16 (ci-reuse.sh against a made-up GitHub) and 29 (sv_expand)
# define: scripts/harness-test.sh 16- 29- 55-

# Every way a job of a suite can end badly in the queue's run, for every
# suite: ci-reuse.sh, which main's reuse, a release candidate's check and
# staging's proof all go through, takes none of them. The names come from
# the workflows, never from ci-reuse.sh.
sr_names() { # suite: its jobs in a queue run that planned everything
  case "$1" in
    runtime) sv_expand .github/workflows/gate.yml | grep '^runtime (chromium '
      sv_expand .github/workflows/runtime-e2e.yml | grep -v '^runtime-e2e (chromium ' | sed 's#^#runtime-full / #' ;;
    go) sv_expand .github/workflows/go.yml | sed 's#^#go-full / #' ;;
    e2e) sv_expand .github/workflows/e2e.yml | grep -v '^e2e full size ' | sed 's#^#e2e / #' ;;
    macos_installer) sv_expand .github/workflows/macos-installer.yml | sed 's#^#macos-installer / #' ;;
    bundle | installer) sv_expand ".github/workflows/$1.yml" | sed "s#^#$1 / #" ;;
  esac | grep -vE ' / (reuse|[a-z0-9-]+ verdict)$'
}
SR_SUITES="runtime go bundle installer macos_installer e2e"
SR_ALL="gate;macos / darwin unit tests (macos-15 arm64);$(for s in $SR_SUITES; do sr_names "$s"; done | paste -sd';')"
SR_VERDICTS="runtime-full / runtime-e2e verdict;go-full / go verdict;bundle / bundle verdict;installer / installer verdict;macos-installer / macos-installer verdict;e2e / e2e verdict"
# sr_run [job conclusion]: the queue's run with everything green but that job,
# and its suite's verdict as it then ends.
sr_run() {
  local job="${1:-}" c="${2:-}" v
  cr_jobs 101 "$SR_ALL;$SR_VERDICTS" "$SR_ALL;$SR_VERDICTS"
  [ -n "$job" ] || return 0
  cr_conclude "$job" "$c"
  [[ "$job" == *" / "* ]] || return 0
  v="$(tr ';' '\n' <<<"$SR_VERDICTS" | grep "^${job%% / *} / ")"
  if [ "$c" = cancelled ]; then cr_conclude "$v" skipped; else cr_conclude "$v" failure; fi
}
sr_candidate() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash "$CR_SCRIPT" --candidate "$1" "$CR_SHA" 2>/dev/null | grep -x 'proven=true' >/dev/null; }
sr_refused() { # suite, job, how it ended
  sr_run "$2" "$3"
  unproven "$1" || { echo "$1 reused on main with \"$2\" $3" >&2; return 1; }
  ! sr_candidate "$1" || { echo "a candidate takes $1 with \"$2\" $3" >&2; return 1; }
}
sr_every() { # suite: its first job every way, each of the others one way in turn
  local jobs j c i=0 ways=(failure cancelled timed_out skipped)
  mapfile -t jobs < <(sr_names "$1")
  [ "${#jobs[@]}" -ge 3 ] || { echo "$1: only ${#jobs[@]} jobs read" >&2; return 1; }
  for c in "${ways[@]}"; do sr_refused "$1" "${jobs[0]}" "$c" || return 1; done
  for j in "${jobs[@]:1}"; do sr_refused "$1" "$j" "${ways[i++ % 4]}" || return 1; done
}
cr_base
CR_SCRIPT=scripts/ci-reuse.sh
sr_run
for s in $SR_SUITES; do
  check "suite results: $s green in the queue is taken, by main and by a candidate" eval 'proven "$s" && sr_candidate "$s"'
done
for s in $SR_SUITES; do
  check "suite results: $s with any job failed, cancelled, timed out or skipped is taken by neither" sr_every "$s"
done
cr_base
