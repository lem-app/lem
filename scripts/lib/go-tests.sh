# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# One retry of the Go packages whose tests failed. scripts/go-test.sh reads
# this into the shell of its containers, a POSIX one, with go-events.pl in
# GO_EVENTS; scripts/e2e.sh judges its probe by it.

# go_failed STATE: the packages of a run (go-events.pl's STATE) that failed and
# may be tried once more. Fails, saying why, where any of it may not: a data
# race is a fault however often the test passes, and a package that ended before
# its last test, or did not build, has not said what else is wrong with it.
go_failed() {
  if grep "^no	" "$1" >/dev/null; then
    sed -n 's/^no	/go-test: not tried again: /p' "$1" >&2
    return 1
  fi
  awk -F'\t' '$1 == "package" && $3 == "fail" { print $2; n++ } END { exit !n }' "$1" ||
    { echo "go-test: not tried again: no test is named" >&2; return 1; }
}

# go_passed FIRST AGAIN: in AGAIN's run each package of it passed, and so did
# each test that failed in FIRST's: one skipped, or not run, did not.
go_passed() {
  ! grep "^no	" "$2" >&2 || return 1
  awk -F'\t' '
    NR == FNR { if ($1 == "test") got[$2 FS $3] = $4; else if ($1 == "package") { n++; end[$2] = $3; if ($3 != "pass") bad = 1 } next }
    $1 == "test" && $4 == "fail" && ($2 in end) && got[$2 FS $3] != "pass" {
      print "go-test: " $3 " did not pass on its retry: " (got[$2 FS $3] == "" ? "not run" : got[$2 FS $3]) | "cat >&2"; bad = 1
    }
    END { exit bad || !n }' "$2" "$1"
}

# go_named STATE PACKAGE: the tests that failed, but for one that failed only
# as the parent of another: that one's name has its own.
go_named() {
  awk -F'\t' -v p="$2" '$1 == "test" && $2 == p && $4 == "fail" { name[++n] = $3 }
    END { for (i = 1; i <= n; i++) { up = 0; for (j = 1; j <= n; j++) if (index(name[j], name[i] "/") == 1) up = 1; if (!up) print name[i] } }' "$1"
}

# go_tests_begin: this shell, once every go_tests in it is green, ends with 90
# and not 0 if one took a retry, so that go-test.sh cannot miss it.
go_tests_begin() {
  GO_RETRIED="$(mktemp -d)/retried"
  trap 'rc=$?; [ "$rc" != 0 ] || [ ! -e "$GO_RETRIED" ] || exit 90' EXIT
}

# go_events STATE PACKAGES FLAG...: go test, shown as it shows itself. Fails
# as it does, and where no events came out of it.
go_events() (
  state="$1" packages="$2" v=""
  shift 2
  for f; do [ "$f" != -v ] || v=-v; done
  # shellcheck disable=SC2086
  { go test -json "$@" $packages </dev/null && : >"$state.ok" || :; } | perl -e "$GO_EVENTS" "$state" $v || exit 1
  [ -e "$state.ok" ]
)

# go_tests PACKAGES FLAG...: go test, and once more, under the same flags, each
# package that failed, whole: a test that fails for what another left behind
# passes alone. The tests that failed first are named on lines of lem-retried.
go_tests() (
  packages="$1"
  shift
  d="$(mktemp -d)"
  if go_events "$d/first" "$packages" "$@"; then exit 0; fi
  [ -e "$d/first" ] && go_failed "$d/first" >"$d/failed" || exit 1
  while read -r package; do
    echo "==> once more: $package"
    go_events "$d/again" "$package" "$@" && go_passed "$d/first" "$d/again" || exit 1
    rm "$d/again" "$d/again.ok"
    : >"$GO_RETRIED"
    for name in $(go_named "$d/first" "$package"); do echo "lem-retried: $package $name"; done
  done <"$d/failed"
)
