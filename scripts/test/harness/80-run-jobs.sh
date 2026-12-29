#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 60-
# Sourced by scripts/test/harness-test.sh; not run alone.

# A run's job list is read by run_jobs (scripts/lib/gh-retry.sh) alone. The
# made-up GitHub is 60's, but answers 502 for a page of 100 jobs, as the real
# one does for a run of some 77; $QG/nojobs has it answer so for any page.
declare -F not >/dev/null || not() { ! "$@"; }
mkdir -p "$QG/bin3"
cat >"$QG/bin3/gh" <<'EOF2'
#!/usr/bin/env bash
case "$*" in
  "run view "*"--json jobs"* | *"/jobs?"*"per_page=100"*) echo "HTTP 502: Server Error" >&2; exit 1 ;;
  "api --paginate "*"/runs/1/jobs?filter=latest&per_page=50 "*)
    [ ! -f "$QG/nojobs" ] || { echo "HTTP 502: Server Error" >&2; exit 1; }
    jq -r "${!#}" "$QG/pages" ;;
  *) exec "$QG/bin/gh" "$@" ;;
esac
EOF2
chmod +x "$QG/bin3/gh"
rj_world() { # #7 needs suites, and its green Gate ran them: on the list's second page
  qg_world
  qg_set states.7 "MERGED none"
  qg_set files.7 web/dashboard/src/components/MachineView.tsx
  bash scripts/ci-paths.sh --jobs --files "$QG/files.7" >"$QG/needed"
  { seq -f 'job %g' 50 | rj_page; rj_page <"$QG/needed"; } >"$QG/pages"
}
rj_page() { jq -Rnc '{jobs: [inputs | {name: ., conclusion: "success"}]}'; }
rj_queue() { PATH="$QG/bin3:$PATH" REPO=o/r LEM_QUEUE_POLL=0 LEM_QUEUE_WAIT_MAX=60 timeout 20 bash scripts/queue.sh "7@$QG_A" >"$QG/out" 2>&1; }
rj_world
check "run jobs: a Gate whose jobs GitHub gives by 50 and not by 100 is queued" eval 'rj_queue && [ "$(qg_log)" = "7 MERGEABLE|7 queued a" ]'
rj_world; touch "$QG/nojobs"
check "run jobs: ... and not when GitHub gives none" eval '! rj_queue && ! grep -q queued "$QG/log" && qg_says "HTTP 502"'

rj_only() { # DIR: every job list there is read by run_jobs
  local got
  got="$(cd "$1" && grep -rnE '/jobs\?|/jobs["'"'"' ]|--json[ =][a-zA-Z,]*jobs' scripts .github/workflows --include='*.sh' --include='*.yml' --exclude-dir=test |
    grep -vE '^[^:]+:[0-9]+: *#|^scripts/lib/gh-retry\.sh:')" || return 0
  printf '%s\nGitHub answers 502 for 100 jobs of a wide run: read them with run_jobs (scripts/lib/gh-retry.sh)\n' "$got" >&2
  return 1
}
check "run jobs: no script reads a job list another way" rj_only .
RJ=/tmp/run-jobs
for l in 'gh api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=latest&per_page=100"' 'gh api "repos/$REPO/actions/runs/$id/jobs"' 'gh run view "$id" --json conclusion,jobs'; do
  rm -rf "$RJ" && mkdir -p "$RJ/scripts" "$RJ/.github/workflows" && echo "$l" >"$RJ/scripts/x.sh"
  check "run jobs guard: ... ${l%% \"*} would be found" not rj_only "$RJ"
done

rj_sparse() { # release-check.yml's own checkout holds what the scripts it runs source
  local tree=/tmp/run-jobs-sparse f
  rm -rf "$tree" && mkdir -p "$tree"
  for f in $(awk '/sparse-checkout: \|/ {on = 1; next} on && $1 !~ /^scripts\// {on = 0} on {print $1}' "$1"); do
    mkdir -p "$tree/${f%/*}" && cp "$f" "$tree/$f"
  done
  for f in $(cd "$tree" && grep -rhoE '/lib/[a-z-]+\.sh"$' scripts | tr -d '"' | sort -u); do
    [ -f "$tree/scripts$f" ] || { echo "$1: its sparse checkout lacks scripts$f" >&2; return 1; }
  done
}
for f in release-check publish-main; do
  check "run jobs: $f.yml checks out what its scripts source" rj_sparse ".github/workflows/$f.yml"
  sed '/scripts\/lib\/gh-retry.sh/d' ".github/workflows/$f.yml" >"$RJ/$f.yml"
  check "run jobs guard: ... and not without the line" not rj_sparse "$RJ/$f.yml"
done
