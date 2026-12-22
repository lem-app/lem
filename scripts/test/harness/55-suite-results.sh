#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 16-
# needs: 29-
# Sourced by scripts/test/harness-test.sh; not run alone. It reads what
# sections 16 (ci-reuse.sh against a made-up GitHub) and 29 (sv_expand)
# define: scripts/harness-test.sh 16- 29- 55-

# Every way a job of a suite can end badly in the queue's run, for every
# suite: ci-reuse.sh, which main's reuse, a release candidate's check and
# staging's proof all go through, takes none of them. The names come from
# the workflows, never from ci-reuse.sh.
SR_CANDIDATE_E2E='^e2e / e2e \((firefox|webkit):'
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
  [ "${#jobs[@]}" -ge 3 ] || { echo "$1: only ${#jobs[@]} jobs read" >&2; return 1; }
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

# A shard in the workflow and not in ci-reuse.sh, or the reverse, would let a
# run without it pass: the two lists are the same, for each suite.
sr_lists_ok() { # ci-reuse.sh, the workflows' directory
  local s got want
  for s in $SR_SUITES; do
    want="$(cd "$2/../.." && sr_names "$s" | sort)"
    ! grep -q UNREADABLE <<<"$want" || { echo "$s: a matrix that cannot be read" >&2; return 1; }
    got="$(sv_reuse_jobs "$1" "$s" | sort)"
    [ -n "$got" ] && [ "$got" = "$want" ] || { echo "$s: ci-reuse.sh's jobs are not the workflow's" >&2; return 1; }
    got="$(CANDIDATE=1 sv_reuse_jobs "$1" "$s" | sort)"
    [ "$s" != e2e ] || want="$(grep -vE "$SR_CANDIDATE_E2E" <<<"$want")"
    [ "$got" = "$want" ] || { echo "$s: a candidate's jobs are not the workflow's" >&2; return 1; }
  done
}
check "suite results: ci-reuse.sh names every job and shard of every suite, and no other" sr_lists_ok scripts/ci-reuse.sh .github/workflows
SRD=/tmp/sr
srplant() { # workflow file, sed script: the lists disagree once the workflow alone changes
  rm -rf "$SRD" && mkdir -p "$SRD/.github" && cp -r .github/workflows "$SRD/.github/workflows" && sed -i "$2" "$SRD/.github/workflows/$1"
  ! cmp -s ".github/workflows/$1" "$SRD/.github/workflows/$1" && ! sr_lists_ok scripts/ci-reuse.sh "$SRD/.github/workflows" 2>/dev/null
}
check "suite results guard: a bundle part added to its matrix alone fails" srplant bundle.yml 's/^        part: \[1, 2, 3, 4, 5\]$/        part: [1, 2, 3, 4, 5, 6]/'
check "suite results guard: an installer distro dropped from its matrix alone fails" srplant installer.yml 's/^        distro: \[debian12, ubuntu2204, alma9\]$/        distro: [debian12, alma9]/'
check "suite results guard: a WebKit shard dropped from its matrix alone fails" srplant runtime-e2e.yml '/^          - "webkit 6\/6"$/d'
check "suite results guard: an e2e lane dropped from its matrix alone fails" srplant e2e.yml '/^          - "cut"$/d'
check "suite results guard: a job of go.yml renamed alone fails" srplant go.yml 's/^    name: go (harness tests)$/    name: go (harness)/'
srmutant() { # sed script: the lists disagree once ci-reuse.sh alone changes
  sed "$1" scripts/ci-reuse.sh >/tmp/sr-reuse.sh && ! cmp -s scripts/ci-reuse.sh /tmp/sr-reuse.sh && ! sr_lists_ok /tmp/sr-reuse.sh .github/workflows 2>/dev/null
}
check "suite results guard: a Firefox shard left out of ci-reuse.sh fails" srmutant "s/(firefox %s\\/4)\\\\n' 1 2 3 4 ;;/(firefox %s\\/4)\\\\n' 1 2 3 ;;/"
check "suite results guard: a lane every plan runs left out of a candidate's e2e fails" srmutant "s/ 'samesite:3\\/3' 'cut'\$/ 'samesite:3\\/3'/"
cr_base
