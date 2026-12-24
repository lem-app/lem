# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# One retry of the Go tests that failed. scripts/go-test.sh reads this into the
# shell of its containers, a POSIX one; scripts/e2e.sh judges its probe by it.

# go_failed LOG: "PACKAGE TEST..." a line, for each package of LOG whose tests
# failed and may be tried once more. Fails, saying why, where any of it may not:
# a data race is a fault however often the test passes, and a package that ended
# before its last test (a panic, a time limit, a kill), or did not build, has
# tests that never ran and that no name here would run again.
go_failed() {
  awk '
    function no(why) { print "go-test: not tried again: " why | "cat >&2"; bad = 1; exit }
    { sub(/\r$/, "") }
    /^WARNING: DATA RACE$/ || /race detected during execution of test/ { race = 1 }
    /^--- FAIL: / {
      if ($3 !~ /^(Test|Fuzz|Example)[A-Za-z0-9_]*$/) no("a failure named " $3)
      if (!($3 in seen)) { seen[$3] = 1; names = names " " $3 }
    }
    /^ok[ \t]/ { if (race) no("a data race in " $2) }
    /^FAIL\t/ {
      if ($0 !~ /^FAIL\t[^ \t]+\t[0-9.]+s$/) no($2 " did not build")
      if (race) no("a data race in " $2)
      if (before != "FAIL") no($2 " ended before its last test: a panic, a time limit or a kill")
      if (names == "") no($2 " failed and named no test")
      print $2 names; n++
    }
    /^(ok[ \t]|FAIL\t)/ { names = ""; split("", seen); race = 0 }
    { before = $0 }
    END {
      if (!bad && (names != "" || race)) { print "go-test: not tried again: the log ends inside a package" | "cat >&2"; bad = 1 }
      if (!bad && !n) { print "go-test: not tried again: no test is named" | "cat >&2"; bad = 1 }
      exit bad
    }' "$1"
}

# go_passed LOG TEST...: LOG, of a run under -v, has a pass of each. One that
# was skipped, or did not run, did not pass.
go_passed() {
  go_log="$1"
  shift
  for go_name; do
    grep -q "^--- PASS: $go_name (" "$go_log" || { echo "go-test: $go_name did not pass on its retry" >&2; return 1; }
  done
}

# go_tests_begin: this shell, once every go_tests in it is green, ends with 90
# and not 0 if one took a retry, so that go-test.sh cannot miss it.
go_tests_begin() {
  GO_RETRIED="$(mktemp -d)/retried"
  trap 'rc=$?; [ "$rc" != 0 ] || [ ! -e "$GO_RETRIED" ] || exit 90' EXIT
}

# go_tests PACKAGES FLAG...: go test, and once more, under the same flags, the
# tests alone that failed. What passes then is named on a line of lem-retried.
go_tests() (
  packages="$1"
  shift
  d="$(mktemp -d)"
  { go test "$@" $packages 2>&1 && : >"$d/ok" || :; } | tee "$d/log"
  [ ! -e "$d/ok" ] || exit 0
  go_failed "$d/log" >"$d/failed" || exit 1
  while read -r package names; do
    echo "==> once more: $names in $package"
    # shellcheck disable=SC2086
    { go test "$@" -v -run "^($(echo $names | tr ' ' '|'))\$" "$package" 2>&1 </dev/null && : >"$d/again" || :; } | tee "$d/log2"
    [ -e "$d/again" ] && go_passed "$d/log2" $names || exit 1
    rm "$d/again"
    : >"$GO_RETRIED"
    for name in $names; do echo "lem-retried: $package $name"; done
  done <"$d/failed"
)
