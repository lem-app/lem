#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# How go-test.sh ends: --gofmt with nothing to format, gofmt's container
# failing, and a killed race pass. The docker below runs gofmt's container
# script here with a fake gofmt; $FAKE/nostart makes it end at once instead,
# with that exit code, its input unread.
GE=/work/bin-goends
mkdir -p "$GE"
cat >"$GE/docker" <<'DOCKER'
#!/usr/bin/env bash
F=/work/fake
[ "$1" = run ] || exec /work/bin/docker "$@"
echo "$*" >>"$F/calls"
case " $* " in *" -i "*) ;; *) exit 0 ;; esac
[ ! -f "$F/nostart" ] || exit "$(cat "$F/nostart")"
while [ "$1" != sh ]; do shift; done
exec "$@"
DOCKER
# The one tracked file, larger than a pipe holds: a writer whose reader is
# gone is told so.
cat >"$GE/git" <<'GIT'
#!/usr/bin/env bash
[ "${1:-}" != ls-files ] || { printf 'zz_ends.go\0'; exit 0; }
exec /work/bin/git "$@"
GIT
# It would change the files whose first line is "bad".
cat >"$GE/gofmt" <<'GOFMT'
#!/usr/bin/env bash
if [ "$1" = -l ]; then grep -lx -m1 bad -- *.go || true; else shift; sed -i '1s/^bad$/good/' "$@"; fi
GOFMT
chmod +x "$GE/docker" "$GE/git" "$GE/gofmt"
ge_file() { { echo "$1"; head -c 1000000 /dev/zero | tr '\0' x; echo; } >"$REPO/zz_ends.go"; }
ge() { local rc=0; echo "$REPO" >"$FAKE/volume_checkout"; PATH="$GE:$PATH" bash scripts/go-test.sh "$@" >/tmp/ge.out 2>&1 || rc=$?; echo "$rc" >/tmp/ge.rc; }
ge_rc() { [ "$(cat /tmp/ge.rc)" = "$1" ]; }

fake_reset
ge_file good
ge --gofmt
check "go-test --gofmt: nothing to format: it says so and ends well" \
  eval 'ge_rc 0 && grep -q "formatted already" /tmp/ge.out'
ge_file bad
ge --gofmt
check "go-test --gofmt: a file to format is rewritten in the checkout" \
  eval 'ge_rc 0 && [ "$(head -1 "$REPO/zz_ends.go")" = good ] && grep -q zz_ends.go /tmp/ge.out'
ge_file bad
LEM_GO_TEST_RACE=0 ge
check "go-test: a file gofmt would change is refused, and named" eval 'ge_rc 1 && grep -q "^  zz_ends.go$" /tmp/ge.out'
ge_ends_said() { # EXIT CODE OF THE CONTAINER, EXPECTED OF THE RUN, go-test.sh's arguments
  local code="$1" want="$2"
  shift 2
  fake_reset
  echo "$code" >"$FAKE/nostart"
  ge "$@"
  ge_rc "$want" && grep -q "gofmt's container failed, or never started (exit $want)" /tmp/ge.out && grep -q "docker run --rm" /tmp/ge.out &&
    ! grep -q "formatted already" /tmp/ge.out
}
ge_file good
check "go-test: gofmt's container that cannot start fails the run, saying so" ge_ends_said 125 125
check "go-test: gofmt's container gone with its input unread fails the run, saying so" ge_ends_said 0 141
check "go-test --gofmt: a container that cannot start is no \"nothing to format\"" ge_ends_said 125 125 --gofmt
check "go-test --gofmt: a container gone with its input unread is none either" ge_ends_said 0 141 --gofmt
rm -f "$REPO/zz_ends.go"

ge_init() { # SCRIPT: every test container it starts, race passes, whole run and selections
  local r
  for r in cp engine holder 0 1 select; do
    fake_reset
    echo "$REPO" >"$FAKE/volume_checkout"
    if [ "$r" = select ]; then bash "$1" -run TestFoo; else LEM_GO_TEST_RACE="$r" bash "$1"; fi >/tmp/ge.out 2>&1
    grep '^run .*--name lem-go-test-' "$FAKE/calls" | grep -- ' --init ' >/dev/null || return 1
  done
  fake_reset
  bash "$1" ./internal/control/web/test/ >/tmp/ge.out 2>&1
  grep '^run .* node --test ' "$FAKE/calls" | grep -- ' --init ' >/dev/null
}
check "go-test: every test container runs under an init, which a kill reaches" ge_init scripts/go-test.sh
for n in 1 2 3; do
  awk -v n="$n" '/docker run (--rm )?--init/ && ++k == n {sub(/ --init/, "")} {print}' scripts/go-test.sh >scripts/go-test-planted.sh
  check "go-test guard: container $n without it fails" eval '! cmp -s scripts/go-test.sh scripts/go-test-planted.sh && ! ge_init scripts/go-test-planted.sh'
done
rm -f scripts/go-test-planted.sh
fake_reset
