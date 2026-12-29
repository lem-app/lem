#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Who a pass on retry is left to: one issue a test (scripts/flake-issues.sh,
# flake-issues.yml).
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
case "$method $url" in
  GET*/actions/workflows/gate.yml/runs*) find art -mindepth 1 -maxdepth 1 -type d -printf "%f\n" | jq -R '{id: tonumber, run_attempt: 1, event: "merge_group", status: "completed"}' | jq -s '{workflow_runs: .}' ;;
  GET*/actions/workflows/*/runs*) echo '{"workflow_runs": []}' ;;
  GET*/actions/runs/*/artifacts*) id="${url#*/runs/}"; ls "art/${id%%/*}" | jq -R '{name: ., expired: false}' | jq -s '{artifacts: .}' ;;
  "GET repos/o/r/labels/"*) grep -qxF "${url##*/}" labels || { echo "gh: HTTP 404" >&2; exit 1; }; echo '{}' ;;
  "POST repos/o/r/labels") field name >>labels; echo '{}' ;;
  GET*/issues\?*) cat issues.json ;;
  # GitHub trims a title, and takes no empty one.
  POST*/issues) t="$(field title | sed 's/^ *//; s/ *$//')"; [ -n "$t" ] || { echo "gh: HTTP 422" >&2; exit 1; }; jq --arg t "$t" --arg b "$(field body)" --argjson l "$(labels)" \
    '. + [{number: (length + 1), title: $t, body: $b, state: "open", labels: ($l | map({name: .})), html_url: "https://github.com/o/r/issues/\(length + 1)"}]' issues.json >i2 && mv i2 issues.json; echo '{}' ;;
  PATCH*/issues/*) jq --argjson n "${url##*/}" --arg s "$(field state)" --arg b "$(field body)" 'map(if .number == $n then .state = $s | .body = $b else . end)' issues.json >i2 && mv i2 issues.json; echo '{}' ;;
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
check "flake issues: ... which says that it failed first" eval 'jq -r ".[0].body" "$FI/issues.json" | grep "failed and then passed on its one retry" >/dev/null'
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
fi_reset
fi_rec 38 runtime-webkit-0-1 webkit 'trust.spec.ts › a'
fi_run
jq 'map(.state = "closed")' "$FI/issues.json" >"$FI/before" && cp "$FI/before" "$FI/issues.json"
for t in a b; do
  fi_rec 39 "runtime-webkit-$t-1" webkit "trust.spec.ts › $t" 'never committed'
  f="$FI/art/39/retried-tests-runtime-webkit-$t-1/x/retried.json"
  jq 'map(.passed_on_retry = 0 | .failures = 0)' "$f" >"$FI/again" && mv "$FI/again" "$f"
done
check "flake issues: a navigation asked for again in a test that passed opens no issue and reopens none" \
  eval 'fi_is length 1 && fi_run && cmp -s "$FI/before" "$FI/issues.json"'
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
fi_rec 35 gate-go-1 go "$(printf 'x%.0s' {1..239}) y"
check "flake issues: one cut at a space is found again" eval 'fi_run && fi_rec 36 gate-go-1 go "$(printf "x%.0s" {1..239}) y" && fi_run && fi_is length 1'
fi_reset
fi_rec 37 gate-go-1 go '@@'
fi_rec 37 gate-go-2 go 'internal/x › TestZ'
check "flake issues: a name with nothing left is told and red, and the others have their issues" \
  eval '! fi_run && fi_is "map(.title)" "[\"internal/x › TestZ\"]" && grep "no issue for a record.*runs/37 " "$FI/out" >/dev/null'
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
  [ "$(sed -n '/^    workflows:$/,/^    [a-z]/p' "$f" | sed -n 's/^      - //p' | paste -sd,)" = "Bundle,E2E,Flake watch,Full,Gate,Go,Installer,Runtime E2E" ] || return 1
  b="$(sed -n '/^    permissions:$/,/^    [a-z]/p' "$f" | grep '^      ' | sort | tr -d ' ' | paste -sd,)"
  [ "$b" = "actions:read,contents:read,issues:write" ] && [ "$(grep -c 'permissions:' "$f")" = 2 ] || return 1
  grep -qxF "      github.event.workflow_run.head_repository.full_name == github.repository && (github.event.workflow_run.event == 'merge_group' ||" "$f" &&
    grep -qxF "      github.event.workflow_run.head_branch == 'main' && contains(fromJSON('[\"push\", \"schedule\", \"workflow_dispatch\"]'), github.event.workflow_run.event))" "$f" || return 1
  grep -qxF '          ref: ${{ github.sha }}' "$f" && [ "$(grep -A2 'concurrency:' "$f" | paste -sd,)" = "    concurrency:,      group: flake-issues,      cancel-in-progress: false" ] &&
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
check "flake issues guard: a skipped run in the place of a waiting one fails" fi_wplant 's/^    concurrency:/concurrency:/; s/^      group:/  group:/; s/^      cancel-in/  cancel-in/'

rm -rf "$FI"
