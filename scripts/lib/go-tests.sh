# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# One retry of the Go packages whose tests failed, in a new container.
# scripts/go-test.sh reads this into the shell of its containers, a POSIX one,
# with go-events.pl in GO_EVENTS, and judges the retry by it.

# go_failed STATE: the packages of a run (go-events.pl's STATE) that failed and
# may be tried once more. Fails, saying why, where any of it may not: a data
# race and a panic are faults however often the test passes, and a package that
# ended before its last test, or did not build, has not said what else is wrong
# with it.
go_failed() {
  if grep "^no	" "$1" >/dev/null; then
    sed -n 's/^no	/go-test: not tried again: /p' "$1" >&2
    return 1
  fi
  awk -F'\t' '$1 == "package" && $3 == "fail" { print $2; n++ } END { exit !n }' "$1" ||
    { echo "go-test: not tried again: no test is named" >&2; return 1; }
}

# go_passed FIRST AGAIN: in AGAIN's run each package that failed in FIRST's
# passed, and so did each test that did: one skipped, or not run, did not.
go_passed() {
  if grep "^no	" "$2" | sed 's/^no	/go-test: the retry: /' | grep . >&2; then return 1; fi
  awk -F'\t' '
    function no(what) { print "go-test: " what | "cat >&2"; bad = 1 }
    NR == FNR { if ($1 == "test") got[$2 FS $3] = $4; else if ($1 == "package") { n++; end[$2] = $3; if ($3 != "pass") no($2 " did not pass on its retry: " $3) } next }
    $1 == "package" && $3 == "fail" && !($2 in end) { no($2 " was not tried again") }
    $1 == "test" && $4 == "fail" && got[$2 FS $3] != "pass" { no($3 " did not pass on its retry: " (got[$2 FS $3] == "" ? "not run" : got[$2 FS $3])) }
    END { exit bad || !n }' "$2" "$1"
}

# go_named STATE: "PACKAGE TEST" of the tests that failed, but for one that
# failed only as the parent of another: that one's name has its own.
go_named() {
  awk -F'\t' '$1 == "test" && $4 == "fail" { name[++n] = $2 " " $3 }
    END { for (i = 1; i <= n; i++) { up = 0; for (j = 1; j <= n; j++) if (index(name[j], name[i] "/") == 1) up = 1; if (!up) print name[i] } }' "$1"
}

# go_tests_begin: this shell, once every go_tests in it has come to its end,
# ends with 90 and not 0 if GO_AGAIN names one that is still to pass.
go_tests_begin() {
  mkdir -p "$GO_AGAIN"
  trap 'rc=$?; [ "$rc" != 0 ] || [ -z "$(ls "$GO_AGAIN")" ] || exit 90' EXIT
}

# go_events STATE PACKAGES FLAG...: go test, shown as it shows itself. Fails as
# it does, where no events came out of it, and where the race detector wrote a
# report: into files, as a program that a test starts may have its output go
# where no one looks.
go_events() (
  state="$1" packages="$2" v=""
  shift 2
  for f; do [ "$f" != -v ] || v=-v; done
  races="$(mktemp -d)"
  export GORACE="log_path=$races/race"
  # shellcheck disable=SC2086
  { go test -json "$@" $packages </dev/null && : >"$races.ok" || :; } | perl -e "$GO_EVENTS" "$state" $v || exit 1
  if [ -n "$(ls "$races")" ]; then
    cat "$races"/*
    printf 'no\ta data race, in a test or in a program that one ran\n' >>"$state"
    exit 1
  fi
  [ -e "$races.ok" ]
)

# go_tests PACKAGES FLAG...: go test. Where all that failed may run once more
# it succeeds all the same, and leaves in GO_AGAIN what to run, whole and under
# the same flags, and what must pass then.
go_tests() (
  packages="$1"
  shift
  d="$(mktemp -d)"
  if go_events "$d/state" "$packages" "$@"; then exit 0; fi
  [ -e "$d/state" ] && go_failed "$d/state" >"$d/packages" || exit 1
  printf '%s\n' "$@" >"$d/flags"
  cp -r "$d" "$GO_AGAIN/"
)
