#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 32: check-docs and check-pr-title.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 32. scripts/check-docs.sh: what a document names is there ------------------------
# DIR mode over a planted tree: a passing README, then one line at a time
# that must fail, each naming the file and line.
T=/tmp/ht/docs
key='RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA'
rm -rf "$T" && mkdir -p "$T/scripts" "$T/docs"
printf '#!/bin/sh\ncase "$1" in --fast | -g) ;; esac\necho "$RUN_X"\n' >"$T/scripts/run.sh"
chmod +x "$T/scripts/run.sh"
printf '#!/bin/sh\n' >"$T/scripts/plain.sh"
printf 'untrusted comment: minisign public key 7203A5CFE7822481\n%s\n' "$key" >"$T/lem-release.pub"
printf '# A\n\n## Some heading\n' >"$T/docs/a.md"
cat >"$T/README.md" <<EOF
# Readme

\`\`\`bash
scripts/run.sh --fast             # an option the script has
RUN_X=1 scripts/run.sh -g x -- --other   # after --, another program's
scripts/run.sh && gh pr view 1
\`\`\`

See [the heading](docs/a.md#some-heading), [this one](#readme), \`docs/a.md\`, \`scripts/\`
and [the site](https://lem.gg/x). Key ID 7203A5CFE7822481: \`$key\`.
EOF
check "check-docs: commands, options, links, paths and the key that are there pass" \
  bash scripts/check-docs.sh "$T"
good="$(cat "$T/README.md")"
refused() { # name, the README's one line
  printf '%s\n' "$2" >"$T/README.md"
  local out rc=0
  out="$(bash scripts/check-docs.sh "$T" 2>&1)" || rc=$?
  check "check-docs: $1 fails, naming the file and line" \
    bash -c '[ "$1" = 1 ] && grep -q "^README.md:1: " <<<"$2"' _ "$rc" "$out"
}
refused "a command the repository cannot run (gh pr merge)" '`gh pr merge 7 --merge` queues it.'
refused "a script that does not exist" 'Run `scripts/gone.sh`.'
refused "a script named in prose that does not exist" 'scripts/gone.sh does it.'
refused "a script that is not executable" 'Run `scripts/plain.sh`.'
refused "an option the script does not have" 'Run `scripts/run.sh --slow`.'
refused "an option after an earlier command" 'Run `cd x && scripts/run.sh --fast --slow`.'
refused "a variable nothing reads" 'Run `NOPE_VAR=1 scripts/run.sh`.'
refused "a link to a file that is not there" 'See [it](docs/b.md).'
refused "a link to a heading that is not there" 'See [it](docs/a.md#other-heading).'
refused "a link to a heading of its own that is not there" 'See [it](#nowhere).'
refused "a path in backquotes that is not there" 'It is in `docs/missing.md`.'
refused "another minisign key" 'Key: `RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQB`'
refused "another key ID" 'The key ID is 0123456789ABCDEF.'
printf '%s\n' "$good" >"$T/README.md"
printf '%s\n' 'Paths that look like it in code are not links: `[a-z](x)` and a lone `scripts/run.sh --fast`.' >>"$T/README.md"
check "check-docs: a link's look-alike inside backquotes passes" bash scripts/check-docs.sh "$T"
rm -rf "$T"

# ---- scripts/check-pr-title.sh: `area: what changed` ----------------------------------
for t in "engine: a restart keeps the shell" "control plane: one pane" "install, release: plain comments" \
  "ci: a; dashboard: b" "deps: Bump the go group"; do
  check "check-pr-title: \"$t\" passes" bash scripts/check-pr-title.sh "$t"
done
for t in "Fix the terminal" "Engine: a restart" "engine:a restart" "engine: " "" \
  "Comments say why in their own words: engine" $'engine: a\nsecond line'; do
  check "check-pr-title: \"${t//$'\n'/\\n}\" fails" bash -c '! bash scripts/check-pr-title.sh "$1" 2>/dev/null' _ "$t"
done
