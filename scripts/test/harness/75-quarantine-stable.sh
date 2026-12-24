#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# scripts/release/quarantine.sh with a made-up GitHub: a stable tag waits for a
# quarantined test whose cause may be the product; a candidate's does not.
QS=/tmp/quarantine-stable
QS_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
QS_ID="runtime › webkit › a.spec.ts › x"
rm -rf "$QS" && mkdir -p "$QS/bin" "$QS/lists" "$QS/scripts/release"
cp scripts/release/candidate.sh scripts/release/quarantine.sh "$QS/scripts/release/"
/usr/bin/git init -q "$QS" && /usr/bin/git -C "$QS" remote add origin https://github.com/lem-app/lem.git
cat >"$QS/bin/gh" <<'SH'
#!/usr/bin/env bash
set -o pipefail
Q=/tmp/quarantine-stable
echo "$*" >>"$Q/calls"
[ "$GH_REPO" = lem-app/lem ] || exit 1
shift
while [ $# -gt 0 ]; do case "$1" in --jq) jq="$2"; shift 2 ;; --paginate) shift ;; *) path="${1##*/}"; kind="${1%/*}"; shift ;; esac; done
case "$kind" in
  *git/trees) [ ! -e "$Q/lists/$path.down" ] || exit 1; jq -n --arg r "$path" --argjson has "$([ -e "$Q/lists/$path" ] && echo true || echo false)" '{truncated: false, tree: [{path: "README.md", sha: "0"}, (select($has) | {path: "quarantine.json", sha: $r})]}' ;;
  *git/blobs) jq -n --rawfile l "$Q/lists/$path" '{content: ($l | @base64)}' ;;
  *) jq -R '{sha: .}' "$Q/commits" | jq -s . ;;
esac | jq -r "$jq"
SH
printf '#!/bin/sh\n[ "$*" != "-u +%%F" ] || { echo 2026-12-23; exit; }\nexec /usr/bin/date "$@"\n' >"$QS/bin/date"
chmod +x "$QS/bin/gh" "$QS/bin/date"
qs_e() { jq -nc --arg id "${3:-$QS_ID}" --arg cause "$1" --arg until "${2:-2027-01-06}" '[{$id, since: "2026-12-23", $until, issue: 900, $cause}]'; }
qs_at() { printf '%s\n' "$2" >"$QS/lists/$1"; } # REF LIST
qs() { (cd "$QS" && : >calls && PATH="$QS/bin:/usr/bin:/bin" GITHUB_ACTIONS='' bash "scripts/release/${QS_SCRIPT:-quarantine.sh}" "${1:-v0.3.0}" "$QS_SHA") >"$QS/out" 2>&1; }
qs_no() { # NAME WORDS SED: refused with those words, and let through once SED has the rule out
  QS_WORDS="$2"
  check "stable tag refused: $1" eval '! qs && grep -qF -- "$QS_WORDS" "$QS/out"'
  sed "$3" "$QS/scripts/release/quarantine.sh" >"$QS/scripts/release/mutant.sh"
  check "stable tag guard: $1, let through without the rule" eval '! cmp -s "$QS/scripts/release/quarantine.sh" "$QS/scripts/release/mutant.sh" && QS_SCRIPT=mutant.sh qs'
}
QS_CAUSE='s/if \.cause != "test" then/if false then/'

qs_at main '[]' && qs_at "$QS_SHA" '[]' && : >"$QS/commits"
check "stable tag: nothing quarantined, it goes" qs
for c in product unknown; do
  qs_at main "$(qs_e "$c")" && qs_at "$QS_SHA" "$(qs_e "$c")"
  qs_no "a quarantined test whose cause is $c" "$QS_ID (#900): its cause is $c. Find it" "$QS_CAUSE"
  check "a candidate's tag goes: the same test, cause $c, and GitHub is not asked" eval 'qs v0.3.0-rc.1 && [ ! -s "$QS/calls" ]'
done
qs_at "$QS_SHA" '[]'
qs_no "a test quarantined on main since the commit" "its cause is unknown" "$QS_CAUSE"
qs_at main "$(qs_e unknown | jq -c 'map(del(.cause))')"
qs_no "an entry that gives no cause" "its cause is unknown" "$QS_CAUSE"
qs_at main "$(qs_e test)" && qs_at "$QS_SHA" "$(qs_e unknown)"
check "stable tag: the cause is the test, as main says since: it goes" qs
qs_at main "$(qs_e test 2026-12-22)"
qs_no "a quarantined test past its date, its cause the test" "it is past its date, 2026-12-22" 's/if (\.until \/\/ "") < $today then/if false then/'
qs_at main "$(qs_e test 2026-12-23)"
check "stable tag: on its last day it is not past it" qs

# Off main's list, still on the commit's.
qs_at main '[]' && qs_at c1 '[]' && qs_at c2 "$(qs_e product)" && qs_at c3 "$(qs_e test)" && printf 'c1\nc2\nc3\n' >"$QS/commits"
qs_no "mended on main since, the product at fault" "off main's list since with the cause product" 's/^    \[ "$cause" = test \] ||/    true ||/'
qs_at c2 "$(qs_e test)" && qs_at c3 "$(qs_e product)"
check "stable tag: off main's list since, the test at fault by main's last word: it goes" qs
: >"$QS/commits"
check "stable tag refused: off main's list, and nothing says why" eval '! qs && grep -qF "off main'"'"'s list since with the cause unknown" "$QS/out"'

# What cannot be read holds it back.
qs_at main '[]' && qs_at "$QS_SHA" '[]'
for r in main "$QS_SHA"; do
  touch "$QS/lists/$r.down"
  check "stable tag refused: ${r:0:4}'s list cannot be read" eval '! qs && grep -qF "'"$r"''"'"'s quarantine.json (gh api): refusing" "$QS/out"'
  rm "$QS/lists/$r.down"
done
qs_at main '{'
check "stable tag refused: main's list is not one" eval '! qs && grep -qF "cannot read main'"'"'s quarantine.json" "$QS/out"'
rm "$QS/lists/main"
check "stable tag refused: main has no list" eval '! qs && grep -qF "cannot read main'"'"'s quarantine.json" "$QS/out"'
qs_at main '[]' && rm "$QS/lists/$QS_SHA"
check "stable tag: a commit from before there was a list had none quarantined" qs
check "a tag that is no release's is refused" eval '! qs v0.3 && grep -qF "not a release tag: v0.3" "$QS/out"'

qs_wired() { # release-check.yml: both ways to a release wait for it
  local job
  job="$(sed -n '/^  quarantine:$/,$p' "$1")"
  [ "$(grep -cxF '    needs: [full-green, candidate, quarantine]' "$1")" = 2 ] &&
    grep -qxF '        run: bash scripts/release/quarantine.sh "$TAG" "$SHA"' <<<"$job" &&
    ! grep -qE '^ +(if|continue-on-error):' <<<"$job"
}
check "release-check.yml: a stable tag waits for scripts/release/quarantine.sh" qs_wired .github/workflows/release-check.yml
sed 's/candidate, quarantine\]/candidate]/' .github/workflows/release-check.yml >"$QS/check.yml"
check "release-check.yml guard: a job that does not wait for it is caught" eval '[ -s "$QS/check.yml" ] && ! qs_wired "$QS/check.yml"'
