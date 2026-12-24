#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# scripts/release/quarantine.sh on histories of its own: a stable tag waits for a
# quarantined test whose cause may be the product; a candidate's does not.
QS=/tmp/quarantine-stable QS_REPO="$PWD"
QS_ID="runtime › webkit › a.spec.ts › x"
rm -rf "$QS" && mkdir -p "$QS/bin"
printf '#!/bin/sh\n[ "$*" != "-u +%%F" ] || { echo 2026-12-23; exit; }\nexec /usr/bin/date "$@"\n' >"$QS/bin/date"
chmod +x "$QS/bin/date"
qs_g() { /usr/bin/git -C "$QS/origin" -c user.name=t -c user.email=t@example.invalid "$@"; }
qs_e() { jq -nc --arg id "${3:-$QS_ID}" --arg cause "$1" --arg until "${2:-2027-01-06}" '[{$id, since: "2026-12-23", $until, issue: 900, $cause}]'; }
QS_N=0
qs_put() { # LIST [GIT COMMIT FLAG]: a commit with that list, or - for none, a minute after the one before
  QS_N=$((QS_N + 1))
  if [ "$1" = - ]; then rm -f "$QS/origin/quarantine.json"; else printf '%s\n' "$1" >"$QS/origin/quarantine.json"; fi
  qs_g add -A
  GIT_AUTHOR_DATE="@$((1766400000 + QS_N * 60)) +0000" GIT_COMMITTER_DATE="@$((1766400000 + QS_N * 60)) +0000" qs_g commit -q --allow-empty -m "c$QS_N" ${2:+"$2"}
}
qs_land() { # BRANCH LIST: main takes it in a merge, with that list
  qs_g switch -q main && { qs_g merge -q --no-ff --no-commit "$1" >/dev/null 2>&1 || true; }
  qs_put "$2"
}
qs_new() { rm -rf "$QS/origin" "$QS/clone" && /usr/bin/git init -q -b main "$QS/origin" && echo x >"$QS/origin/README.md"; }
qs_main() { # LIST...: main's history, the first of them the release's commit
  qs_new && qs_put "$1" && QS_SHA="$(qs_g rev-parse HEAD)"
  shift
  while [ $# -gt 0 ]; do qs_put "$1"; shift; done
}
qs_clone() { rm -rf "$QS/clone" && /usr/bin/git clone -q "$@" "file://$QS/origin" "$QS/clone"; }
qs() { # [TAG]
  [ -d "$QS/clone" ] || qs_clone || return 1
  (cd "$QS/clone" && PATH="$QS/bin:/usr/bin:/bin" GITHUB_ACTIONS='' bash "${QS_SCRIPT:-$QS_REPO/scripts/release/quarantine.sh}" "${1:-v0.3.0}" "$QS_SHA") >"$QS/out" 2>&1
}
qs_no() { # NAME WORDS SED: refused with those words, and let through once SED has the rule out
  QS_WORDS="$2"
  check "stable tag refused: $1" eval '! qs && grep -qF -- "$QS_WORDS" "$QS/out"'
  sed "$3" scripts/release/quarantine.sh >"$QS/mutant.sh"
  check "stable tag guard: $1, let through without the rule" eval '! cmp -s scripts/release/quarantine.sh "$QS/mutant.sh" && QS_SCRIPT="$QS/mutant.sh" qs'
}
QS_CAUSE='s/if \.cause != "test" then/if false then/'

qs_main '[]' '[]'
check "stable tag: nothing quarantined, it goes" qs
for c in product unknown; do
  qs_main "$(qs_e "$c")"
  qs_no "a quarantined test whose cause is $c" "$QS_ID (#900): its cause is $c. Find it" "$QS_CAUSE"
  mv "$QS/origin" "$QS/gone"
  check "a candidate's tag goes: the same test, cause $c, and origin is not asked" qs v0.3.0-rc.1
  mv "$QS/gone" "$QS/origin"
done
qs_main '[]' "$(qs_e unknown)"
qs_no "a test quarantined on main since the commit" "its cause is unknown" "$QS_CAUSE"
qs_main '[]'
check "stable tag: the clone is up to date, and it goes" qs
qs_put "$(qs_e unknown)"
sed 's/^  git fetch .*/  :/' scripts/release/quarantine.sh >"$QS/mutant.sh"
check "stable tag guard: a test quarantined on main since the clone last fetched, let through without the rule" eval '! cmp -s scripts/release/quarantine.sh "$QS/mutant.sh" && QS_SCRIPT="$QS/mutant.sh" qs'
check "stable tag refused: a test quarantined on main since the clone last fetched" eval '! qs && grep -qF "its cause is unknown" "$QS/out"'
qs_main '[]' "$(qs_e unknown | jq -c 'map(del(.cause))')"
qs_no "an entry that gives no cause" "its cause is unknown" "$QS_CAUSE"
qs_main "$(qs_e unknown)" "$(qs_e test)"
check "stable tag: the cause is the test, as main says since: it goes" qs
qs_main '[]' "$(qs_e test 2026-12-22)"
qs_no "a quarantined test past its date, its cause the test" "it is past its date, 2026-12-22" 's/if (\.until \/\/ "") < $today then/if false then/'
qs_main '[]' "$(qs_e test 2026-12-23)"
check "stable tag: on its last day it is not past it" qs

# Off main's list since the commit: main's own last word, on each time a test was there.
QS_LAST='s/| select(\.cause != "test")/| select(false)/' QS_SINCE='s/^  since=.*/  since=""/' QS_CUT="cut a new candidate from a later commit of main"
qs_main "$(qs_e test)" "$(qs_e product)" '[]'
qs_no "mended on main since, the product at fault" "it left main's list with the cause product" "$QS_LAST"
qs_main "$(qs_e product)" "$(qs_e test)" '[]'
check "stable tag: off main's list since, the test at fault by main's last word: it goes" qs
qs_main '[]' "$(qs_e product)"
qs_no "quarantined after the candidate, the product at fault" "$QS_ID (#900): its cause is product" "$QS_CAUSE"
for c in product unknown; do
  qs_main '[]' "$(qs_e "$c")" '[]'
  qs_no "quarantined after the candidate with the cause $c, and off again" "it left main's list with the cause $c" "$QS_SINCE"
  check "stable tag refused: and it says to $QS_CUT, cause $c" eval '! qs && grep -qF "$QS_CUT, and as v0.3.0 cannot move once it is pushed, a tag that is out already needs the next version" "$QS/out"'
done
qs_main "$(qs_e product)" '[]'
qs_no "on the candidate's list, and mended on main" "it left main's list with the cause product" "$QS_LAST"
qs_main "$(qs_e product)" '[]' "$(qs_e test)"
qs_no "mended on main, and on the list again as the test's fault" "it left main's list with the cause product" "$QS_SINCE"
qs_main - "$(qs_e product)" '[]'
qs_no "a candidate from before there was a list, then quarantined and mended" "it left main's list with the cause product" "$QS_SINCE"
qs_main '[]' "$(qs_e product)" "$(qs_e test)" '[]'
check "stable tag: quarantined after the candidate, shown to be the test, and off: it goes" qs
qs_main "$(qs_e product)" '[]' '[]' && QS_SHA="$(qs_g rev-parse HEAD)" && qs_put '[]'
check "stable tag: off the list before the candidate, which has the mend: it goes" qs
qs_main "$(qs_e product)"
qs_g switch -qc mended && qs_put "$(qs_e test)" && qs_put '[]' && qs_land mended '[]'
qs_no "the cause became the test only inside the pull request that took it off" "with the cause product" 's/ --first-parent//'
QS_Y="$(qs_e test 2027-01-06 y)"
qs_main "$(qs_e test)"
qs_g branch other && qs_put "$(qs_e product)" && qs_put '[]'
qs_g switch -q other && qs_put "$(jq -c --argjson y "$QS_Y" '. + $y' <<<"$(qs_e test)")" && qs_land other "$QS_Y"
qs_no "main said product, and a branch cut before that still says test" "with the cause product" "$QS_LAST"
qs_main '[]' && qs_g switch -qc aside && qs_put "$(qs_e test)" && QS_SHA="$(qs_g rev-parse HEAD)" && qs_g switch -q main
qs_no "a list main never had, whatever it says of the cause" "it left main's list with the cause unknown" 's/map(\.cause = "unknown")/./'

# What cannot be read holds it back.
qs_main "$(qs_e product)" "$(qs_e test)" '[]' && qs_clone --depth 2
check "stable tag refused: a shallow clone, which lacks main's history" eval '! qs && grep -qF "git fetch --unshallow origin" "$QS/out"'
qs_main '[]' && qs_clone && mv "$QS/origin" "$QS/gone"
check "stable tag refused: main cannot be fetched" eval '! qs && grep -qF "cannot fetch main from origin: refusing" "$QS/out"'
rm -rf "$QS/gone"
qs_main '[]' && QS_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
check "stable tag refused: a commit this clone does not have" eval '! qs && grep -qF "cannot read $QS_SHA'"'"'s quarantine.json: refusing" "$QS/out"'
qs_main '[]' '{'
check "stable tag refused: main's list is not one" eval '! qs && grep -qF "cannot read main'"'"'s quarantine.json" "$QS/out"'
qs_main "$(qs_e test)" '{' '[]'
check "stable tag refused: a list in main's history is not one" eval '! qs && grep -qF "a candidate cut from a later commit of main clears this" "$QS/out"'
qs_put '[]' && QS_SHA="$(qs_g rev-parse HEAD)"
check "stable tag: and a candidate from after it goes" qs
qs_main '[]' -
check "stable tag refused: main has no list" eval '! qs && grep -qF "cannot read main'"'"'s quarantine.json" "$QS/out"'
qs_main - '[]'
check "stable tag: a commit from before there was a list had none quarantined" qs
check "a tag that is no release's is refused" eval '! qs v0.3 && grep -qF "not a release tag: v0.3" "$QS/out"'

qs_wired() { # release-check.yml: both ways to a release wait for it
  local job
  job="$(sed -n '/^  quarantine:$/,$p' "$1")"
  grep -qxF '          fetch-depth: 0' <<<"$job" &&
    [ "$(grep -cxF '    needs: [full-green, candidate, quarantine]' "$1")" = 2 ] &&
    grep -qxF '        run: bash scripts/release/quarantine.sh "$TAG" "$SHA"' <<<"$job" &&
    ! grep -qE '^ +(if|continue-on-error):' <<<"$job"
}
check "release-check.yml: a stable tag waits for scripts/release/quarantine.sh" qs_wired .github/workflows/release-check.yml
sed 's/fetch-depth: 0/fetch-depth: 1/' .github/workflows/release-check.yml >"$QS/check.yml"
check "release-check.yml guard: a checkout without main's history is caught" eval '[ -s "$QS/check.yml" ] && ! qs_wired "$QS/check.yml"'
sed 's/candidate, quarantine\]/candidate]/' .github/workflows/release-check.yml >"$QS/check.yml"
check "release-check.yml guard: a job that does not wait for it is caught" eval '[ -s "$QS/check.yml" ] && ! qs_wired "$QS/check.yml"'
