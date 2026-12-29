#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# One run of full.yml stands for the full tier on its own commit, for a
# release (scripts/ci-full-green.sh) and on the hosts (deploy/bin/lem-green).
# Each false evidence is planted and refused by both, then the control that
# refuses it is taken out and the same evidence passes.
FR=/tmp/full-run
FRF="$FR/fix"
mkdir -p "$FR/bin"
cp -r scripts/lib "$FR/"
cat >"$FR/bin/gh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = api ] || exit 1
f="$FRF/$(printf '%s' "${!#}" | tr '/?&=' '____')"
[ -f "$f" ] && exec cat "$f"
echo "gh: Not Found (HTTP 404): ${!#}" >&2
exit 1
EOF
chmod +x "$FR/bin/gh"
export FRF CI_TABLE=scripts/ci-table.txt
FR_S=b111111111111111111111111111111111111111
FR_O=b222222222222222222222222222222222222222
frx() { cat >"$FRF/$(printf '%s' "$1" | tr '/?&=' '____')"; }
FR_JOBS="$FR/jobs.tsv" FR_RUNS="$FR/runs.tsv"
# RUNS: path, id, status, conclusion, created_at, event, head_sha, attempt, branch.
fr_run() { # [key=value...]: one more run of full.yml, green on S unless said otherwise
  local id=700 status=completed concl=success at=2026-12-20T10:00:00Z event=push sha="$FR_S" attempt=1 branch=main path=full.yml "$@"
  printf '%s\t' ".github/workflows/$path" "$id" "$status" "$concl" "$at" "$event" "$sha" "$attempt" >>"$FR_RUNS"
  echo "$branch" >>"$FR_RUNS"
}
fr_base() {
  local j s
  rm -rf "$FRF" && mkdir -p "$FRF"
  : >"$FR_RUNS"
  bash scripts/ci-full-green.sh --full-want | awk -v OFS='\t' '{print 700, $0, "success", 9000 + NR}' >"$FR_JOBS"
  for s in 'go / go verdict' 'e2e / e2e verdict' 'macos-installer / macos-installer verdict'; do printf '700\t%s\tskipped\t9100\n' "$s" >>"$FR_JOBS"; done
  echo '{"status":"behind"}' | frx "repos/lem-app/lem/compare/main...$FR_S"
}
fr_job() { # NAME CONCLUSION (- drops it)
  awk -F'\t' -v OFS='\t' -v j="$1" -v c="$2" '$2 != j {print; next} c != "-" {$3 = c; print}' "$FR_JOBS" >"$FR_JOBS.x" && mv "$FR_JOBS.x" "$FR_JOBS"
}
fr_old_rule() { # every workflow of the older rule green on S
  local wf jobs id=800 j
  while IFS='|' read -r wf _ jobs; do
    id=$((id + 1))
    fr_run path="$wf" id="$id"
    printf '%s\t%s\tsuccess\t%s\n' "$id" "$jobs" "$((id + 9000))" >>"$FR_JOBS"
  done < <(bash scripts/ci-full-green.sh --want)
}
fr_release() { # [tag]
  local id f
  jq -R -s '{workflow_runs: [split("\n")[] | select(. != "") | split("\t") | {path: .[0], id: (.[1] | tonumber), status: .[2],
    conclusion: (if .[3] == "" then null else .[3] end), created_at: .[4], event: .[5], head_sha: .[6], run_attempt: (.[7] | tonumber), head_branch: .[8]}]}' \
    "$FR_RUNS" | frx "repos/lem-app/lem/actions/runs?head_sha=$FR_S&per_page=100"
  for id in $(cut -f2 "$FR_RUNS"); do
    [ ! -e "$FR/unreadable" ] || continue
    for f in all latest; do
      awk -F'\t' -v id="$id" '$1 == id' "$FR_JOBS" | jq -R -s '{jobs: [split("\n")[] | select(. != "") | split("\t") | {name: .[1], conclusion: .[2]}]}' |
        frx "repos/lem-app/lem/actions/runs/$id/jobs?filter=$f&per_page=50"
    done
  done
  PATH="$FR/bin:$PATH" REPO=lem-app/lem REUSE=/bin/false bash "${FR_FG:-scripts/ci-full-green.sh}" "$FR_S" "${1:-v0.9.0}" >"$FR/out" 2>&1
}
fr_host() { bash "${FR_LG:-deploy/bin/lem-green}" judge "$FR_S" "$FR_RUNS" "$FR_JOBS" >"$FR/out" 2>&1; }
fr_mutant() { # FILE SED: a copy of FILE with a control taken out
  sed -E "$2" "$1" >"$FR/mutant.sh"
  ! cmp -s "$1" "$FR/mutant.sh" || { echo "the control is not where this test looks for it: $2" >&2; return 1; }
}
fr_release_without() { fr_mutant scripts/ci-full-green.sh "$1" && FR_FG="$FR/mutant.sh" fr_release; }
fr_host_without() { fr_mutant deploy/bin/lem-green "$1" && FR_LG="$FR/mutant.sh" fr_host; }
fr_refused() { # NAME, sed for the release check, sed for the hosts' (- where that rule is not theirs)
  check "full run: $1: no release" not fr_release
  check "full run: $1: ... nor a candidate" not fr_release v0.9.0-rc.1
  check "full run: ... and with that control taken out it would pass" fr_release_without "$2"
  if [ "$3" = - ]; then return; fi
  check "full run: $1: no host takes it" not fr_host
  check "full run: ... and with that control taken out one would" fr_host_without "$3"
}

FR_NO_RG='s/^  \[ -z "\$bad" \] \|\| no .*$/  :/'
FR_NO_HG='s/^  \[ -z "\$bad" \] \|\| \{ .*$/  :/'
fr_base
fr_run
check "full run: green on the commit, every job of it: a release" fr_release
check "full run: ... a candidate" fr_release v0.9.0-rc.1
check "full run: ... and a host's" fr_host
for ev in schedule workflow_dispatch; do
  fr_base
  fr_run event="$ev"
  check "full run: main's by $ev: a release" fr_release
  check "full run: main's by $ev: a host's" fr_host
done

fr_base
fr_run
fr_job 'e2e / e2e (samesite:1/3)' -
fr_refused "one lane missing" "$FR_NO_RG" -
fr_base
fr_run
sed -i '/\tmacos \/ /d' "$FR_JOBS"
fr_refused "a suite missing whole" "$FR_NO_RG" 's/^      \{ echo .*has no green job of .*$/      :/'
fr_base
fr_run
fr_job 'full verdict' -
fr_refused "its verdict missing" "$FR_NO_RG" 's/^  \[ "\$\(lem_green_latest "full verdict".*$/  :/'
for c in skipped failure cancelled neutral ''; do
  fr_base
  fr_run
  fr_job 'go / go -race (engine, installer)' "$c"
  fr_refused "one job ended '${c}'" "$FR_NO_RG" "$FR_NO_HG"
done
fr_base
fr_run
printf '700\te2e / e2e (${{ matrix.lanes }})\tskipped\t9200\n700\tgo / reuse\tskipped\t9201\n' >>"$FR_JOBS"
FR_ANY_SKIP='s/\$2 == "skipped" && .* \{next\}/$2 == "skipped" {next}/'
fr_refused "a matrix skipped whole and a result taken from elsewhere, beside its jobs" "$FR_ANY_SKIP" "$FR_ANY_SKIP"
FR_NO_RC='s/^  \[ "\$concl" = success \] \|\| no .*$/  :/'
FR_NO_HC='s/^  \[ "\$concl" = success \] \|\| \{ .*$/  :/'
for c in cancelled failure timed_out; do
  fr_base
  fr_run concl="$c"
  fr_refused "a run that ended $c" "$FR_NO_RC" "$FR_NO_HC"
done
fr_base
fr_run attempt=2
fr_refused "green on a retry" 's/^  \[ "\$attempt" = 1 \] \|\| no .*$/  :/' 's/^  \[ "\$attempt" = 1 \] \|\| \{ .*$/  :/'
fr_base
fr_run sha="$FR_O"
fr_refused "a green run of another commit" 's/ && \$7 == s && / \&\& /' 's/ && \$7 == sha && \$9/ \&\& $9/'
fr_base
fr_run branch=fix/x event=workflow_dispatch
fr_refused "a green run of this commit on a branch" 's/ && \$9 == "main"//' 's/ && \$9 == "main"//'
fr_base
fr_run event=pull_request
fr_refused "a pull request's run" 's/^  \| select\(\.event == "push" .*$/  | ./' \
  '/^lem_green_full_run\(\)/,/^\}/{s/\(\$6 == "push" .*\) \{print/1 {print/;s/ && \$9 == "main" &&$/ \&\& $9 == "main" \&\&/}'
fr_base
fr_run
fr_run id=701 concl=failure at=2026-12-20T12:00:00Z event=schedule
fr_refused "a newer red run behind the green one" 's/-k5,5r -k2,2nr/-k5,5 -k2,2n/' 's/-k1,1r -k2,2nr/-k1,1 -k2,2n/'
fr_base
fr_run status=in_progress concl=
check "full run: still going: no release" not fr_release
check "full run: still going: no host takes it" not fr_host

# The older rule is asked only where there is no run of full.yml.
fr_base
fr_old_rule
check "full run: none, every workflow of the older rule green: a release, as before" fr_release
check "full run: ... and a host's, as before" fr_host
fr_run concl=failure
fr_refused "a red one beside the older rule's green runs" 's/^if \[ -n "\$full" \]; then$/if false; then/' 's/^  \[ "\$rc" = 3 \] \|\| return .*$/  rc=0/'
fr_base
fr_run
touch "$FR/unreadable"
check "full run: its jobs unreadable: no release" not fr_release
rm -f "$FR/unreadable"
check "full run: its jobs unreadable on a host: a failed fetch, not a verdict" \
  bash -c '. deploy/bin/lem-green; lem_green_full "$1" "$2" false >/dev/null 2>&1; [ $? = 2 ]' _ "$FR_S" "$FR_RUNS"
fr_suites_match() { diff <(bash deploy/bin/lem-green full-want | sort) <(bash scripts/ci-full-green.sh --full-want | sed -n 's# / .*##p' | sort -u) >/dev/null; }
check "full run: the hosts' suites are the release check's" fr_suites_match

# A change to security code reaches a release and production only with its own
# security suites green on that commit: each of their jobs, taken away or red.
mapfile -t FR_SECURITY < <(
  suites=" $(awk '$1 == "class" && $3 == "security" {gsub(",", " ", $4); print $4}' "$CI_TABLE" | paste -sd' ') "
  awk '$1 == "job" && $2 != "pull" {s = $3; sub(/^job +[a-z]+ +[^ ]+ +/, ""); print s "\t" $0}' "$CI_TABLE" |
    while IFS=$'\t' read -r s j; do [[ "$suites" != *" $s "* ]] || echo "$j"; done
)
fr_security() { # the jobs, one after another: those let by
  local j
  [ "${#FR_SECURITY[@]}" -ge 30 ] || { echo "only ${#FR_SECURITY[@]} jobs of security suites" >&2; return 1; }
  for j in "${FR_SECURITY[@]}"; do
    fr_base; fr_run; fr_job "$j" -
    ! fr_release && grep -qF "$j" "$FR/out" || { echo "released without $j" >&2; return 1; }
    fr_base; fr_run; fr_job "$j" failure
    ! fr_host || { echo "a host takes a red $j" >&2; return 1; }
  done
}
check "full run: each job of every security class's suites: no release without it, no host takes it red" fr_security

# full.yml's own last job asks the same of its run (--run), of the calls alone:
# a matrix with a shard taken out leaves its call green.
fr_own() {
  FULL_GREEN_WAIT=0 PATH="$FR/bin:$PATH" REPO=lem-app/lem bash "${FR_FG:-scripts/ci-full-green.sh}" --run 700 >"$FR/out" 2>&1
}
fr_own_jobs() { # every job but the verdict, which is still running; then NAME CONCLUSION as fr_job takes them
  fr_base; fr_run; fr_job 'full verdict' ''
  [ $# = 0 ] || fr_job "$@"
  fr_release >/dev/null 2>&1 || true
}
fr_own_jobs
check "full verdict: every job of the table there and green: green" fr_own
for c in - skipped failure cancelled; do
  fr_own_jobs 'e2e / e2e (samesite:1/3)' "$c"
  check "full verdict: a job of the table '$c' (-: not there): red" not fr_own
  check "full verdict: ... and named" grep -qF 'e2e / e2e (samesite:1/3)' "$FR/out"
  check "full verdict plant: ... and green without the control" eval "fr_mutant scripts/ci-full-green.sh 's/^    \\[ -n \"\\\$bad\" \\] \\|\\| (.*)/    \\1/' && FR_FG=\$FR/mutant.sh fr_own"
done
fr_own_jobs; rm -f "$FRF"/*jobs*
check "full verdict: its jobs unreadable: red" not fr_own
unset CI_TABLE
rm -rf "$FR"
