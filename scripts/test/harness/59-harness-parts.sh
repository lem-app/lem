#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The harness's own parts: each section runs in one of them, once; a helper a
# section does not declare fails the run; and a run that left a section out,
# or took too long, is red.
hp_dealt() { # harness-test.sh, N: every section in one part, no part empty
  local d
  d="$(bash "$1" --parts "$2")" || return 1
  [ "$(cut -d' ' -f2 <<<"$d" | sort)" = "$(basename -a -s .sh "$(dirname "$1")"/harness/[0-9][0-9]-*.sh | sort)" ] &&
    [ "$(cut -d' ' -f1 <<<"$d" | sort -nu | paste -sd' ')" = "$(seq -s' ' "$2")" ]
}
for n in 1 2 4 7; do check "harness parts: $n parts hold every section once" hp_dealt scripts/test/harness-test.sh "$n"; done
check "harness parts: --parts and --part refuse what is not a count" \
  bash -c 'for a in "--parts 0" "--parts x" "--part 0/4" "--part 5/4" "--part 4" "--part"; do bash scripts/test/harness-test.sh $a >/dev/null 2>&1; [ $? = 2 ] || exit 1; done'

# A harness of its own, with a library that only counts.
HP=/tmp/hp
rm -rf "$HP" && mkdir -p "$HP/harness"
cp scripts/test/harness-test.sh "$HP/"
cat >"$HP/harness/lib.sh" <<'EOF'
fails=0
ok() { echo "ok   $1"; HT_ASKED=1; }
bad() { echo "FAIL $1"; HT_ASKED=1 fails=$((fails + 1)); }
check() { local n="$1"; shift; if "$@"; then ok "$n"; else bad "$n"; fi; }
not() { ! "$@"; }
EOF
hp_section() { printf '%s\n' "${@:2}" >"$HP/harness/$1.sh"; }
hp_section 10-one 'one() { [ "$1" = yes ]; }' 'check "one itself" one yes'
hp_section 20-two '# needs: 10-' 'check "two takes one" one yes' 'check "two refuses" not one no'
hp_section 30-three 'check "three alone" true'
hp() { bash "$HP/harness-test.sh" "$@" 2>&1; }
check "harness parts: a section loads what it needs, with that one's checks off" \
  test "$(hp 20- | grep -c '^ok ') $(hp 20- | grep -c 'one itself')" = "2 0"
check "harness parts: ... and says that it was for its helpers alone" test "$(hp 20- | grep -c '^harness-test: seconds [0-9.]* 10-one (its helpers)$')" = 1
hp_section 10-one 'one() { [ "$1" = yes ]; }' 'echo >>/tmp/hp/loads' 'check "one itself" one yes'
rm -f "$HP/loads"
check "harness parts: ... and once, in a run that holds both" test "$(hp | grep -c 'one itself') $(wc -l <"$HP/loads")" = "1 1"
check "harness parts: each section's seconds are told" test "$(hp | grep -c '^harness-test: seconds [0-9.]* [1-3]0-[a-z]*$')" = 3
hp_section 10-one 'one() { [ "$1" = yes ]; }' '[ -z "$HT_HELPERS" ] || return 0' 'touch /tmp/hp/ran' 'check "one itself" one yes'
check "harness parts: ... no further than where its helpers end" eval 'hp 20- >/dev/null && [ ! -f "$HP/ran" ] && hp >/dev/null && [ -f "$HP/ran" ]'
hp_section 20-two 'check "two refuses" not one no'
hp_missing() { local o; o="$(hp "$@")" && return 1; grep -q '^ok   two refuses$' <<<"$o" && grep -q '^FAIL a helper is missing' <<<"$o"; }
check "harness parts guard: a helper that is not there fails the run, though its check passed" hp_missing 20-
hp_section 20-two '# needs: 30-' 'check "two" true'
check "harness parts guard: a need of a later section fails" not hp 20- >/dev/null
hp_section 20-two '# needs: 1' 'check "two" true'
hp_section 11-other 'check "other" true'
check "harness parts guard: a need that two sections answer to fails" not hp 20- >/dev/null
rm -f "$HP/harness/11-other.sh"
hp_section 20-two 'check "two" true'

# A section that ran is one whose every line was come to.
hp_red_for() { ! hp "${@:2}" >"$HP/said" && grep -qF -- "FAIL $1" "$HP/said"; } # what it says, the run
hp_section 30-three 'check "three alone" true' '<<<<<<< HEAD' 'check "more" true'
check "harness parts guard: a section with a conflict's marker left in it fails" hp_red_for "30-three does not parse"
hp_section 30-three 'check "three alone" true' 'if true; then' 'check "more" true'
check "harness parts guard: ... or with an if never closed" hp_red_for "30-three does not parse"
hp_section 30-three 'check "three alone" true' 'return 0' 'check "more" true'
check "harness parts guard: a section that returns before its end fails" hp_red_for "30-three stopped before its last line"
hp_section 30-three 'check "three alone" true' 'cat >/dev/null <<EOF' 'check "more" true'
check "harness parts guard: ... or whose rest is a text never ended" hp_red_for "30-three stopped before its last line"
hp_section 30-three 'check "three alone" true' 'exit 0' 'check "more" true'
check "harness parts guard: a section that exits fails the run" hp_red_for "30-three ended the run before its end"
hp_section 30-three 'three() { :; }'
check "harness parts guard: a section that checks nothing fails" hp_red_for "30-three checked nothing"
hp_section 30-three 'check "three alone" true'
for f in 100-new 60_new new; do
  hp_section "$f" 'check "new" false'
  check "harness parts guard: a section named $f.sh, which no run would find, fails" hp_red_for "$f.sh is not named as a section is"
  rm -f "$HP/harness/$f.sh"
done
check "harness parts: ... and with none of these all is well" eval 'hp >/dev/null'
check "harness parts: a name no section has fails" hp_red_for "no section's name holds 'nosuch'" 10- nosuch
check "harness parts: a part with nothing in it is refused" eval 'hp --part 4/4 >"$HP/said"; [ $? = 2 ] && grep -q "part 4/4 is empty" "$HP/said"'
check "harness parts: outside its container nothing runs" eval 'LEM_HARNESS_TEST_CONTAINER= hp 10- >"$HP/said"; [ $? = 2 ] && ! grep -q "^ok" "$HP/said"'

# The script that runs the parts, with a docker that says what each one said.
mkdir -p "$HP/bin"
cat >"$HP/bin/docker" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = rm ]; then
  /work/bin/docker "$@"
  # As long as the test wants it to take, whatever signal it gets.
  while [ -e /tmp/hp/hold ]; do sleep 0.05; done
  echo "removed $*" >>/tmp/hp/runs
  exit
fi
[ "$1" = run ] || exec /work/bin/docker "$@"
echo "$*" >>/tmp/hp/runs
part="${*: -1}"
bash /work/repo/scripts/test/harness-test.sh --parts "${part#*/}" | sed -n "s/^${part%/*} /harness-test: seconds 1.0 /p" | sed "${HP_EDIT:-}"
sleep "${HP_SLEEP:-0}"
[ "$part" != "${HP_RED:-}" ]
EOF
# The limit is a second where the test says so, and told.
cat >"$HP/bin/timeout" <<'EOF'
#!/usr/bin/env bash
[ "$4" = docker ] || exec /usr/bin/timeout "$@"
echo "limit $1 $2 $3" >>/tmp/hp/runs
exec /usr/bin/timeout "$1" "$2" "${HP_LIMIT:-$3}" "${@:4}"
EOF
chmod +x "$HP/bin/docker" "$HP/bin/timeout"
hp_run() { # VAR=value...: the whole run
  fake_reset
  echo 'Driver: docker' >"$FAKE/driver"
  : >"$HP/runs"
  env -u LEM_BUILDER -u LEM_HARNESS_BUDGET GITHUB_ACTIONS=true LEM_BUILD_BACKOFF=0 "$@" PATH="$HP/bin:$PATH" bash scripts/harness-test.sh >"$HP/out" 2>&1
}
hp_red() { ! hp_run "${@:2}" && grep -qF -- "$1" "$HP/out"; } # what it says, VAR=value...
hp_green() { hp_run "$@" || { cat "$HP/out" >&2; return 1; }; }
check "harness parts: the whole run is four parts, each its own container without a network" \
  eval 'hp_green A=1 && [ "$(grep -c -- "--network none .* --part [1-4]/4$" "$HP/runs")" = 4 ] && [ "$(grep -o -- "--name [^ ]*" "$HP/runs" | sort -u | wc -l)" = 4 ]'
check "harness parts: a red part makes the run red" hp_red "== part 2 of 4" HP_RED=2/4
check "harness parts: a section that did not run makes the run red" hp_red "ran in no part, or in two" HP_EDIT=/30-deps-images/d
check "harness parts: a section that ran twice makes the run red" hp_red "ran in no part, or in two" HP_EDIT='s/30-deps-images/&\nharness-test: seconds 1.0 31-queue/'
check "harness parts: ... and so does one loaded for its helpers alone" hp_red "ran in no part, or in two" HP_EDIT='s/ 30-deps-images$/& (its helpers)/'
check "harness parts: a name nothing set makes the run red" \
  hp_red "a name none that it needs has set" HP_EDIT='1i /work/repo/scripts/test/harness/16-ci-reuse.sh: line 9: X: unbound variable'
check "harness parts: over its budget the run is red" hp_red "over its budget of 1 s" HP_SLEEP=2 LEM_HARNESS_BUDGET=1
check "harness parts: ... and with none it is not" hp_green HP_SLEEP=2 LEM_HARNESS_BUDGET=
hp_small() { # fewer cores than all parts ask for: each part's go to the next
  fake_reset; : >"$HP/runs"
  rm -rf "$HP/dir" && mkdir -m 700 "$HP/dir"
  env -u LEM_BUILDER -u LEM_HARNESS_BUDGET -u GITHUB_ACTIONS LEM_MACHINE_DIR="$HP/dir" PATH="$HP/small:$HP/bin:$PATH" \
    /usr/bin/timeout -s KILL 60 bash scripts/harness-test.sh >"$HP/out" 2>&1 || { cat "$HP/out" >&2; return 1; }
  [ "$(grep -c -- '--part [1-4]/4$' "$HP/runs")" = 4 ] && ! compgen -G "$HP/dir/part.*" >/dev/null
}
mkdir -p "$HP/small"
printf '#!/bin/sh\necho 4\n' >"$HP/small/nproc"
chmod +x "$HP/small/nproc"
check "harness parts: they all get through on a machine of four cores" hp_small
hp_named() { # the script with a section's name: that run's own end
  fake_reset; echo 'Driver: docker' >"$FAKE/driver"; : >"$HP/runs"
  env -u LEM_BUILDER GITHUB_ACTIONS=true HP_RED="$1" PATH="$HP/bin:$PATH" bash scripts/harness-test.sh 12- >/dev/null 2>&1
}
check "harness parts: a run of one section is one container, and ends as it does" eval 'hp_named x && [ "$(wc -l <"$HP/runs")" = 1 ] && ! hp_named 12-'
hp_until() { local i; for ((i = 0; i < 1000; i++)); do "$@" && return; /bin/sleep 0.02; done; return 1; }
hp_up() { [ "$(grep -c -- '--part [1-4]/4$' "$HP/runs")" = 4 ]; }
hp_cleaning() { grep -q '^REMOVAL: rm -f ' "$FAKE/calls"; }
hp_struck() { local i; for ((i = 0; i < 20; i++)); do kill "-$1" "$2" 2>/dev/null; done; hp_cleaning; }
hp_stopped() { # signal, how: one and another in the clean-up; many: one after another until it cleans up; never: no removal answers
  local p w rc=0
  fake_reset; echo 'Driver: docker' >"$FAKE/driver"; : >"$HP/runs"; : >"$HP/hold"
  env -u LEM_BUILDER GITHUB_ACTIONS=true HP_SLEEP=30 HP_LIMIT="$([ "$2" != never ] || echo 1)" PATH="$HP/bin:$PATH" \
    bash scripts/harness-test.sh >/dev/null 2>&1 &
  p=$!
  (/bin/sleep 25; kill -KILL "$p") 2>/dev/null &
  w=$!
  if hp_until hp_up; then
    if [ "$2" = many ]; then
      hp_until hp_struck "$1" "$p"
    else
      kill "-$1" "$p"
      hp_until hp_cleaning
      kill "-$1" "$p"
    fi
  fi
  # Time for the signal to end what does not ignore it.
  [ "$2" = never ] || { /bin/sleep 0.2; rm -f "$HP/hold"; }
  wait "$p" || rc=$?
  kill "$w" 2>/dev/null; wait "$w" 2>/dev/null
  rm -f "$HP/hold"
  [ "$rc" = 143 ] && [ "$(sed -n 's/^limit //p' "$HP/runs")" = "-s KILL 30" ] &&
    [ "$(sed -n 's/^REMOVAL: rm -f //p' "$FAKE/calls" | tr ' ' '\n' | grep -oE '^lem-harness-test-.*-[1-4]$' | sort -u | wc -l)" = 4 ] &&
    { [ "$2" = never ] || [ "$(grep -c '^removed ' "$HP/runs")" = 1 ]; }
}
for s in TERM HUP; do
  check "harness parts: a run stopped by $s removes its containers, though another follows" hp_stopped $s one
  check "harness parts: ... and though many come at once" hp_stopped $s many
done
check "harness parts: ... and ends when a removal never answers" hp_stopped TERM never
# The budget is under the job's limit, and the merge queue has none.
hp_budget() { # gate.yml
  local j b t
  j="$(awk '/^  [a-z0-9-]+:$/ {p = 0} /^    name: harness tests$/ {p = 1} p' "$1")"
  b="$(sed -nE "s/^          LEM_HARNESS_BUDGET: \\$\\{\\{ github\\.event_name == 'pull_request' \\&\\& '([0-9]+)' \\|\\| '' \\}\\}$/\\1/p" <<<"$j")"
  t="$(sed -nE 's/^    timeout-minutes: ([0-9]+)$/\1/p' <<<"$j")"
  [ -n "$b" ] && [ -n "$t" ] && [ $((b * 10)) -le $((t * 60 * 7)) ]
}
check "harness parts: the job's budget is under 70 % of its limit, on a pull request alone" hp_budget .github/workflows/gate.yml
sed "s/'pull_request' && '360'/'pull_request' \&\& '500'/" .github/workflows/gate.yml >"$HP/gate.yml"
check "harness parts guard: a budget near the limit fails" eval '! cmp -s .github/workflows/gate.yml "$HP/gate.yml" && ! hp_budget "$HP/gate.yml"'
