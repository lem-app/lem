#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# quarantine.json lists the flaky tests that still run and stop nobody. This
# holds what may be on it: never a test that guards security, never one that
# has not been seen to fail and pass on the same code, never one without an
# open issue and an end date. scripts/quarantine.sh add writes an entry.
#
#   scripts/check-quarantine.sh [BASE]             # against the merge base with origin/$GITHUB_BASE_REF, else origin/main
#   scripts/check-quarantine.sh --no-issue [BASE]  # all but the issue, before there is one
#   scripts/check-quarantine.sh --until ID         # the day a test that goes in today has to be out by
#
# What an entry says of its test is checked on every run. Its proof, its issue,
# the cap and the dates are read from GitHub and the clock only when a change
# adds or edits an entry, so that time passing turns no other change red.
#
# A test that comes untagged from a file off the may list is refused by its
# title. One renamed as it moves is a new test to this check: the review of its
# entry is what stands there. So does it for a hostile host (evil.test,
# evil.example) that is split over strings or built by a regular expression.

set -euo pipefail
shopt -s inherit_errexit
export LC_ALL=C.UTF-8

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/gh-retry.sh
. scripts/lib/gh-retry.sh

LIST=quarantine.json
MAY=scripts/quarantine-may.txt
YES="that waits for the maintainer's yes: the change takes the line out of $MAY as well, which an independent review reads first, and its pull request says where the yes was given"
SPECS=web/tests-runtime/tests/specs
SECTIONS=scripts/test/harness
CAP=10
DAYS=14
AGAIN_DAYS=7
PROOF_DAYS=14
REPO="${GITHUB_REPOSITORY:-lem-app/lem}"

issue_too=1 until_of=""
case "${1:-}" in
  --no-issue) issue_too=0; shift ;;
  --until) until_of="${2:?which test?}"; shift 2 ;;
esac
[ $# -le 1 ] && [[ "${1:-}" != -* ]] || { echo "usage: scripts/check-quarantine.sh [--no-issue] [BASE]" >&2; exit 2; }
base_ref="${1:-origin/${GITHUB_BASE_REF:-main}}"
base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" ||
  { echo "check-quarantine: no merge base with $base_ref (fetch it, with history: fetch-depth 0 in CI)" >&2; exit 2; }
today="$(date -u +%F)"
listed_at() { git show "$1:$LIST" 2>/dev/null | jq -e --arg id "$2" 'any(.[]; .id == $id)' >/dev/null 2>&1; } # COMMIT ID
lately() { # ID: on main's list in the last 30 days
  local c at
  while IFS= read -r c; do
    for at in "$c" "$c^"; do
      if listed_at "$at" "$1"; then return 0; fi
    done
  done < <(git log --full-history --since="$(date -u -d "$today - 30 days" +%F)T00:00:00Z" --format=%H "$base" -- "$LIST")
  return 1
}
left_at() { # ID: when it last left main's list, in seconds, or nothing
  local c
  while IFS= read -r c; do
    if listed_at "$c^" "$1" && ! listed_at "$c" "$1"; then git show -s --format=%ct "$c"; return; fi
  done < <(git log --first-parent --format=%H "$base" -- "$LIST")
}
if [ -n "$until_of" ]; then
  if lately "$until_of"; then DAYS="$AGAIN_DAYS"; fi
  date -u -d "$today + $DAYS days" +%F
  exit 0
fi
SCRATCH="$(mktemp -d)"
trap 'rm -rf -- "$SCRATCH"' EXIT

bad=0
no() {
  echo "quarantine: $*" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Quarantine::$*"
  bad=1
}
end() {
  [ "$bad" = 0 ] || exit 1
  echo "check-quarantine: $(jq length "$LIST") of at most $CAP tests in quarantine"
  exit 0
}
INSTEAD="Fix the test or its cause; to stop the bleeding now, revert the change that brought it"

[ -f "$LIST" ] || { no "$LIST is gone: nothing says which tests are quarantined. An empty list is []"; end; }
jq -e 'type == "array" and all(.[]; type == "object")' "$LIST" >/dev/null 2>&1 || { no "$LIST is not a JSON array of entries. scripts/quarantine.sh add writes one"; end; }
git show "$base:$LIST" >"$SCRATCH/base.json" 2>/dev/null || echo '[]' >"$SCRATCH/base.json"

# The tests and describes of a spec, a line each: test or describe, 1 where it
# or one around it is tagged @security, and the titles from the outermost in. A
# title built by code has no text to be found by. Then what stands in its code:
# host, 1 where a tag covers it, and the line; import, and the helper's path.
read -r -d '' SPEC_AWK <<'AWK' || true
/^[ \t]*$/ { next }
{
  match($0, /^ */); d = RLENGTH
  while (sp > 0 && ind[sp] >= d) sp--
  tag = 0
  if (match($0, /^ *(for \(.*\) )?test(\.describe)?(\.(only|skip|fixme|fail|slow|serial|parallel))?\(['"`]/)) {
    q = substr($0, RLENGTH, 1); rest = substr($0, RLENGTH + 1); title = ""; closed = 0
    for (i = 1; i <= length(rest) && !closed; i++) {
      c = substr(rest, i, 1)
      if (c == "\\") { i++; title = title substr(rest, i, 1) }
      else if (c == q) closed = 1
      else title = title c
    }
    after = substr(rest, i)
    if (closed && after ~ /^, /) {
      tag = index(after, ", { tag: '@security' }, ") == 1
      if (q == "`" && title ~ /\$\{/) title = "\001"
      sp++; ind[sp] = d
      path[sp] = (sp > 1 ? path[sp - 1] " › " : "") title
      sec[sp] = tag || (sp > 1 && sec[sp - 1])
      print ($0 ~ /test\.describe/ ? "describe" : "test") "\t" sec[sp] "\t" path[sp]
    }
  }
  code = $0
  if (within && code !~ /^[ \t]*[*]/) { if (index(code, "*/")) within = 0 }
  else while (within || sub(/^[ \t]*\/[*]/, "", code)) {
    end = index(code, "*/"); within = !end; code = end ? substr(code, end + 2) : ""
    if (within) break
  }
  if (code ~ /^[ \t]*\/\//) code = ""
  if (code ~ /['"`]@security['"`]/ && !tag) print "error\t0\t" NR ": @security counts only as test('title', { tag: '@security' }, ... or test.describe('title', { tag: '@security' }, ... on one line. Write it so"
  if (code ~ /evil\.(test|example)/) print "host\t" (sp > 0 && sec[sp]) + 0 "\t" NR
  while (match(code, /['"`][.][^'"`]*\/lib\/[^'"`]+['"`]/)) { print "import\t0\t" substr(code, RSTART + 1, RLENGTH - 2); code = substr(code, RSTART + RLENGTH) }
}
AWK
spec_tests() { awk "$SPEC_AWK"; }

# The tests under @security of a spec, and those the may list has under a file.
guards() { spec_tests | awk -F'\t' '$1 == "test" && $2 == 1 { gsub("\001", "<built by code>", $3); print $3 }' | sort; }
pinned() { awk -v file="$1" '/^  › / { if (on) print substr($0, length("  › ") + 1); next } { on = $0 == file }' | sort; }
may() { grep -qxF -- "$1" "$MAY"; }
may_on_main() { git show "$base:$MAY" 2>/dev/null | grep -xF -- "$1" >/dev/null; }
last_titles() { spec_tests | awk -F'\t' '$1 == "test" && $3 !~ /\001/ { n = split($3, t, " › "); print $2 "\t" t[n] }'; } # tagged, title
# The titles main has in the files off its may list, a line each, the file behind.
off_list() {
  local f
  git ls-tree --name-only "$base:$SPECS" | grep '[.]spec[.]ts$' | while IFS= read -r f; do
    may_on_main "$f" || git show "$base:$SPECS/$f" | last_titles | awk -F'\t' -v f="$f" '{ print $2 "\t" f }'
  done
}
moved_in() { # SPEC: its untagged titles that main does not have there, and has in a file off the may list
  git show "$base:$SPECS/$1" 2>/dev/null | last_titles >"$SCRATCH/before" || :
  [ -e "$SCRATCH/off" ] || off_list >"$SCRATCH/off"
  last_titles <"$SPECS/$1" | awk -F'\t' '
    FILENAME == ARGV[1] { off[$1] = $2; next }
    FILENAME == ARGV[2] { had[$2]; next }
    $1 == 0 && ($2 in off) && !($2 in had) { print $2 "\t" off[$2] }' "$SCRATCH/off" "$SCRATCH/before" -
}
while IFS= read -r m; do
  case "$m" in
    '' | '#'*) ;;
    *.spec.ts)
      [ -f "$SPECS/$m" ] || { no "$MAY names $m, which is not in $SPECS: take the line out"; continue; }
      while IFS=$'\t' read -r _ _ why; do no "$m:$why"; done < <(spec_tests <"$SPECS/$m" | grep '^error' || true)
      if ! git show "$base:$SPECS/$m" 2>/dev/null | cmp -s - "$SPECS/$m"; then
        moved_in "$m" >"$SCRATCH/moved"
        while IFS=$'\t' read -r t from; do
          no "$m › $t: main has a test of that title in $from, which is not on $MAY: it may guard security, and here it is not tagged @security. Tag it { tag: '@security' } and add the line \"  › $t\" under $m, or leave it in $from"
        done <"$SCRATCH/moved"
      fi
      pinned "$m" <"$MAY" >"$SCRATCH/pinned"
      guards <"$SPECS/$m" >"$SCRATCH/guards"
      while IFS= read -r t; do
        no "$m › $t: it guards security, and in $m no test of that title is tagged @security. Put back the tag, or the title. To take a tag away $YES"
      done < <(comm -23 "$SCRATCH/pinned" "$SCRATCH/guards")
      while IFS= read -r t; do
        no "$m › $t: it is tagged @security and $MAY does not say so. Add the line \"  › $t\" under $m"
      done < <(comm -13 "$SCRATCH/pinned" "$SCRATCH/guards")
      while IFS=$'\t' read -r _ _ n; do
        no "$m:$n: it names a hostile host (evil.test, evil.example) outside any test or describe tagged { tag: '@security' }. Tag it, or take the file off $MAY"
      done < <(spec_tests <"$SPECS/$m" | grep "^host"$'\t'0 || true)
      while IFS= read -r lib; do
        if [ ! -f "$SPECS/$lib" ]; then
          no "$m: it imports $lib, which is not there to be read for a hostile host. Name the file, its ending too"
        elif spec_tests <"$SPECS/$lib" | grep '^host' >/dev/null; then
          no "$m: it imports $lib, which names a hostile host (evil.test, evil.example), and a test that goes there guards security. Take $m off $MAY, or keep what it needs in a helper that names none"
        fi
      done < <(spec_tests <"$SPECS/$m" | awk -F'\t' '$1 == "import" { print $3 }' | sort -u) ;;
    '  › '*) ;;
    *) [ -f "$SECTIONS/$m.sh" ] || no "$MAY names $m, which is no section in $SECTIONS: take the line out" ;;
  esac
done <"$MAY"

is_date() { [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && [ "$(date -u -d "$1" +%F 2>/dev/null)" = "$1" ]; }
days() { echo $((($(date -u -d "$2" +%s) - $(date -u -d "$1" +%s)) / 86400)); }
SHAPE='
def link($kind): type == "string" and test("^https://github\\.com/" + $repo + "/" + $kind + "$");
(keys - ["cause", "evidence", "fix", "id", "issue", "since", "until"]) as $more
| if $more != [] then "a field no entry has: " + ($more | join(", "))
elif (.id | type) != "string" then "no id"
elif (.since | type) != "string" then "no since: the day it went in, YYYY-MM-DD"
elif (.until | type) != "string" then "no until: the day it has to be out by, YYYY-MM-DD"
elif (.issue | type) != "number" or .issue < 1 or .issue != (.issue | floor) then "no issue: the number of the open issue that owns it, never a person"
elif (.cause | IN("test", "product", "unknown") | not) then "no cause: test, product or unknown. It is unknown until somebody has shown which"
elif (.evidence | type) != "array" or .evidence == [] or any(.evidence[]; link("actions/runs/[0-9]+/attempts/[0-9]+") | not) then "no evidence: a list of the runs where it failed and passed on the same code, each https://github.com/" + $repo + "/actions/runs/<id>/attempts/<n>"
elif .cause == "test" and (.fix | link("pull/[0-9]+") | not) then "its cause is test, and no pull request shows it: \"fix\" is the link of the one that mends the test. Until there is one the cause is unknown"
elif .cause != "test" and has("fix") then "a fix goes with the cause test alone"
else empty end'

entry() { jq -c --arg id "$2" '.[] | select(.id == $id)' "$1"; } # FILE ID
field() { jq -r ".$2 // empty" <<<"$1"; }                       # ENTRY NAME
split_id() { # ID: sets E_KIND, E_ENGINE, E_FILE, E_TITLE
  local rest="${1#* › }"
  E_KIND="${1%% › *}" E_ENGINE="" E_FILE="" E_TITLE=""
  if [ "$E_KIND" = runtime ]; then E_ENGINE="${rest%% › *}" rest="${rest#* › }"; fi
  [[ "$rest" != *" › "* ]] || { E_FILE="${rest%% › *}" E_TITLE="${rest#* › }"; }
}

while IFS= read -r id; do
  no "$id is on the list more than once: keep the first line"
done < <(jq -r '[.[].id] | group_by(.)[] | select(length > 1) | .[0]' "$LIST")

while IFS= read -r e; do
  id="$(field "$e" id)"
  why="$(jq -r --arg repo "$REPO" "$SHAPE" <<<"$e")"
  [ -z "$why" ] || { no "${id:-an entry}: $why. scripts/quarantine.sh add writes a whole entry"; continue; }
  since="$(field "$e" since)" until="$(field "$e" until)"
  is_date "$since" && is_date "$until" || { no "$id: since $since, until $until: not two dates (YYYY-MM-DD)"; continue; }
  n="$(days "$since" "$until")"
  [ "$n" = "$DAYS" ] || [ "$n" = "$AGAIN_DAYS" ] ||
    no "$id: it may stay $DAYS days, or $AGAIN_DAYS if it was here in the last 30, not $n. There is no extension: fix the test, or delete it in a reviewed change"

  split_id "$id"
  case "$E_KIND:$E_ENGINE" in
    runtime:chromium | runtime:firefox | runtime:webkit | harness:) ;;
    *) no "$id: only a runtime test or a harness check can be quarantined, as \`runtime › <chromium|firefox|webkit> › <file> › <title>\` or \`harness › <section> › <check>\`; every other kind keeps blocking. $INSTEAD"; continue ;;
  esac
  [ -n "$E_TITLE" ] || { no "$id: it names no test. An entry is one test on one engine"; continue; }
  may "$E_FILE" || { no "$E_FILE is not on $MAY: security tests keep blocking, and so does a file nobody has read for them. $INSTEAD"; continue; }
  if [ "$E_KIND" = harness ]; then
    if [[ "$E_TITLE" == *" guard:"* ]]; then
      no "$id: a planted attack on a guard keeps blocking. $INSTEAD"
    else
      no "$id: the harness cannot set a check aside yet, so this entry would let nothing through. $INSTEAD"
    fi
    continue
  fi
  case "$(spec_tests <"$SPECS/$E_FILE" | WANT="$E_TITLE" awk -F'\t' '$1 == "test" && $3 == ENVIRON["WANT"] && !n++ {print $2}')" in
    1) no "$id: it is tagged @security: security tests keep blocking. $INSTEAD" ;;
    0) ;;
    *) no "$id: $E_FILE has no test of that title. An entry does not follow a renamed test, and a title built by code cannot be found: give the test its title back until it is out, or take the line out" ;;
  esac
done < <(jq -c '.[]' "$LIST")

added=() edited=()
while IFS= read -r id; do
  was="$(entry "$SCRATCH/base.json" "$id")"
  if [ -z "$was" ]; then
    added+=("$id")
  elif [ "$(jq -Sc . <<<"$was")" != "$(entry "$LIST" "$id" | jq -Sc .)" ]; then
    edited+=("$id")
  fi
done < <(jq -r '.[].id' "$LIST")
[ "$bad" = 0 ] && [ "$((${#added[@]} + ${#edited[@]}))" -gt 0 ] || end

read_gh() { gh_retry gh api "$@"; }
unread() { echo "$1: $2 could not be read from GitHub, so nothing is shown. Run the check again"; }

# The issues endpoint answers for a pull request too, with one permission.
issue_ok() { # ID NUMBER
  local out
  out="$(read_gh "repos/$REPO/issues/$2" --jq '"\(.state) \(has("pull_request"))"')" || { no "$(unread "$1" "issue #$2")"; return; }
  [ "$out" = "open false" ] || no "$1: #$2 is not an open issue, and one owns an entry until the test is out. Open one, or reopen it"
}
fix_ok() { # ID URL
  local out n="${2##*/}"
  out="$(read_gh "repos/$REPO/issues/$n" --jq 'if has("pull_request") then "\(.state) \(.pull_request.merged_at != null)" else "issue" end')" || { no "$(unread "$1" "pull request #$n")"; return; }
  case "$out" in
    "open false" | "closed true") ;;
    *) no "$1: #$n is no open or merged pull request, so it does not show that the test is at fault. Leave the cause product or unknown" ;;
  esac
}

# What the browser jobs of one attempt say of E_*: retried, failed, passed.
seen_in() { # RUN ATTEMPT
  local jobs j
  jobs="$(read_gh --paginate "repos/$REPO/actions/runs/$1/attempts/$2/jobs?per_page=100" \
    --jq ".jobs[] | select(.name | test(\"(^|/ )runtime(-e2e)? [(]$E_ENGINE \")) | select(.conclusion == \"success\" or .conclusion == \"failure\") | .id")" || return 1
  for j in $jobs; do
    read_gh "repos/$REPO/actions/jobs/$j/logs" >"$SCRATCH/log" || return 1
    WANT_FILE="$E_FILE" WANT_TITLE="$E_TITLE" awk -v engine="$E_ENGINE" '
      BEGIN { file = ENVIRON["WANT_FILE"]; title = ENVIRON["WANT_TITLE"] }
      { sub(/\r$/, ""); sub(/^[0-9-]+T[0-9:.]+Z /, ""); sub(/^\[[0-9]+\] /, "") }
      index($0, "PASSED ONLY ON RETRY: " engine " › " file " › " title " (attempt 1: ") == 1 { print "retried" }
      /^ +(✓|✘) +[0-9]+ \[/ {
        mark = $1 == "✓" ? "passed" : "failed"
        sub(/^ +(✓|✘) +[0-9]+ /, "")
        head = "[" engine "] › specs/" file ":"
        if (index($0, head) != 1) next
        $0 = substr($0, length(head) + 1)
        if (!sub(/^[0-9]+:[0-9]+ › /, "") || index($0, title) != 1) next
        if (substr($0, length(title) + 1) ~ /^( \(retry #[0-9]+\))?( \([0-9.]+(ms|s|m|h)\))?$/) print mark
      }' "$SCRATCH/log"
  done | sort -u
}
# What a run is to a proof. Only one on a commit main has shows a flake: on any
# other the failure may be the change's doing.
RUN_KIND='
def kind:
  if .status != "completed" then "running"
  elif .head_repository.full_name != $repo then "own"
  elif .path == ".github/workflows/gate.yml" and .event == "merge_group" and (.head_branch | startswith("gh-readonly-queue/main/")) then "main"
  elif .head_branch != "main" then "own"
  elif .path == ".github/workflows/runtime-e2e.yml" then "main"
  elif .path == ".github/workflows/flake-watch.yml" then "watch"
  else "own" end;'

ON_MAIN="show it on main: gh workflow run runtime-e2e.yml --ref main, and name that run if the test fails and passes there"
WHY_NOT=()
nay() { WHY_NOT+=("$1"); }
BROKEN="broken, not flaky. Find the change that broke it, or fix the test. If it turned a pull request red that has nothing to do with it, $ON_MAIN"
watch_proof() { # ID RUN
  local row
  rm -rf "$SCRATCH/watch"
  gh_retry gh run download "$2" --repo "$REPO" --name flake-watch-report --dir "$SCRATCH/watch" >/dev/null &&
    row="$(jq -r --arg e "$E_ENGINE" --arg t "$E_FILE › $E_TITLE" '.[] | select(.engine == $e and .test == $t) | "\(.failures) \(.runs - .failed)"' "$SCRATCH/watch/report.json")" ||
    { nay "$(unread "$1" "the report of the flake watch's run $2")"; return; }
  case "$row" in
    "") nay "$1: it did not fail in the flake watch's run $2. Name a run where it did" ;;
    *" 0") nay "$1: it failed every time in run $2: $BROKEN" ;;
    *) PROOF=flaky ;;
  esac
}
# Sets PROOF where the run shows a flake. Else WHY_NOT has the reason.
proof_of() { # ID RUN-URL
  local id="$1" named="${2##*/runs/}" run attempt sha kind at left row runs seen latest n
  run="${named%%/*}" attempt="${named##*/}" PROOF=""
  row="$(read_gh "repos/$REPO/actions/runs/$run/attempts/$attempt" | jq -r --arg repo "$REPO" "$RUN_KIND"' "\(.head_sha) \(kind) \(.created_at | fromdate | todate)"')" || { nay "$(unread "$id" "run $run")"; return; }
  read -r sha kind at <<<"$row"
  case "$kind" in
    main | watch) ;;
    running) nay "$id: run $run has not ended. Add it when it has"; return ;;
    *) nay "$id: run $run is one pull request's own, and the failure may be that change's doing. If it is flaky, $ON_MAIN. A queue run that merged and the flake watch count too"; return ;;
  esac
  git merge-base --is-ancestor "$sha" "$base_ref" 2>/dev/null ||
    { nay "$id: run $run ran on ${sha:0:12}, which $base_ref does not have, and the failure may be the doing of what never merged. If it is flaky, $ON_MAIN"; return; }
  [[ ! "${at%T*}" < "$(date -u -d "$today - $PROOF_DAYS days" +%F)" ]] || { nay "$id: run $run is from ${at%T*}, and a proof is at most $PROOF_DAYS days old. If it is still flaky, $ON_MAIN"; return; }
  left="$(left_at "$id")"
  [ -z "$left" ] || [ "$(date -u -d "$at" +%s)" -gt "$left" ] || { nay "$id: run $run is from before it last left the list, and says nothing of the test since. If it is still flaky, $ON_MAIN"; return; }
  if [ "$kind" = watch ]; then watch_proof "$id" "$run"; return; fi
  seen="$(seen_in "$run" "$attempt")" || { nay "$(unread "$id" "run $run")"; return; }
  if grep -qx retried <<<"$seen"; then PROOF=flaky; return; fi
  grep -qx failed <<<"$seen" || { nay "$id: it did not fail in run $run, attempt $attempt. Name the run and attempt where it did"; return; }
  runs="$(read_gh --paginate "repos/$REPO/actions/runs?head_sha=$sha&per_page=100" |
    jq -r --arg repo "$REPO" "$RUN_KIND"' .workflow_runs[] | select(kind == "main") | "\(.id) \(.run_attempt)"')" || { nay "$(unread "$id" "the runs of $sha")"; return; }
  while read -r run latest; do
    for ((n = ${latest:-0}; n >= 1; n--)); do
      [ "$run/attempts/$n" != "$named" ] || continue
      seen="$(seen_in "$run" "$n")" || { nay "$(unread "$id" "run $run")"; return; }
      if grep -qE '^(passed|retried)$' <<<"$seen"; then PROOF=flaky; return; fi
    done
  done <<<"$runs"
  nay "$id: it failed every time on ${sha:0:12}: $BROKEN"
}
proven() { # ENTRY: one of its runs counts, or each is refused by name
  local url why
  WHY_NOT=()
  while IFS= read -r url; do
    proof_of "$(field "$1" id)" "$url"
    [ -z "$PROOF" ] || return 0
  done < <(jq -r '.evidence[]' <<<"$1")
  for why in "${WHY_NOT[@]}"; do no "$why"; done
}

# FILE TITLE: nothing where main has no such test, else 1 where it is tagged there, else 0.
on_main() { git show "$base:$SPECS/$1" 2>/dev/null | spec_tests | WANT="$2" awk -F'\t' '$1 == "test" && $3 == ENVIRON["WANT"] { n++; if ($2 == 1) tag = 1 } END { if (n) print tag + 0 }'; }
new=0
for id in "${added[@]}"; do
  split_id "$id"
  new=1
  may_on_main "$E_FILE" ||
    { no "$id: main's $MAY does not name $E_FILE, and a change that adds a file to it takes no test from that file. $INSTEAD"; continue; }
  case "$(on_main "$E_FILE" "$E_TITLE")" in
    0) ;;
    1) no "$id: main has it tagged @security: security tests keep blocking, and a change that takes the tag away takes no test out with it. $INSTEAD"; continue ;;
    *) no "$id: main has no such test, so nobody saw it flake there. A new test is fixed before it lands, and a quarantined one keeps its title until it is out"; continue ;;
  esac
  e="$(entry "$LIST" "$id")"
  since="$(field "$e" since)" until="$(field "$e" until)" want="$DAYS" again=""
  [[ ! "$since" > "$today" ]] || no "$id: since $since is still to come: it is the day the test goes in, $today"
  if lately "$id"; then want="$AGAIN_DAYS" again=", as it was on the list in the last 30 days"; fi
  [ "$(days "$since" "$until")" = "$want" ] || no "$id: until is $(date -u -d "$since + $want days" +%F), $want days after since$again, not $until"
  [ "$issue_too" = 0 ] || issue_ok "$id" "$(field "$e" issue)"
  [ "$(field "$e" cause)" != test ] || fix_ok "$id" "$(field "$e" fix)"
  proven "$e"
done
if [ "$new" = 1 ]; then
  [ "$(jq length "$LIST")" -le "$CAP" ] ||
    no "at most $CAP tests at a time. Fix or delete one first, the oldest: $(jq -r 'sort_by(.since, .until)[0] | "\(.id), since \(.since), #\(.issue)"' "$LIST")"
  while IFS= read -r id; do
    no "$id is past its date, so no other test goes in. Fix it, or delete it in a reviewed change"
  done < <(jq -r --arg today "$today" '.[] | select(.until < $today) | .id' "$LIST")
fi
for id in "${edited[@]}"; do
  e="$(entry "$LIST" "$id")"
  [ "$(jq -Sc 'del(.cause, .fix)' <<<"$e")" = "$(entry "$SCRATCH/base.json" "$id" | jq -Sc 'del(.cause, .fix)')" ] ||
    no "$id: only the cause of an entry can change. There is no extension: fix the test, or delete it in a reviewed change"
  [ "$(field "$e" cause)" != test ] || fix_ok "$id" "$(field "$e" fix)"
done
end
