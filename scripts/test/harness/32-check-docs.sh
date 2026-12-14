#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 32: check-docs and check-pr-title.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 32. scripts/check-docs.sh: what a document names is there ------------------------
# A planted tree: a passing README, then one planted line at a time that
# must fail with its reason. DIR mode, then git mode (what CI runs).
T=/tmp/ht/docs
key='RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA'
docs_tree() {
  rm -rf "$T" && mkdir -p "$T/scripts" "$T/docs" "$T/deploy/bin"
  cat >"$T/scripts/run.sh" <<'EOF'
#!/bin/sh
# --hidden is only in this comment, and so is $HIDDEN_VAR.
case "$1" in --fast | -g) ;; *) echo "unknown option $1" >&2; exit 2 ;; esac
echo "$RUN_X"
git rev-parse --show-toplevel | cut -d/ -f1
cat stack/compose.yaml
EOF
  printf '#!/bin/sh\npnpm exec playwright test "$@"\n' >"$T/scripts/pw.sh"
  printf '#!/bin/sh\ngo test -count=1 "$@"\n' >"$T/scripts/gt.sh"
  printf '#!/bin/sh\nsh scripts/pw.sh --project=chromium "$@"\n' >"$T/scripts/hop.sh"
  printf '#!/bin/bash\nfiles=("$@")\necho "${FAM_A:-} ${FAM_B:-} ${FAM_C:-}"\n' >"$T/scripts/files.sh"
  mkdir -p "$T/stack" "$T/far"
  printf 'x: ${NEAR_VAR:-}\n' >"$T/stack/compose.yaml"
  printf 'package far\n\nvar p = os.Getenv("FAR_VAR")\n' >"$T/far/x_test.go"
  cat >"$T/scripts/fwd.sh" <<'EOF'
#!/bin/sh
case "$1" in --own) shift ;; esac
exec other "$@"
EOF
  cat >"$T/deploy/bin/lem-x" <<'EOF'
#!/bin/sh
case "${1:-}" in --yes | '') ;; *) echo "usage: lem-x [--yes]" >&2; exit 2 ;; esac
EOF
  chmod +x "$T/scripts/"*.sh "$T/deploy/bin/lem-x"
  printf '#!/bin/sh\n' >"$T/scripts/plain.sh"
  printf 'set TXT_VAR to $TXT_VAR\n' >"$T/notes.txt"
  printf 'untrusted comment: minisign public key 7203A5CFE7822481\n%s\n' "$key" >"$T/lem-release.pub"
  printf '%s\n' '# A' '## Some heading' '## Dup' '## Dup' '## 🚀 Launch' '## See [the docs](a.md) `here`' >"$T/docs/a.md"
  cat >"$T/README.md" <<EOF
# Readme

\`\`\`bash
scripts/run.sh [--fast]           # an option the script parses, in brackets
RUN_X=1 scripts/run.sh -g x -- --other   # after --, another program's
scripts/fwd.sh --own -g x --repeat-each=3   # a script that hands its arguments on
deploy/bin/lem-x --yes
\`\`\`

See [the heading](docs/a.md#some-heading), [the second](docs/a.md#dup-1), [the rocket](docs/a.md#-launch),
[the link](docs/a.md#see-the-docs-here), [this one](#readme), \`docs/a.md\`, \`scripts/\`
and [the site](https://lem.gg/x). Key ID 7203A5CFE7822481: \`$key\`.
EOF
}
docs_tree
good="$(cat "$T/README.md")"
check "check-docs: commands, options, links, paths and the key that are there pass" \
  bash scripts/check-docs.sh "$T"
passes() { # name, a line added to the good README
  printf '%s\n%s\n' "$good" "$2" >"$T/README.md"
  check "check-docs: $1 passes" bash scripts/check-docs.sh "$T"
}
refused() { # name, the README's text, the reason the output must give
  printf '%s\n' "$2" >"$T/README.md"
  local out rc=0
  out="$(bash scripts/check-docs.sh "$T" 2>&1)" || rc=$?
  check "check-docs: $1 fails, with its reason" \
    bash -c '[ "$1" = 1 ] && grep -qF "README.md:$3: $4" <<<"$2"' _ "$rc" "$out" "${4:-1}" "$3"
}
passes "a second command after && or |, with options of its own" '`scripts/run.sh --fast && gh pr view --web | less -R`'
passes "a link's look-alike in backquotes" 'Not links: `[a-z](x)`, ``[b](y)``.'
refused "a command the repository cannot run (gh pr merge)" '`gh pr merge 7 --merge` queues it.' \
  '"gh pr merge": the repository allows no auto-merge'
refused "a script that does not exist" 'Run `scripts/gone.sh`.' "scripts/gone.sh does not exist"
refused "a script named in prose that does not exist" 'scripts/gone.sh does it.' "scripts/gone.sh does not exist"
refused "a script by a relative path that does not exist" 'Run ../scripts/gone.sh.' "../scripts/gone.sh does not exist"
refused "a script that is not executable" 'Run `scripts/plain.sh`.' "scripts/plain.sh is not executable"
refused "an option the script does not parse" 'Run `scripts/run.sh --slow`.' "scripts/run.sh parses no option --slow"
refused "an option in brackets" 'Run `scripts/run.sh [--bogus]`.' "scripts/run.sh parses no option --bogus"
refused "an option in quotes" 'Run `scripts/run.sh "--bogus"`.' "scripts/run.sh parses no option --bogus"
refused "an option only a comment of the script names" 'Run `scripts/run.sh --hidden`.' "scripts/run.sh parses no option --hidden"
refused "an option a forwarder's caller does not parse, on a script that forwards nothing" \
  'Run `scripts/run.sh --repeat-each=3`.' "scripts/run.sh parses no option --repeat-each"
refused "an option of a deploy/bin command" 'Run `deploy/bin/lem-x --bogus`.' "deploy/bin/lem-x parses no option --bogus"
refused "an option after an earlier command" 'Run `cd x && scripts/run.sh --fast --slow`.' "scripts/run.sh parses no option --slow"
refused "an option in a double-backquoted span" 'Run ``scripts/run.sh --bogus``.' "scripts/run.sh parses no option --bogus"
refused "an option in a ~~~ block" $'~~~\nscripts/run.sh --bogus\n~~~' "scripts/run.sh parses no option --bogus" 2
refused "an option on a continued line" $'```\nscripts/run.sh \\\n  --bogus\n```' "scripts/run.sh parses no option --bogus" 2
refused "a variable nothing reads" 'Run `NOPE_VAR=1 scripts/run.sh`.' "NOPE_VAR: neither scripts/run.sh nor what it runs reads it"
refused "a variable on the line before, continued" $'```\nNOPE_VAR=1 \\\n  scripts/run.sh\n```' "NOPE_VAR: neither scripts/run.sh nor what it runs reads it" 2
refused "a variable only a comment names" 'Run `HIDDEN_VAR=1 scripts/run.sh`.' "HIDDEN_VAR: neither scripts/run.sh nor what it runs reads it"
refused "a variable only a text file names" 'Run `TXT_VAR=1 scripts/run.sh`.' "TXT_VAR: neither scripts/run.sh nor what it runs reads it"
refused "an unknown option to a script that forwards to Playwright" 'Run `scripts/pw.sh --nope`.' \
  "scripts/pw.sh parses no option --nope, nor does the program it hands its arguments to"
refused "an unknown option to a script that forwards to go test" 'Run `scripts/gt.sh --nope`.' \
  "scripts/gt.sh parses no option --nope, nor does the program it hands its arguments to"
refused "an unknown option through a script that forwards to another" 'Run `scripts/hop.sh --nope`.' \
  "scripts/hop.sh parses no option --nope, nor does the program it hands its arguments to"
refused "an option to a script that keeps its arguments as files" 'Run `scripts/files.sh --bogus`.' "scripts/files.sh parses no option --bogus"
refused "an option the script's code uses but its arguments do not take" 'Run `scripts/run.sh --show-toplevel`.' "scripts/run.sh parses no option --show-toplevel"
refused "a short option the script's code uses but its arguments do not take" 'Run `scripts/run.sh -d`.' "scripts/run.sh parses no option -d"
refused "a variable only code the script does not run reads" 'Run `FAR_VAR=1 scripts/run.sh`.' "FAR_VAR: neither scripts/run.sh nor what it runs reads it"
refused "an exported variable of a family nothing reads" 'Run `export FAM_NOPE=1; scripts/run.sh`.' "FAM_NOPE: no code reads it"
refused "a bare variable of a family nothing reads, in backquotes" 'Set `FAM_NOPE`.' "FAM_NOPE: no code reads it"
refused "a variable of a family nothing reads, as an assignment in prose" 'Set `FAM_NOPE=1`.' "FAM_NOPE: no code reads it"
passes "options a forwarding script's program takes" '`scripts/pw.sh -g x --repeat-each=3`, `scripts/gt.sh -run T -v`, `scripts/hop.sh -g x`'
passes "a variable code the script runs reads" '`NEAR_VAR=1 scripts/run.sh`, `FAM_A=1`'
passes "a relative path after a cd" '`cd web && ../scripts/run.sh --fast`'
refused "a link to a file that is not there" 'See [it](docs/b.md).' "link docs/b.md: no such file"
refused "a link to a heading that is not there" 'See [it](docs/a.md#other-heading).' "link docs/a.md#other-heading: no such heading"
refused "a link past the last repeat of a heading" 'See [it](docs/a.md#dup-2).' "link docs/a.md#dup-2: no such heading"
refused "a link to a heading of its own that is not there" 'See [it](#nowhere).' "link #nowhere: no such heading"
refused "a path in backquotes that is not there" 'It is in `docs/missing.md`.' "docs/missing.md does not exist"
refused "another minisign key" 'Key: `RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQB`' "minisign key RWSB"
refused "another key ID" 'The key ID is 0123456789ABCDEF.' "key ID 0123456789ABCDEF is not lem-release.pub's"
printf '%s\n' "$good" >"$T/README.md"
mkdir -p "$T/web" && printf '{}\n' >"$T/web/package-lock.json"
out="$(bash scripts/check-docs.sh "$T" 2>&1)" && rc=0 || rc=$?
check "check-docs: an npm lockfile fails, with its reason" \
  bash -c '[ "$1" = 1 ] && grep -qF "web/package-lock.json:1: an npm or yarn lockfile" <<<"$2"' _ "$rc" "$out"

# Git mode: the tracked documents of a scratch repository, its own modes
# (a script committed without x), what it ignores (run output).
docs_tree
printf 'scripts/out/\n' >"$T/.gitignore"
printf '%s\n' "$good" 'Its log is in `scripts/out/run.log`.' >"$T/README.md"
cp scripts/check-docs.sh "$T/scripts/"
dgit() { (cd "$T" && PATH=/usr/bin:/bin git "$@") >/dev/null 2>&1; }
gitdocs() { (cd "$T" && PATH=/usr/bin:/bin bash scripts/check-docs.sh 2>&1); }
dgit init -q && dgit add -A
check "check-docs (git): the tracked documents, and an ignored run output, pass" gitdocs
printf '%s\n' 'Run `scripts/run.sh [--bogus]` and `scripts/plain.sh`.' >"$T/README.md"
chmod +x "$T/scripts/plain.sh" # on disk only: the index keeps it without x
dgit add README.md
out="$(gitdocs)" && rc=0 || rc=$?
check "check-docs (git): an option, and a script committed without x, fail with their reasons" \
  bash -c '[ "$1" = 1 ] && grep -qF "README.md:1: scripts/run.sh parses no option --bogus" <<<"$2" &&
    grep -qF "README.md:1: scripts/plain.sh is not executable" <<<"$2"' _ "$rc" "$out"
rm -rf "$T"

# ---- scripts/check-pr-title.sh: `area: what changed` ----------------------------------
for t in "engine: a restart keeps the shell" "control plane: one pane" "install, release: plain comments" \
  "ci: a; dashboard: b" "deps: Bump the go group" 'Revert "engine: a restart"' 'Revert "Revert "ci: a""'; do
  check "check-pr-title: \"$t\" passes" bash scripts/check-pr-title.sh "$t"
done
for t in "Fix the terminal" "Engine: a restart" "engine:a restart" "engine: " "" \
  "Comments say why in their own words: engine" 'Revert "Fix it"' 'Revert engine: a' $'engine: a\nsecond line'; do
  check "check-pr-title: \"${t//$'\n'/\\n}\" fails" bash -c '! bash scripts/check-pr-title.sh "$1" 2>/dev/null' _ "$t"
done
