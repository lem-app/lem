#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# The mutation lists still fit the code: every entry still removes what it
# says, and names a test that is there. An entry whose find no longer
# matches is a silent no-op until the nightly run (or forever, if that run
# only skips it), so a control loses its failing-without-it proof unnoticed.
# Fast, static, no browser: the gate runs it on every pull request.
#
#   web/dashboard/mutations.json (scripts/dashboard-mutations.sh): the file
#     exists; each edit's find, applied in order as the runner does, occurs
#     exactly once; every test file exists and has a [secure] test.
#   web/tests-runtime/fakecp/mutations.json (scripts/runtime-mutations.sh):
#     the target is one the fake CP serves; for runtime:<file>, the file is
#     in internal/control/web/ and each find occurs exactly "count" times
#     (default 1); the spec (Playwright's -g, each of its |-alternatives)
#     names a test in web/tests-runtime/tests/specs/, in a file with the
#     entry's marker ([secure] unless it names one). A dashboard: or csp:
#     target's text is what the build and the fake CP serve, not a source
#     file: the fake CP checks every such edit against it as it starts
#     (server.mjs), and the plan (scripts/ci-paths.sh) runs that suite for
#     every path that can change it.
#
# A list missing, unreadable, not an object or empty fails: never a pass
# over nothing.
#
#   scripts/check-mutations.sh [ROOT]   # ROOT: the tree to check (default: this checkout)
#
# Exits 0 when every entry fits, 1 otherwise, naming each entry, its file
# and what to do. In GitHub Actions it also emits ::error annotations.
# ---------------------------------------------------------------------------

set -uo pipefail

ROOT="${1:-$(git rev-parse --show-toplevel)}"
cd "$ROOT" || { echo "check-mutations: no tree at $ROOT" >&2; exit 1; }
command -v jq >/dev/null || { echo "check-mutations: jq is needed (apt install jq, or brew install jq; scripts/gate.sh runs this in the harness tests' image when the host has none): not checked, FAILED" >&2; exit 1; }

DASH_LIST=web/dashboard/mutations.json
RT_LIST=web/tests-runtime/fakecp/mutations.json
SPECS=web/tests-runtime/tests/specs

bad=0
fail() { # list, entry, message
  bad=1
  echo "mutation entry \"$2\" ($1): $3" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,title=Mutation entry %s::%s\n' "$1" "$2" "$3"
}
fix_find() { # runner, entry: what to do about a find that no longer fits
  echo "the code under mutation changed: retarget the entry's find (and replace) to remove the same control in the code as it is now, or delete the entry if the control is gone (say which commit removed it), then run $1 $2"
}

# A list: there, valid JSON, a non-empty object of objects.
list_ok() {
  local list="$1" n
  if [ ! -r "$list" ]; then
    fail "$list" '*' "the list is missing or unreadable"
    return 1
  fi
  if ! n="$(jq -e 'if type == "object" and length > 0 and all(.[]; type == "object") then length else error("not a non-empty object of entries") end' "$list" 2>&1)"; then
    fail "$list" '*' "not a non-empty JSON object of entries ($n)"
    return 1
  fi
  echo "$n"
}

# Fields of an entry are read one line each, \x1f between them (no tab:
# read would merge an empty field into the next).
S='def s: if type == "string" then . else "" end;'

# jq into $out, failing closed: a loop fed from a jq that failed (an old jq,
# a file it cannot read, a filter error) would visit nothing and pass. Not
# in a subshell, so its fail counts.
out=''
q() { # list, what it was reading, then jq's arguments
  local list="$1" what="$2" err
  shift 2
  err="$(mktemp)"
  if ! out="$(jq "$@" 2>"$err")"; then
    fail "$list" '*' "jq failed reading $what, so nothing there was checked: $(head -c 300 "$err")"
    rm -f "$err"
    out=''
    return 1
  fi
  rm -f "$err"
}

# ---- the dashboard's list (vitest) -------------------------------------------------
DASH_SHAPE='
  if (.file | type) != "string" or (.file | length) == 0 then "no \"file\""
  elif (.tests | type) != "array" or (.tests | length) == 0 or any(.tests[]; type != "string" or length == 0) then "no \"tests\" (a list of test files)"
  elif (.edits | type) != "array" or (.edits | length) == 0 then "no \"edits\""
  elif any(.edits[]; (.find | type) != "string" or (.find | length) == 0 or (.replace | type) != "string") then "an edit without a find or a replace"
  else "" end'
if n_dash="$(list_ok "$DASH_LIST")"; then
  files=()
  # Entries visited, and those whose finds the second loop must check: each
  # count is checked, so a loop that read less than it should fails.
  seen=0
  want=0
  q "$DASH_LIST" "its entries" -r "$S to_entries[] | [.key, (.value | $DASH_SHAPE), (.value.file | s), (.value.tests | if type == \"array\" then map(s) | join(\"\\u001e\") else \"\" end)] | join(\"\\u001f\")" "$DASH_LIST"
  entries="$out"
  while IFS=$'\x1f' read -r name shape file tests; do
    [ -n "$name$shape$file$tests" ] || continue
    seen=$((seen + 1))
    if [ -n "$shape" ]; then
      fail "$DASH_LIST" "$name" "$shape"
      continue
    fi
    if [ ! -f "web/dashboard/$file" ]; then
      fail "$DASH_LIST" "$name" "its file web/dashboard/$file is not there: $(fix_find scripts/dashboard-mutations.sh "$name")"
    else
      files+=("$file")
      want=$((want + 1))
    fi
    # The runner runs the entry's test files together and needs a [secure]
    # test among them to fail: each file there, one of them with one.
    secure=0
    IFS=$'\x1e' read -ra ts <<<"$tests"
    for t in "${ts[@]}"; do
      if [ ! -f "web/dashboard/$t" ]; then
        fail "$DASH_LIST" "$name" "its test file web/dashboard/$t is not there: name the file that holds the test now"
      elif grep -qF '[secure]' "web/dashboard/$t"; then
        secure=1
      fi
    done
    [ "$secure" = 1 ] || fail "$DASH_LIST" "$name" "none of its test files has a [secure] test, so the runner can never see it killed: name the file whose [secure] test fails without the control"
  done <<<"$entries"
  [ "$seen" = "$n_dash" ] || fail "$DASH_LIST" '*' "visited $seen of its $n_dash entries, so the rest were not checked"
  # The finds, one file at a time. As web/dashboard/scripts/mutations.mjs
  # applies them: in order, each on the text the ones before it left, each
  # exactly once. Each entry checked says so ("<name> -"), to be counted.
  checked=0
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    q "$DASH_LIST" "web/dashboard/$file" -r --arg file "$file" --rawfile text "web/dashboard/$file" "
      to_entries[] | select((.value | $DASH_SHAPE) == \"\" and .value.file == \$file) | .key as \$name
      | (\"\\(\$name)\\t-\", (reduce (.value.edits | to_entries[]) as \$e ({text: \$text, out: []};
          (.text | split(\$e.value.find)) as \$parts
          | if (\$parts | length) == 2 then .text = \$parts[0] + \$e.value.replace + \$parts[1]
            else .out += [\"\\(\$name)\\t\\(\$e.key + 1)\\t\\((\$parts | length) - 1)\"] end) | .out[]))" "$DASH_LIST" || continue
    while IFS=$'\t' read -r name i got; do
      [ -n "$name" ] || continue
      if [ "$i" = - ]; then
        checked=$((checked + 1))
      else
        fail "$DASH_LIST" "$name" "edit $i's find occurs $got times in web/dashboard/$file, not once: $(fix_find scripts/dashboard-mutations.sh "$name")"
      fi
    done <<<"$out"
  done < <(printf '%s\n' "${files[@]}" | sort -u)
  [ "$checked" = "$want" ] || fail "$DASH_LIST" '*' "checked the finds of $checked of $want entries, so the rest were not checked"
else
  bad=1 # list_ok said why, in its subshell
fi

# ---- the runtime suite's list (Playwright, through the fake CP) --------------------------
RT_SHAPE='
  if (.spec | type) != "string" or (.spec | length) == 0 then "no \"spec\" (an empty -g would run every spec)"
  elif (.spec | test("^\\||\\|\\||\\|$")) then "a spec with an empty |-alternative (a leading, trailing or doubled |): its -g would match every test"
  elif (.target | type) != "string" or (.target | test("^(dashboard|runtime:[A-Za-z0-9._-]+|csp:(d|start|term|clear|tab))$") | not) then "a target the fake CP does not serve: \(.target)"
  elif has("project") and (.project | IN("chromium", "firefox", "webkit") | not) then "a project that is not chromium, firefox or webkit"
  elif has("marker") and ((.marker | type) != "string" or (.marker | test("^\\[[a-z]+\\]$") | not)) then "a marker not of the form [word]"
  elif (.edits | type) != "array" or (.edits | length) == 0 then "no \"edits\""
  elif any(.edits[]; (.find | type) != "string" or (.find | length) == 0 or (.replace | type) != "string") then "an edit without a find or a replace"
  elif any(.edits[]; has("count") and ((.count | type) != "number" or .count < 1 or .count != (.count | floor))) then "a count that is not a whole number above 0"
  else "" end'
if n_rt="$(list_ok "$RT_LIST")"; then
  # The spec files' text with \' and \" unescaped: a title as it reads.
  specs="$(mktemp -d)"
  trap 'rm -rf "$specs"' EXIT
  if ! compgen -G "$SPECS/*.spec.ts" >/dev/null; then
    fail "$RT_LIST" '*' "no spec files under $SPECS"
  else
    for f in "$SPECS"/*.spec.ts; do sed -e "s/\\\\'/'/g" -e 's/\\"/"/g' "$f" >"$specs/$(basename "$f")"; done
  fi
  files=()
  seen=0
  want=0
  q "$RT_LIST" "its entries" -r "$S to_entries[] | [.key, (.value | $RT_SHAPE), (.value.target | s), (.value.marker // \"[secure]\" | s), (.value.spec | s)] | join(\"\\u001f\")" "$RT_LIST"
  entries="$out"
  while IFS=$'\x1f' read -r name shape target marker spec; do
    [ -n "$name$shape$target$marker$spec" ] || continue
    seen=$((seen + 1))
    if ! [[ "$name" =~ ^[a-z0-9-]+$ ]]; then
      fail "$RT_LIST" "$name" "a name scripts/runtime-mutations.sh cannot take (lower case, digits, -)"
      continue
    fi
    if [ -n "$shape" ]; then
      fail "$RT_LIST" "$name" "$shape"
      continue
    fi
    case "$target" in
      runtime:*)
        if [ ! -f "internal/control/web/${target#runtime:}" ]; then
          fail "$RT_LIST" "$name" "its target's file internal/control/web/${target#runtime:} is not there: $(fix_find scripts/runtime-mutations.sh "$name")"
        else
          files+=("${target#runtime:}")
          want=$((want + 1))
        fi ;;
    esac
    # The marker as written, or as the constant the specs write it with
    # (SECURE, from tests/lib/rt.ts; REGRESSION).
    word="${marker#[}"
    word="${word%]}"
    marked="\\[$word\\]|\\b${word^^}\\b"
    IFS='|' read -ra alts <<<"$spec"
    for alt in "${alts[@]}"; do
      hits="$(grep -lE -- "$alt" "$specs"/*.spec.ts 2>/dev/null)"
      if [ -z "$alt" ] || [ -z "$hits" ]; then
        fail "$RT_LIST" "$name" "its spec \"$alt\" names no test in $SPECS/: give the title of the test that fails without the control as it reads now"
      # shellcheck disable=SC2086 # one spec file a line, no spaces
      elif ! grep -qE -- "$marked" $hits; then
        fail "$RT_LIST" "$name" "its spec \"$alt\" is in no file with a $marker test, so the runner can never see it killed"
      fi
    done
  done <<<"$entries"
  [ "$seen" = "$n_rt" ] || fail "$RT_LIST" '*' "visited $seen of its $n_rt entries, so the rest were not checked"
  # The finds of a runtime: target, one file at a time, as the fake CP
  # counts them (server.mjs): each on the file as served, "count" times.
  # Each entry checked says so ("<name> -"), to be counted.
  checked=0
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    q "$RT_LIST" "internal/control/web/$file" -r --arg target "runtime:$file" --rawfile text "internal/control/web/$file" "
      to_entries[] | select((.value | $RT_SHAPE) == \"\" and .value.target == \$target) | .key as \$name
      | (\"\\(\$name)\\t-\", (.value.edits | to_entries[] | (.value.count // 1) as \$want | .value.find as \$f
        | (\$text | split(\$f) | length - 1) as \$got
        | select(\$got != \$want) | \"\\(\$name)\\t\\(.key + 1)\\t\\(\$got)\\t\\(\$want)\"))" "$RT_LIST" || continue
    while IFS=$'\t' read -r name i got count; do
      [ -n "$name" ] || continue
      if [ "$i" = - ]; then
        checked=$((checked + 1))
      else
        fail "$RT_LIST" "$name" "edit $i's find occurs $got times in internal/control/web/$file, not $count: $(fix_find scripts/runtime-mutations.sh "$name")"
      fi
    done <<<"$out"
  done < <(printf '%s\n' "${files[@]}" | sort -u)
  [ "$checked" = "$want" ] || fail "$RT_LIST" '*' "checked the finds of $checked of $want entries, so the rest were not checked"
else
  bad=1 # list_ok said why, in its subshell
fi

if [ "$bad" != 0 ]; then
  echo "check-mutations: FAILED (scripts/check-mutations.sh)" >&2
  exit 1
fi
echo "check-mutations: ok, $n_dash dashboard and $n_rt runtime entries fit the code"
