#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# suites PATH...: what a change of those paths runs, sorted, one line.
CP=/tmp/cp
mkdir -p "$CP"
suites() {
  printf '%s\n' "$@" >"$CP/files"
  bash scripts/ci-paths.sh --files "$CP/files" >"$CP/plan" || return
  grep -qx 'plan_ok=true' "$CP/plan" && sed -n 's/^suites=//p' "$CP/plan" | tr ' ' '\n' | sort | paste -sd' '
}
runs() { # the suites, then paths: those and no other
  [ "$(suites "${@:2}")" = "$(tr ' ' '\n' <<<"$1" | sort | paste -sd' ')" ]
}
has() { [[ " $(suites "${@:2}") " == *" $1 "* ]]; }
out() { printf '%s\n' "${@:2}" >"$CP/files"; bash scripts/ci-paths.sh --files "$CP/files" | sed -n "s/^$1=//p"; }

check "ci-paths: documents run nothing" runs "" docs/operations/deploy.md CONTRIBUTING.md docs/assets/lem-black.svg
check "ci-paths: ... and there is nothing to build" test "$(out build docs/a.md)" = false
check "ci-paths: README.md and docs/protocol run Go, whose tests read them" eval 'runs go README.md && runs go docs/protocol/messages.md'
check "ci-paths: the notices, shipped in every tarball, run the bundle and the installers" eval 'runs "bundle installer" THIRD_PARTY_NOTICES.md && runs "bundle installer" LICENSE'
check "ci-paths: a dashboard page: its check, the runtime in Chromium, the smoke lane" runs "web page smoke" web/dashboard/src/components/MachineView.tsx
check "ci-paths: a component of the design system: as a dashboard page" runs "web page smoke" web/design-system/react/button.tsx
check "ci-paths: ... its tests and its catalog, which no build has: its check alone" \
  eval 'runs web web/design-system/test/menu.test.tsx && runs web web/design-system/catalog/stories/Button.stories.tsx'
check "ci-paths: CI, a script or an image: Go, the harness tests, the smoke lane" \
  eval 'for f in .github/workflows/release-check.yml scripts/gate.sh docker/go.Dockerfile .claude/settings.json; do runs "go harness smoke" "$f" || exit 1; done'
for f in web/dashboard/src/lock/core.ts web/dashboard/src/components/lock/standing.ts web/dashboard/src/test-lock.ts web/dashboard/src/lock/moves.test.ts web/dashboard/src/machine/link.ts web/dashboard/src/machine/operate.ts web/dashboard/src/api/operations.ts web/dashboard/src/App.tsx web/dashboard/src/runtime/connection.ts scripts/lock-same.sh \
  web/dashboard/faults/lock.json web/dashboard/scripts/faults.mjs web/tests-runtime/tests/specs/lock-store.spec.ts protocol/vectors/lock-moves-v1.json internal/control/web/lem-protocol.js; do
  check "ci-paths: $f puts the planted faults to the tests of Lock" has lock-net "$f"
done
for f in web/dashboard/src/components/MachineView.tsx web/pnpm-lock.yaml cmd/lem/main.go internal/cp/live/x.go internal/control/web/term.js scripts/lib/build.sh; do
  check "ci-paths: $f does not" not has lock-net "$f"
done
check "ci-paths: a change gets the suites of all its paths" runs "go web page smoke" README.md web/dashboard/src/components/MachineView.tsx
check "ci-paths: the Chromium lanes take the smoke lane's place" runs "web harness e2e samesite go page" e2e/tests/specs/sharing.spec.ts web/dashboard/src/components/MachineView.tsx README.md
check "ci-paths: a release carries the unit templates" eval 'for f in internal/units/lem-engine.service internal/units/gg.lem.engine.plist; do has installer "$f" && has macos "$f" || exit 1; done'
check "ci-paths: the calls get their jobs as lists, by what tells them apart" \
  eval '[ "$(out e2e internal/protocol/lock/x.go)" = '"'"'["smoke","lock:1/6 lock:2/6 lock:3/6","lock:4/6 lock:5/6 lock:6/6"]'"'"' ] && [ "$(out go README.md)" = '"'"'["go","go (slow packages)"]'"'"' ] && [ "$(out runtime README.md)" = "[]" ] && [ "$(out macos_installer install.sh | jq length)" = 3 ]'
check "ci-paths: --jobs names them as GitHub does" eval '[ "$(printf "README.md\n" >"$CP/files"; bash scripts/ci-paths.sh --jobs --files "$CP/files")" = "$(printf "go / go\ngo / go (slow packages)")" ]'
mkdir -p web/tests-runtime/tests/specs && : >web/tests-runtime/tests/specs/cp-new.spec.ts
check "ci-paths: a runtime spec runs its burn-in" runs "web burn-in" web/tests-runtime/tests/specs/cp-new.spec.ts
rm web/tests-runtime/tests/specs/cp-new.spec.ts
check "ci-paths: ... and one that is gone has nothing to repeat" runs web web/tests-runtime/tests/specs/cp-new.spec.ts

# A draft's part of a plan: what the table's `draft` line names, of what the
# change needs, and no more.
drafts() { # the suites, then paths
  printf '%s\n' "${@:2}" >"$CP/files"
  [ "$(bash scripts/ci-paths.sh --draft --files "$CP/files" | sed -n 's/^suites=//p' | tr ' ' '\n' | sort | paste -sd' ')" = "$1" ]
}
check "ci-paths --draft: a change of everything: Go, the dashboard's check, the harness tests, the smoke lane" \
  drafts "go harness race-cp race-engine race-holder smoke web" scripts/ci-table.txt
check "ci-paths --draft: a page: no browser's shards" drafts "smoke web" web/dashboard/src/components/MachineView.tsx
check "ci-paths --draft: a document: nothing" drafts "" docs/a.md
check "ci-paths --draft: a path of no class is refused as ever" eval 'echo newdir/x >"$CP/files"; ! bash scripts/ci-paths.sh --draft --files "$CP/files" 2>/dev/null | grep plan_ok >/dev/null'
check "ci-paths: the plan says which it is" eval 'echo README.md >"$CP/files"; bash scripts/ci-paths.sh --draft --files "$CP/files" | grep -x quick=true >/dev/null && bash scripts/ci-paths.sh --files "$CP/files" | grep -x quick=false >/dev/null'
# queue-entries.sh and queue.sh hold a run to --jobs, which is never a part.
check "ci-paths --jobs: every job of the change, not a draft's" \
  eval 'echo scripts/ci-table.txt >"$CP/files"; [ "$(bash scripts/ci-paths.sh --jobs --files "$CP/files" | wc -l)" -ge 50 ] && [ "$(bash scripts/ci-paths.sh --draft --jobs --files "$CP/files" | wc -l)" = 9 ]'

# A path no class matches is no plan, and the refusal says what to do.
refused() { ! suites "$@" >"$CP/out" 2>"$CP/err" && ! grep -q plan_ok "$CP/out"; }
for f in newdir/file.txt pkg/new/thing.go attic.txt internal/new/x.go web/dashboard/new/x.ts web/dashboard/src/new/x.ts web/dashboard/src/components/new/X.tsx \
  web/dashboard/src/components/workspace/new/x.ts; do
  check "ci-paths: $f, of no class, is refused" refused "$f"
done
check "ci-paths: ... beside a path that has one too" refused docs/a.md newdir/file.txt
check "ci-paths: ... naming the path, the table and what to do" grep -q 'no class in scripts/ci-table.txt matches newdir/file.txt. Add its path' "$CP/err"
sed '0,/  echo "ci-paths: no class/s/  echo "ci-paths: no class/  K=2; return 0; &/' scripts/ci-paths.sh >scripts/cp-mutant.sh
cp_mutant() { ! cmp -s scripts/ci-paths.sh scripts/cp-mutant.sh && printf 'newdir/x\n' >"$CP/files" && bash scripts/cp-mutant.sh --files "$CP/files" 2>/dev/null | grep -x plan_ok=true >/dev/null; }
check "ci-paths guard: with that control taken out it would pass" cp_mutant
rm scripts/cp-mutant.sh

# A table that cannot be read whole is no plan either.
bad_table() { # sed script on the table
  sed "$1" scripts/ci-table.txt >"$CP/table"
  ! cmp -s scripts/ci-table.txt "$CP/table" && printf 'docs/a.md\n' >"$CP/files" &&
    ! CI_TABLE="$CP/table" bash scripts/ci-paths.sh --files "$CP/files" 2>/dev/null | grep plan_ok >/dev/null
}
check "ci-paths: a table with a line of no kind is refused" bad_table '$a\klass x open - ^x$'
check "ci-paths: ... a class of no known kind" bad_table 's/^\(class lock  *\)security/\1secure/'
check "ci-paths: ... a class that asks for a suite there is none of" bad_table 's/^\(class docs  *open  *\)-/\1lokc/'
check "ci-paths: ... or for one that runs on main alone" bad_table 's/^\(class docs  *open  *\)-/\1verdict/'
check "ci-paths: ... a pattern that is none" bad_table '$a\class x open - ^(x$'
check "ci-paths: ... no line for a draft" bad_table '/^draft /d'
check "ci-paths: ... or one with a suite there is none of" bad_table 's/^draft web/draft wbe/'
check "ci-paths: ... no job at all" bad_table '/^job /d; s/^\(class [^ ]* *[a-z]* *\)[^ ]*/\1-/'

# A rename lists both paths (--no-renames), in a real repository.
CP_GIT=/tmp/cp-git
gitr() { /usr/bin/git -C "$CP_GIT" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
mkdir -p "$CP_GIT/internal/cp/x" "$CP_GIT/docs" "$CP_GIT/scripts"
gitr init -q
cp scripts/ci-table.txt "$CP_GIT/scripts/"
echo 'package x' >"$CP_GIT/internal/cp/x/x.go"
echo '# notes' >"$CP_GIT/docs/notes.md"
gitr add -A && gitr commit -q -m base
gitr mv internal/cp/x/x.go docs/x.md
gitr commit -q -m 'move out of internal/'
in_git() { (cd "$CP_GIT" && PATH=/usr/bin:/bin LC_ALL=C.UTF-8 bash /work/repo/scripts/ci-paths.sh "$@") | sed -n 's/^suites=//p'; }
check "ci-paths: a rename out of the control plane still runs its suites" test "$(in_git HEAD^ HEAD)" = "$(out suites internal/cp/x/x.go)"
gitr mv docs/notes.md attic.txt
gitr commit -q -m 'rename to an unknown path'
check "ci-paths: a rename to a path of no class is refused" test -z "$(in_git HEAD^ HEAD 2>/dev/null)"
# A name git would put in quotes is read as it is.
CP_PAGE="$(out suites web/dashboard/src/components/Cafe.tsx)"
mkdir -p "$CP_GIT/web/dashboard/src/components" && echo x >"$CP_GIT/web/dashboard/src/components/Caf"$'\303\251\\".tsx'
gitr add -A && gitr commit -q -m 'a name with more than ASCII, a quote and a backslash'
check "ci-paths: a name git quotes gets the plan of its folder" test "$(in_git HEAD^ HEAD)" = "$CP_PAGE"
gitr update-ref refs/remotes/origin/main HEAD~1
check "ci-paths: ... in a checkout too" test "$(in_git)" = "$CP_PAGE"
gitr reset -q --soft HEAD~1 && gitr rm -q -r --cached web
check "ci-paths: ... and not yet added" test "$(in_git)" = "$CP_PAGE"
odd() { # name: the suites of a commit that adds it
  gitr reset -q --hard && gitr clean -qfd && mkdir -p "$(dirname "$CP_GIT/$1")" && echo x >"$CP_GIT/$1" && gitr add -A && gitr commit -q -m odd
  in_git HEAD^ HEAD 2>/dev/null
}
check "ci-paths: a line break in a name does not make two of it, each with a class" test -z "$(odd $'a.md\ninternal/cp/a.go')"
check "ci-paths: a name that is not UTF-8 gets the plan of its folder" test "$(odd $'internal/cp/\377.go')" = "$(out suites internal/cp/a.go)"
check "ci-paths: an unknown base fails, with no plan" test -z "$(in_git no-such-base HEAD 2>/dev/null)"

# What queue.sh orders by.
sorted_as() { printf '%s\n' "$2" >"$CP/files"; [ "$(bash scripts/ci-paths.sh --classify "$CP/files")" = "$1 $2" ]; }
for c in "docs docs/a.md" "tests web/dashboard/src/lib/a.test.ts" "reviewed web/dashboard/src/lock/a.test.ts" "tests quarantine.json" "code web/dashboard/src/components/MachineView.tsx" \
  "reviewed internal/cp/auth/auth.go" "reviewed internal/control/web/draw.js" "ci scripts/gate.sh" "ci scripts/ci-table.txt" "ci .github/workflows/e2e.yml"; do
  check "ci-paths --classify: ${c#* } is ${c% *}" sorted_as "${c% *}" "${c#* }"
done

# The table's dashboard tests and check-rules.mjs's TEST_ONLY_ERE (a POSIX ERE,
# which JavaScript reads the same) give each path the same verdict.
TO_ERE="$(sed -n "s/^const TEST_ONLY_ERE = '\(.*\)';\$/\1/p" web/dashboard/scripts/check-rules.mjs | sed 's/\\\\/\\/g')"
check "ci-paths: check-rules.mjs's TEST_ONLY_ERE is found" test -n "$TO_ERE"
same_verdict() {
  local rules=no table=no
  if [[ "${1#web/dashboard/}" =~ $TO_ERE ]]; then rules=yes; fi
  if runs web "$1" || runs "web lock-net" "$1"; then table=yes; fi
  [ "$rules" = "$table" ]
}
for f in src/App.test.tsx src/a/b/c.test.ts src/test-utils.tsx src/test-x.ts src/test-.ts src/x/test-y.ts src/x.test.js \
  src/x.test.ts.snap src/x.test src/test-utils.css src/xtest-a.ts src/lib/a.ts src/pages/a.test.tsx src/a.test.tsx/b.ts \
  src/a.spec.ts; do
  check "ci-paths: the table and check-rules agree on web/dashboard/$f" same_verdict "web/dashboard/$f"
done
