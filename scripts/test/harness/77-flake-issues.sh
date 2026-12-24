#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Who a pass on retry is left to: one issue a test (scripts/flake-issues.sh,
# flake-issues.yml), and which failed runs may be queued once more
# (scripts/ci-failed-why.sh).
FI=/tmp/fi
rm -rf "$FI" && mkdir -p "$FI/bin" "$FI/art"

# --- scripts/flake-issues.sh, against a GitHub that keeps its issues in a file.
cat >"$FI/bin/gh" <<'EOF2'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>/tmp/fi/calls
cd /tmp/fi
if [ "$1 $2" = "run download" ]; then
  while [ $# -gt 0 ]; do case "$1" in download) id="$2" ;; --name) name="$2" ;; --dir) dir="$2" ;; esac; shift; done
  mkdir -p "$dir" && cp -r "art/$id/$name/." "$dir"
  exit
fi
[ "$1" = api ]
shift
method=GET url="" q=. args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --paginate) ;;
    -X) method="$2"; shift ;;
    --jq) q="$2"; shift ;;
    -f) args+=("$2"); shift ;;
    -F) f="${2#*=@}"; args+=("${2%%=*}=$(cat "$f")"); shift ;;
    *) url="$1" ;;
  esac
  shift
done
field() { local a; for a in "${args[@]}"; do [ "${a%%=*}" != "$1" ] || printf '%s\n' "${a#*=}"; done; }
labels() { field 'labels[]' | jq -R . | jq -sc .; }
[ ! -e down ] || [[ "$method $url" != $(cat down) ]] || { echo "gh: HTTP 502" >&2; exit 1; }
if [[ "$url" == */actions/jobs/*/logs ]]; then
  id="${url#*/jobs/}"
  cat "log/${id%%/*}" 2>/dev/null || { echo "gh: HTTP ${NOLOG:-404}" >&2; exit 1; }
  exit
fi
case "$method $url" in
  GET*/actions/workflows/gate.yml/runs*) find art -mindepth 1 -maxdepth 1 -type d -printf "%f\n" | jq -R '{id: tonumber, run_attempt: 1, event: "merge_group", status: "completed"}' | jq -s '{workflow_runs: .}' ;;
  GET*/actions/workflows/*/runs*) echo '{"workflow_runs": []}' ;;
  GET*/actions/runs/*/artifacts*) id="${url#*/runs/}"; ls "art/${id%%/*}" | jq -R '{name: ., expired: false}' | jq -s '{artifacts: .}' ;;
  "GET repos/o/r/labels/"*) grep -qxF "${url##*/}" labels || { echo "gh: HTTP 404" >&2; exit 1; }; echo '{}' ;;
  "POST repos/o/r/labels") field name >>labels; echo '{}' ;;
  GET*/issues\?*) cat issues.json ;;
  POST*/issues) jq --arg t "$(field title)" --arg b "$(field body)" --argjson l "$(labels)" \
    '. + [{number: (length + 1), title: $t, body: $b, state: "open", labels: ($l | map({name: .})), html_url: "https://github.com/o/r/issues/\(length + 1)"}]' issues.json >i2 && mv i2 issues.json; echo '{}' ;;
  PATCH*/issues/*) jq --argjson n "${url##*/}" --arg s "$(field state)" --arg b "$(field body)" 'map(if .number == $n then .state = $s | .body = $b else . end)' issues.json >i2 && mv i2 issues.json; echo '{}' ;;
  GET*/actions/runs/*/jobs*) cat jobs.json ;;
  GET*/check-runs/*/annotations*) id="${url#*/check-runs/}"; cat "said/${id%%/*}" ;;
  *) echo "fake gh: $method $url" >&2; exit 9 ;;
esac | jq -rc "$q"
EOF2
chmod +x "$FI/bin/gh"
fi_reset() { rm -rf "$FI"/{art,down,labels,calls}; mkdir -p "$FI/art"; echo '[]' >"$FI/issues.json"; : >"$FI/labels"; }
fi_rec() { # RUN ARTIFACT ENGINE TEST [FIRST-ERROR]
  mkdir -p "$FI/art/$1/retried-tests-$2/x"
  jq -n --arg e "$3" --arg t "$4" --arg f "${5:-boom}" '[{test: $t, engine: $e, runs: 1, passed_on_retry: 1, failed: 0, failures: 1, first_error: $f}]' >"$FI/art/$1/retried-tests-$2/x/retried.json"
}
fi_run() { PATH="$FI/bin:$PATH" REPO=o/r bash scripts/flake-issues.sh >"$FI/out" 2>&1; }
fi_is() { [ "$(jq -c "$1" "$FI/issues.json")" = "$2" ] || { jq -c "$1" "$FI/issues.json" >&2; return 1; }; }
FI_AT=https://github.com/o/r/actions/runs

fi_reset
check "flake issues: no record, no issue" eval 'fi_run && fi_is length 0'
fi_rec 11 gate-go-1 go 'internal/x › TestA'
fi_rec 12 runtime-chromium-0-1 chromium 'typing.spec.ts › a key'
fi_rec 12 runtime-webkit-0-1 webkit 'typing.spec.ts › a key'
check "flake issues: one issue a test, over its engines, titled by its name, open, assigned to no one" \
  eval 'fi_run && fi_is "map([.title, .state, (.labels | map(.name))])" "[[\"internal/x › TestA\",\"open\",[\"flake\"]],[\"typing.spec.ts › a key\",\"open\",[\"flake\"]]]" && ! grep -q assignee "$FI/calls"'
check "flake issues: ... with each time's run and record" eval 'jq -r ".[1].body" "$FI/issues.json" | grep -c "^- $FI_AT/12 (" | grep -x 2 >/dev/null'
check "flake issues: ... the label made if it is not there" test "$(cat "$FI/labels")" = flake
cp "$FI/issues.json" "$FI/before"
check "flake issues: the same records again change nothing" eval 'fi_run && cmp -s "$FI/before" "$FI/issues.json"'
fi_rec 13 gate-go-1 go 'internal/x › TestA' 'again'
check "flake issues: the next time joins the same issue, the newest first" \
  eval 'fi_run && fi_is length 2 && [ "$(jq -r ".[0].body" "$FI/issues.json" | grep -o "runs/[0-9]*" | paste -sd,)" = runs/13,runs/11 ] && jq -r ".[0].body" "$FI/issues.json" | grep -x again >/dev/null'
jq 'map(.state = "closed")' "$FI/issues.json" >"$FI/i3" && mv "$FI/i3" "$FI/issues.json"
check "flake issues: a closed one stays closed over what it already told" eval 'fi_run && fi_is "map(.state)" "[\"closed\",\"closed\"]"'
fi_rec 14 gate-go-1 go 'internal/x › TestA'
check "flake issues: ... and the next time opens it again" eval 'fi_run && fi_is "map(.state)" "[\"open\",\"closed\"]"'
fi_reset
fi_rec 31 gate-go-1 go 'internal/x › TestA`@someone' $'a\n```\n@someone $(touch /tmp/fi/pwned)'
check "flake issues: a record cannot leave its code block, nor run" \
  eval 'fi_run && [ "$(jq -r ".[0].body" "$FI/issues.json" | grep -c "\`\`\`")" = 2 ] && fi_is ".[0].title" "\"internal/x › TestAsomeone\"" && [ ! -e "$FI/pwned" ]'
fi_reset
fi_rec 34 gate-go-1 '@octocat [click](https://evil.example) <img src=x>' $'internal/x › TestB\n@octocat'
fi_rec 34 gate-harness-1 go $'-x "q\' $(touch /tmp/fi/pwned) `id`\n@octocat'
check "flake issues: no name or engine of a record mentions anyone, or draws a link or a picture" \
  eval 'fi_run && fi_is length 2 && ! jq -r ".[] | .title, .body" "$FI/issues.json" | grep -E "@|\]\(|<img" >/dev/null && [ ! -e "$FI/pwned" ]'
fi_many() { # RUN COUNT: that many tests in its one record
  mkdir -p "$FI/art/$1/retried-tests-e2e-0-1"
  jq -n --argjson n "$2" --arg r "$1" '[range($n) | {test: "a.spec.ts › \($r) \(.)", engine: "webkit", runs: 1, passed_on_retry: 1, failed: 0, failures: 1, first_error: "net"}]' >"$FI/art/$1/retried-tests-e2e-0-1/retried.json"
}
fi_reset
fi_many 51 10
check "flake issues: ten new at once are ten issues" eval 'fi_run && fi_is length 10'
fi_reset
fi_rec 50 gate-go-1 go 'internal/x › TestA'
fi_run
fi_many 51 70
fi_rec 51 gate-go-1 go 'internal/x › TestA'
FI_MANY='Many tests passed only on their retry at once'
check "flake issues: past ten they are one issue, and a test that has its own is told there" \
  eval 'fi_run && fi_is "map(.title)" "[\"internal/x › TestA\",\"$FI_MANY\"]" && jq -r ".[0].body" "$FI/issues.json" | grep "runs/51 " >/dev/null'
check "flake issues: ... of a length GitHub takes, that names sixty and counts the rest" \
  eval 'fi_is ".[1].body | length < 65536" true && [ "$(jq -r ".[1].body" "$FI/issues.json" | grep -c "^- \`")" = 60 ] && jq -r ".[1].body" "$FI/issues.json" | grep -x -- "- and 10 more, in the records" >/dev/null'
cp "$FI/issues.json" "$FI/before"
check "flake issues: ... and the same records again change nothing" eval 'fi_run && cmp -s "$FI/before" "$FI/issues.json"'
jq 'map(.state = "closed")' "$FI/issues.json" >"$FI/i3" && mv "$FI/i3" "$FI/issues.json"
fi_many 52 11
check "flake issues: ... the next such run opens it again, with both" \
  eval 'fi_run && fi_is "map(.state)" "[\"closed\",\"open\"]" && [ "$(jq -r ".[1].body" "$FI/issues.json" | grep -o "runs/[0-9]*" | paste -sd,)" = runs/52,runs/51 ]'
fi_reset
fi_rec 32 gate-go-1 go "$(printf 'x%.0s' {1..300})"
check "flake issues: a name past GitHub's limit is cut, and found again" \
  eval 'fi_run && fi_rec 33 gate-go-1 go "$(printf "x%.0s" {1..300})" && fi_run && fi_is "[length, (.[0].title | length < 257)]" "[1,true]"'
fi_reset
for i in $(seq 1001 1130); do fi_rec "$i" gate-go-1 go 'internal/x › TestA'; done
check "flake issues: a body keeps the last hundred" eval 'fi_run && [ "$(jq -r ".[0].body" "$FI/issues.json" | grep -c "^- http")" = 100 ] && jq -r ".[0].body" "$FI/issues.json" | grep "runs/1130 " >/dev/null'
for d in 'GET*/issues[?]*' 'POST*/issues' 'GET*/artifacts*' 'GET*/gate.yml/runs*' 'POST*/labels'; do
  fi_reset
  fi_rec 41 gate-go-1 go 'internal/x › TestA'
  echo "$d" >"$FI/down"
  check "flake issues guard: GitHub failing at $d is red, not a record lost in silence" not fi_run
done
fi_reset
mkdir -p "$FI/art/42/retried-tests-gate-go-1" && echo '{' >"$FI/art/42/retried-tests-gate-go-1/retried.json"
check "flake issues guard: a record that cannot be read is red" not fi_run

# --- .github/workflows/flake-issues.yml
fi_wf_ok() {
  local f="$1" b
  [ "$(sed -n '/^on:$/,/^[a-z]/p' "$f" | grep -E '^  [a-z_]+:' | tr -d ' ')" = "workflow_run:" ] && grep -qx 'permissions: {}' "$f" || return 1
  [ "$(sed -n '/^    workflows:$/,/^    [a-z]/p' "$f" | sed -n 's/^      - //p' | paste -sd,)" = "Bundle,E2E,Flake watch,Gate,Go,Installer,Runtime E2E" ] || return 1
  b="$(sed -n '/^    permissions:$/,/^    [a-z]/p' "$f" | grep '^      ' | sort | tr -d ' ' | paste -sd,)"
  [ "$b" = "actions:read,contents:read,issues:write" ] && [ "$(grep -c 'permissions:' "$f")" = 2 ] || return 1
  grep -qxF "      github.event.workflow_run.head_repository.full_name == github.repository && (github.event.workflow_run.event == 'merge_group' ||" "$f" &&
    grep -qxF "      github.event.workflow_run.head_branch == 'main' && contains(fromJSON('[\"push\", \"schedule\", \"workflow_dispatch\"]'), github.event.workflow_run.event))" "$f" || return 1
  grep -qxF '          ref: ${{ github.sha }}' "$f" && grep -qx '  cancel-in-progress: false' "$f" &&
    [ "$(grep -v '^ *#' "$f" | grep -c 'workflow_run\.')" = 3 ] && ! grep -E 'pull_request|secrets\.' "$f" >/dev/null || return 1
  [ "$(grep -c '^ *uses: ' "$f")" = "$(grep -cE '^ *uses: [a-z0-9-]+/[a-z0-9-]+@[0-9a-f]{40} # v' "$f")" ]
}
FI_WF=.github/workflows/flake-issues.yml
check "flake issues: the job reads the queue's runs and main's, with issues to write and nothing else, by main's own script" fi_wf_ok "$FI_WF"
fi_wplant() { sed "$1" "$FI_WF" >"$FI/wf.yml" && ! cmp -s "$FI_WF" "$FI/wf.yml" && ! fi_wf_ok "$FI/wf.yml"; }
check "flake issues guard: a pull request's run counted fails" fi_wplant "s/ == 'merge_group' / == 'pull_request' /"
check "flake issues guard: a fork's run counted fails" fi_wplant 's/github.event.workflow_run.head_repository.full_name == github.repository/true/'
check "flake issues guard: contents: write fails" fi_wplant 's/^      contents: read/      contents: write/'
check "flake issues guard: the run's own commit checked out fails" fi_wplant 's/ref: ${{ github.sha }}/ref: ${{ github.event.workflow_run.head_sha }}/'
check "flake issues guard: a workflow left out fails" fi_wplant '/^      - Installer$/d'
check "flake issues guard: one cut short by the next fails" fi_wplant 's/cancel-in-progress: false/cancel-in-progress: true/'

# --- scripts/ci-failed-why.sh
fi_why() { PATH="$FI/bin:$PATH" REPO=o/r bash scripts/ci-failed-why.sh 5 >"$FI/out" 2>"$FI/err"; }
fi_job() { # ID NAME CONCLUSION ANNOTATION [LOG]: $FI_STEP is the step that ended it, $FI_END that step's end, $FI_TOOK the job's minutes
  jq --argjson i "$1" --arg n "$2" --arg c "$3" --arg s "${FI_STEP:-Run the tests}" --arg e "${FI_END:-$3}" --argjson t "${FI_TOOK:-31}" '.jobs += [{id: $i, name: $n, conclusion: $c, run_attempt: 1,
    started_at: (1767225600 | todate), completed_at: (1767225600 + $t * 60 | todate),
    steps: [{name: "Checkout", status: "completed", conclusion: "success"} | select($s != "Checkout"), ({name: $s} + if $e == "none" then {status: "in_progress", conclusion: null} else {status: "completed", conclusion: $e} end)]}]' "$FI/jobs.json" >"$FI/j2" && mv "$FI/j2" "$FI/jobs.json"
  jq -n --arg m "${4#*|}" --arg t "${4%%|*}" '[{annotation_level: "failure", title: $t, message: $m}]' >"$FI/said/$1"
  [ $# -lt 5 ] || printf '2026-01-01T00:00:00.0Z %s\n' "${@:5}" >"$FI/log/$1"
}
fi_jobs() { rm -rf "$FI"/{said,log,down}; mkdir -p "$FI"/{said,log}; echo '{"jobs": []}' >"$FI/jobs.json"; }
fi_class() { # WANT, then fi_job's: that job alone, and the gate that sums it up
  local want="$1"
  shift
  fi_jobs
  fi_job "$@"
  fi_job 9 gate failure '|Process completed with exit code 1.' 'x'
  if fi_why; then [ "$want" != change ]; else [ "$want" = change ]; fi && [ "$(jq -r .class "$FI/out")" = "$want" ]
}
FI_LIMIT='|The job has exceeded the maximum execution time of 30m0s'
FI_ART='|Failed to CreateArtifact: Unable to make request: ETIMEDOUT'
FI_LOST='|The hosted runner lost communication with the server. Anything in your workflow'
FI_GIT="|fatal: unable to access 'https://github.com/o/r/': Failed to connect to github.com port 443"
check "failed why: a job past its time limit" fi_class time-limit 1 'e2e / e2e (cut)' cancelled "$FI_LIMIT" '=== RUN TestHangs'
check "failed why: ... and that the change may be why" eval 'jq -r .cause "$FI/out" | grep "the change may be the cause" >/dev/null'
check "failed why: ... of which GitHub kept no log" fi_class time-limit 1 e2e cancelled "$FI_LIMIT"
check "failed why: ... where a test had failed: the change's" fi_class change 1 e2e cancelled "$FI_LIMIT" '--- FAIL: TestA (0.1s)'
check "failed why guard: a time limit in a failed job's own words is the change's" fi_class change 1 go failure "$FI_LIMIT" 'vet: x.go:1: bad'
check "failed why guard: ... or in a job stopped before it" eval '! FI_TOOK=12 fi_class time-limit 1 go cancelled "$FI_LIMIT" x'
check "failed why: a lost runner" eval 'FI_END=none fi_class infrastructure 1 go failure "$FI_LOST"'
check "failed why guard: ... of a job whose steps all ended is the change's words" fi_class change 1 go failure "$FI_LOST" x
check "failed why: the artifact service" eval 'FI_STEP="Upload logs" fi_class infrastructure 1 go failure "$FI_ART" "ok all"'
check "failed why guard: ... in the words of a step of ours is the change's" fi_class change 1 go failure "$FI_ART" x
check "failed why: ... that refused what it was sent: the change's" \
  eval 'FI_STEP="Upload logs" fi_class change 1 go failure "|Failed to CreateArtifact: (409) Conflict: an artifact with this name already exists" x'
check "failed why: a fetch from github.com" eval 'FI_STEP=Checkout fi_class infrastructure 1 go failure "$FI_GIT" x'
check "failed why guard: ... in the words of a step of ours is the change's" fi_class change 1 go failure "$FI_GIT" x
check "failed why guard: a build that says it failed on infrastructure is the change's" \
  fi_class change 1 images failure 'an image build failed on infrastructure|image registry' 'debian:nosuchtag: not found'
check "failed why: a test that failed is the change's" fi_class change 1 go failure '|Process completed with exit code 1.' 'FAIL a'
for l in 'FAIL a check' '    --- FAIL: TestA/x (0.1s)' '  ✘  3 [chromium] › a' 'harness-test: 2 failed' 'WARNING: DATA RACE' 'PASSED ONLY ON RETRY: [go] a'; do
  check "failed why guard: ... whatever else the job says: $l" eval 'FI_STEP="Upload logs" fi_class change 1 go failure "$FI_ART" x "$l"'
done
check "failed why guard: a log that cannot be read is no evidence" \
  eval '! NOLOG=502 FI_STEP="Upload logs" fi_class infrastructure 1 go failure "$FI_ART" && ! NOLOG=502 fi_class time-limit 1 go cancelled "$FI_LIMIT"'
fi_jobs
FI_STEP="Upload logs" fi_job 1 a failure "$FI_ART" x
fi_job 2 b failure '|Process completed with exit code 1.' 'FAIL a'
check "failed why guard: one of two that is the change's: not again" eval '! fi_why && [ "$(jq -r .class "$FI/out" | paste -sd,)" = infrastructure,change ]'
fi_jobs
FI_STEP="Upload logs" fi_job 1 a failure "$FI_ART" x
fi_job 2 b cancelled '|The operation was canceled.' x
check "failed why: a job stopped because another failed says nothing" eval 'fi_why && [ "$(wc -l <"$FI/out")" = 1 ]'
fi_jobs
check "failed why guard: a run with no failed job is not queued again" not fi_why
FI_STEP="Upload logs" fi_job 1 a failure "$FI_ART" x
echo 'GET*/annotations*' >"$FI/down"
check "failed why guard: GitHub failing is no evidence" not fi_why
rm -rf "$FI"
