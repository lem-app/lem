#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# check-released-notes.sh in a real repository, as #1160 and #1168 met: a
# change is written while its section is Unreleased, and main cuts a release
# out of that section.
RN=/tmp/rn
rm -rf "$RN"
mkdir -p "$RN/scripts"
cp scripts/check-released-notes.sh "$RN/scripts/"
rn_git() { PATH=/usr/bin:/bin git -C "$RN" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null 2>&1; }
rn_exits() { # STATUS, then the script's arguments
  local want="$1" rc=0
  shift
  (cd "$RN" && PATH="${RN_PATH:-/usr/bin:/bin}" GITHUB_ACTIONS='' GITHUB_EVENT_NAME="${RN_EVENT:-}" bash scripts/check-released-notes.sh "$@") >/tmp/rn.out 2>&1 || rc=$?
  [ "$rc" = "$want" ]
}
rn_commit() { # NAME, then what the changelog has: opened (the change's line), cut (the release)
  local fixed=$'### Fixed\n\n- A refused connection gives its place back.\n'
  {
    printf '# Changelog\n\n## [Unreleased]\n\n'
    [ "$2" != cut ] || printf '%s\n## [0.3.3] - 2026-12-30\n\n' "$fixed"
    printf '### Added\n\n- A saved screen.\n\n### Changed\n\n'
    [ "$2" != opened ] || echo '- A page opens in your browser.'
    printf -- '- A program reaches the edges.\n- A terminal keeps its last screen.\n\n'
    [ "$2" = cut ] || printf '%s\n' "$fixed"
    printf '## [0.3.2] - 2026-12-28\n\n### Fixed\n\n- A window that is colsed stays closed.\n\n'
    echo '[0.3.2]: https://example.invalid/v0.3.2'
  } >"$RN/CHANGELOG.md"
  rn_git add -A && rn_git commit -qm "$1"
}
rn_git init -q -b main && rn_commit base '' && rn_git tag before
rn_git switch -q -c opener && rn_commit opener opened
check "released notes: a line added under Unreleased passes" rn_exits 0 before
rn_git switch -q -c cut before && rn_commit cut cut
check "released notes: the cut of a release out of Unreleased passes" rn_exits 0 before
rn_git tag released

check "released notes: git merges the older change into the release with no conflict" rn_git merge -q --no-ff -m opener opener
rn_named() {
  local at
  rn_exits 1 released &&
    at="$(sed -n 's/^  under 0\.3\.3, added at line \([0-9]*\): - A page opens in your browser\.$/\1/p' /tmp/rn.out)" && [ -n "$at" ] &&
    [ "$(sed -n "${at}p" "$RN/CHANGELOG.md")" = '- A page opens in your browser.' ] &&
    [ "$(grep -c '^  under ' /tmp/rn.out)" = 1 ] &&
    grep -qF 'move it to changelog.d/<branch>.md' /tmp/rn.out
}
check "released notes: that merge is refused, naming the line, its release and what to do" rn_named
check "released notes: held against main and not the queue's entry before, it would pass" rn_exits 0 before

rn_edited() { # NAME SED, on the released changelog and not committed
  rn_git switch -q --detach -f released && sed -i "$2" "$RN/CHANGELOG.md"
  check "released notes: $1 is refused" eval '! rn_git diff --quiet && rn_exits 1 released'
}
rn_edited "a typo mended in an old release" 's/colsed/closed/'
check "released notes: it names the line as it was too" grep -qxF '  under 0.3.2, gone: - A window that is colsed stays closed.' /tmp/rn.out
rn_edited "a line taken out of a release" '/A saved screen/d'
rn_edited "a release's date changed" 's/2026-12-28/2026-12-29/'
rn_edited "a release's heading taken out" '/^## \[0\.3\.3\]/d'
rn_git switch -q --detach -f released && rm "$RN/CHANGELOG.md"
check "released notes: the changelog taken out is refused" rn_exits 1 released
rn_git switch -q --detach -f released && echo '[0.3.3]: https://example.invalid/v0.3.3' >>"$RN/CHANGELOG.md"
check "released notes: a release's link added passes" rn_exits 0 released
rn_edited "a space put at the end of a line" 's/stays closed\.$/& /'
rn_spacing() {
  grep -qxF '  under 0.3.2, gone, only its spacing differs: "- A window that is colsed stays closed."' /tmp/rn.out &&
    grep -qx '  under 0\.3\.2, added at line [0-9]*, only its spacing differs: "- A window that is colsed stays closed\. "' /tmp/rn.out
}
check "released notes: it says that only the spacing differs, and shows it" rn_spacing

rn_git switch -q --detach -f released && rn_git merge -q --no-ff -m opener opener
mkdir -p "$RN/broken"
for tool in sed cut awk diff; do
  rm -f "$RN"/broken/*
  printf '#!/bin/sh\nexit 2\n' >"$RN/broken/$tool" && chmod +x "$RN/broken/$tool"
  check "released notes: with $tool failing, no pass" eval '! RN_PATH="$RN/broken:/usr/bin:/bin" rn_exits 0 released'
done
rn_base="$(PATH=/usr/bin:/bin git -C "$RN" rev-parse released)"
check "released notes: in the queue, the entry before is the base" eval 'RN_EVENT=merge_group rn_exits 1 "$rn_base"'
rn_git update-ref refs/remotes/origin/main before
check "released notes: in the queue, no base is no pass, though there is a main to merge with" eval 'rn_exits 0 && RN_EVENT=merge_group rn_exits 2'
check "released notes: in the queue, a base that is no full commit is no pass" eval 'RN_EVENT=merge_group rn_exits 2 before'
rn_git update-ref -d refs/remotes/origin/main
rn_git switch -q --detach -f released && sed -i '/^## \[[0-9]/d' "$RN/CHANGELOG.md" && rn_git commit -qam undated && rn_git tag undated
check "released notes: a base with no dated release is no pass: its headings are not read as they are written" rn_exits 2 undated
rn_git rm -q CHANGELOG.md && rn_git commit -qm none && rn_git tag none
check "released notes: a base with no changelog is no pass" rn_exits 2 none
check "released notes: no such revision is no pass" rn_exits 2 nosuch
check "released notes: no origin/main to merge with is no pass" rn_exits 2

rn_wired() { # gate.yml
  local job
  job="$(sed -n '/^  static:$/,/^  [a-z]/p' "$1")"
  [ "$(grep -A3 '(scripts/check-released-notes.sh)$' <<<"$job" | tail -n 3)" = "$(printf '        env:\n          QUEUE_BASE: ${{ github.event.merge_group.base_sha }}\n        run: ./scripts/check-released-notes.sh ${QUEUE_BASE:+"$QUEUE_BASE"}')" ]
}
check "released notes: gate.yml's static job runs it on every event, in the queue against the entry before" rn_wired .github/workflows/gate.yml
sed 's/ ${QUEUE_BASE:+"$QUEUE_BASE"}$//' .github/workflows/gate.yml >/tmp/rn-gate.yml
check "released notes wiring guard: a queue run held against main fails" not rn_wired /tmp/rn-gate.yml
check "released notes: gate.sh runs it too" grep -q '^  scripts/check-released-notes.sh >>' scripts/gate.sh
