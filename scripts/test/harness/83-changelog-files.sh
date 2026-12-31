#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# changelog.sh in a real repository.
CF=/tmp/cf
rm -rf "$CF" && mkdir -p "$CF/scripts" "$CF/changelog.d"
cp scripts/changelog.sh "$CF/scripts/"
cf_git() { PATH=/usr/bin:/bin git -C "$CF" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null 2>&1; }
cf() { (cd "$CF" && PATH=/usr/bin:/bin bash scripts/changelog.sh "$@") >/tmp/cf.out 2>&1; }
cf_refused() { ! cf "${@:2}" && grep -qF -- "$1" /tmp/cf.out; } # WORDS, its arguments
cf_file() { printf '%s\n' "${@:2}" >"$CF/changelog.d/$1.md"; } # NAME, then its lines
cf_commit() { cf_git add -A && cf_git commit -qm "$1"; }
printf '# Changelog\n\n## [Unreleased]\n\nIn changelog.d/.\n\n## [0.3.2] - 2026-12-28\n\n### Fixed\n\n- A window stays closed.\n' >"$CF/CHANGELOG.md"
cf_git init -q -b main && cf_file a-c '### Security' '' '- A hole is closed.' '' '### Added' '' '- A new page,' '  in two lines.' && cf_commit base
for b in b a; do cf_git switch -q -c "fix/$b" main && cf_file "fix-$b" '### Fixed' '' "- What $b mended." && cf_commit "$b"; done
cf_git switch -q main
check "changelog: two changes from one base merge with no conflict" eval 'cf_git merge -q --no-ff -m b fix/b && cf_git merge -q --no-ff -m a fix/a'
CF_JOINED=$'### Added\n\n- A new page,\n  in two lines.\n\n### Fixed\n\n- What a mended.\n- What b mended.\n\n### Security\n\n- A hole is closed.'
check "changelog: it joins the files by section, then by name" eval 'cf && [ "$(cat /tmp/cf.out)" = "$CF_JOINED" ]'
(export GIT_COMMITTER_DATE='2026-12-30T22:13:53 -0800' && cf_git tag -a v0.3.3 -m v0.3.3)
cf_file fix-later '### Fixed' '' '- Merged after the tag.' && cf_commit later
sed "/^## \[0.3.2\]/,\$d" "$CF/CHANGELOG.md" >/tmp/cf.want
printf '## [0.3.3] - 2026-12-31\n\n%s\n\n' "$CF_JOINED" >>/tmp/cf.want
sed -n "/^## \[0.3.2\]/,\$p" "$CF/CHANGELOG.md" >>/tmp/cf.want
check "changelog: a release writes the tag's section byte for byte, dated in UTC" eval 'cf v0.3.3 && cmp "$CF/CHANGELOG.md" /tmp/cf.want'
check "changelog: and leaves what merged after the tag" eval '[ "$(ls "$CF/changelog.d")" = fix-later.md ]'
check "changelog: a release already written is refused" cf_refused 'has a section for 0.3.3' v0.3.3
cf_git reset -q --hard && cf_file fix-a '### Fixed' '' '- What a mended.' '- And since.'
check "changelog: a file edited after the tag is refused, not lost" cf_refused 'edited after v0.3.3' v0.3.3
cf_git reset -q --hard
check "changelog: a tag that is not here is refused" cf_refused 'no tag v9.9.9' v9.9.9
cf_file bad '### Mended' '' '- A line.'
check "changelog: a section that is none is refused" cf_refused 'changelog.d/bad.md:1: not "### Added"'
cf_file bad '- A line.'
check "changelog: an entry with no section is refused" cf_refused 'changelog.d/bad.md:1: not "### Added"'
rm "$CF/changelog.d/bad.md" && sed -i 's/^In changelog.d.*/### Fixed\n\n- An entry of before./' "$CF/CHANGELOG.md"
check "changelog: an entry in CHANGELOG.md itself is refused, naming it" cf_refused 'line 7: - An entry of before.'

cf_wired() { sed -n '/^  static:$/,/^  [a-z]/p' "$1" | grep -xF '        run: ./scripts/changelog.sh' >/dev/null; }
check "changelog: gate.yml's static job runs it on every event" cf_wired .github/workflows/gate.yml
sed '/run: .\/scripts\/changelog.sh$/d' .github/workflows/gate.yml >/tmp/cf-gate.yml
check "changelog wiring guard: a gate.yml without it fails" not cf_wired /tmp/cf-gate.yml
check "changelog: gate.sh runs it too" grep -q '^  scripts/changelog.sh >>' scripts/gate.sh
