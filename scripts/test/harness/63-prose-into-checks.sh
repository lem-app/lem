#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The checks that hold what AGENTS.md would otherwise have to say.
PC=/tmp/ht/prose

# ---- check-docs.sh: the size of what every session is made to read ----
pc_tree() { rm -rf "$PC" && mkdir -p "$PC/scripts" "$PC/web" "$PC/.cursor/rules" "$PC/docs" && echo '# Readme' >"$PC/README.md"; }
pc_bytes() { head -c "$2" /dev/zero | tr '\0' a >"$PC/$1"; } # FILE BYTES
pc_docs() { bash "${PC_SCRIPT:-scripts/check-docs.sh}" "$PC" >/tmp/pc.out 2>&1; }
pc_over() { ! pc_docs && grep -q "^$1:1: $2 bytes of instructions to agents" /tmp/pc.out && grep -q 'turn a rule into a check' /tmp/pc.out; }
pc_tree; pc_bytes AGENTS.md 3096; printf '@AGENTS.md\n' >"$PC/CLAUDE.md"
check "check-docs passes: instructions to agents at their limit" pc_docs
pc_bytes AGENTS.md 3097
check "check-docs refuses: a byte over it, and says what to do" pc_over AGENTS.md 3108
sed 's/^AGENT_BYTES=.*/AGENT_BYTES=9999/' scripts/check-docs.sh >/tmp/pc-docs.sh
check "check-docs passes: the same tree without the limit" eval 'PC_SCRIPT=/tmp/pc-docs.sh pc_docs'
pc_tree; pc_bytes AGENTS.md 2000; pc_bytes web/CLAUDE.md 2000
check "check-docs refuses: the rest of it moved to a directory's own file" pc_over AGENTS.md 4000
pc_tree; pc_bytes AGENTS.md 2000; mkdir -p "$PC/.claude/skills/s"; pc_bytes .claude/skills/s/SKILL.md 9000
mkdir -p "$PC/internal/x/testdata" && pc_bytes internal/x/testdata/CLAUDE.md 9000; pc_bytes .cursor/rules/a.mdc 9000
check "check-docs passes: a skill, another tool's rules and a test's CLAUDE.md, which no session here is given" pc_docs
pc_tree; pc_bytes AGENTS.md 2000; pc_bytes docs/guide.md 9000
check "check-docs passes: a long document that no session is made to read" pc_docs

pc_tree; pc_bytes AGENTS.md 2000; mkdir -p "$PC/web/dir"; ln -s dir "$PC/web/CLAUDE.md"
pc_link() {
  local git="env PATH=/usr/bin:/bin git -C $PC"
  $git init -q && $git add -A && (cd "$PC" && PATH=/usr/bin:/bin bash /work/repo/scripts/check-docs.sh) >/tmp/pc.out 2>&1
  ! grep -q 'Is a directory' /tmp/pc.out && grep -q '^check-docs: ' /tmp/pc.out
}
check "check-docs: a tracked link to a folder is no document" pc_link

# ---- host-guard.sh: no bind mount of the checkout (/work/repo here) ----
pc_table() {
  local verdict cmd rc
  while read -r verdict cmd; do
    bash scripts/hooks/host-guard.sh --command "$cmd" >/dev/null 2>&1
    rc=$?
    case "$verdict" in
      block) check "host guard refuses: $cmd" test "$rc" = 2 ;;
      allow) check "host guard allows: $cmd" test "$rc" = 0 ;;
    esac
  done
}
pc_table <<'EOF'
block docker run --rm -v "$PWD:/w" -w /w node:24 npm test
block docker run --rm -v $(pwd):/w debian ls
block docker run --rm -v .:/w debian ls
block docker run --rm -v ./web/dashboard/src:/src:ro debian ls
block docker run --rm --mount type=bind,src=/work/repo,dst=/w debian ls
block docker run --rm -v /work/repo/.worktrees/x:/w debian ls
block docker run --rm -v /work:/w debian ls
allow docker run --rm -v /work/repository:/w debian ls
allow docker run --rm -v /tmp/x:/x debian ls
allow docker run --rm -v /dev/null:/dev/null debian ls
allow docker run --rm -v web:/w debian ls
allow tar -c web | docker run --rm -i debian tar -t
allow cd /tmp/x && docker run --rm -v $PWD:/w debian ls
allow cd /tmp/x && docker run --rm -v "$(pwd)":/w debian ls
allow cd /tmp/x && docker run --rm -v .:/w debian ls
allow cd "$(mktemp -d)" && docker run --rm -v $PWD:/w debian ls
allow (cd /tmp/x; docker run --rm -v $PWD:/w debian ls)
allow pushd /tmp/x && docker run --rm -v ./out:/w debian ls
block cd /tmp/x && docker run --rm -v /work/repo:/w debian ls
block cd /tmp/x && cd /work/repo/web && docker run --rm -v $PWD:/w debian ls
block (cd /tmp/x && ls); docker run --rm -v $PWD:/w debian ls
block pushd /tmp/x && popd && docker run --rm -v $PWD:/w debian ls
block cd web && docker run --rm -v ..:/w debian ls
block S=/work/repo; docker run --rm -v $S:/w debian ls
EOF
pc_from() { (cd /tmp && bash /work/repo/scripts/hooks/host-guard.sh --command "$1" >/dev/null 2>&1; echo $?); }
check "host guard, from elsewhere: refuses after a cd into the checkout" test "$(pc_from 'cd /work/repo && docker run -v $PWD:/w debian')" = 2
check "host guard, from elsewhere: allows its own directory" test "$(pc_from 'docker run -v $PWD/x:/w debian')" = 0
rm -rf /tmp/pc-main && mkdir -p /tmp/pc-main/.worktrees/x/scripts && cp -r scripts/hooks /tmp/pc-main/.worktrees/x/scripts/
pc_hook() { bash "/tmp/pc-main/.worktrees/x/scripts/hooks/$1" --command "docker run -v $2:/w debian" >/dev/null 2>&1; echo $?; }
check "host guard, a worktree's own copy: refuses the main checkout" test "$(pc_hook host-guard.sh /tmp/pc-main/web)" = 2
check "host guard, a worktree's own copy: refuses another worktree" test "$(pc_hook host-guard.sh /tmp/pc-main/.worktrees/y)" = 2
sed '/REPO_DIR" = \/ /d' scripts/hooks/host-guard.sh >/tmp/pc-main/.worktrees/x/scripts/hooks/m.sh
check "host guard: allowed without the rule" test "$(pc_hook m.sh /tmp/pc-main/web)" = 0

# ---- gate.sh: which change an independent review reads ----
pc_gate() { # FLAG PATH...: the review's line
  local flag="$1"
  shift
  printf '%s\n' "$@" >/tmp/pc-files
  # shellcheck disable=SC2086
  bash scripts/gate.sh $flag --dry-run --files /tmp/pc-files | grep '^==> an independent review'
}
PC_SAYS='==> an independent review reads this change before it merges:'
for f in internal/cp/auth/auth.go internal/protocol/permit.go internal/engine/host/conn.go internal/control/web/app-frame.js \
  web/dashboard/src/runtime/focus-guard.ts web/dashboard/src/lock/chain.ts web/dashboard/src/api/wire.ts install.sh .github/workflows/gate.yml scripts/hooks/host-guard.sh; do
  check "gate --dry-run: an independent review for $f" test "$(pc_gate "" "$f" docs/x.md)" = "$PC_SAYS $f"
done
check "gate --quick: says it too" test "$(pc_gate --quick internal/cp/auth/auth.go)" = "$PC_SAYS internal/cp/auth/auth.go"
check "gate --dry-run: names three and counts the rest" \
  test "$(pc_gate "" internal/cp/a.go internal/cp/b.go internal/cp/c.go internal/cp/d.go internal/cp/e.go)" = "$PC_SAYS internal/cp/a.go, internal/cp/b.go, internal/cp/c.go and 2 more"
mkdir -p /tmp/pc-bin
cat >/tmp/pc-bin/git <<'EOF'
#!/bin/sh
case "$1" in
  rev-parse) echo /work/repo ;;
  merge-base) echo base ;;
  diff) case "$*" in *" -z "*) printf 'internal/cp/auth/\303\251.go\0' ;; *) echo '"internal/cp/auth/\\303\\251.go"' ;; esac ;;
  ls-files) case "$*" in *" -z "*) printf 'install.sh\0' ;; *) echo install.sh ;; esac ;;
esac
EOF
chmod +x /tmp/pc-bin/git
pc_own() { PATH="/tmp/pc-bin:$PATH" bash scripts/gate.sh "$@" --dry-run 2>/dev/null | grep '^==> an independent review'; }
check "gate --dry-run, no list given: what the checkout changes, untracked included, by its name" \
  test "$(pc_own)" = "$PC_SAYS internal/cp/auth/"$'\303\251'".go, install.sh"
check "gate --quick: the same" test "$(pc_own --quick)" = "$PC_SAYS internal/cp/auth/"$'\303\251'".go, install.sh"
rm /tmp/pc-bin/git
check "gate --dry-run: none for layout, copy and documents" \
  test -z "$(pc_gate "" web/dashboard/src/components/AccountMenu.tsx web/dashboard/src/lib/format.ts README.md)"

# ---- lib/build.sh: room on the disk before a build ----
mkdir -p /tmp/pc-bin
printf '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "/dev/x 99 9 %s 9%% /"\n' '$PC_FREE_KB' >/tmp/pc-bin/df
chmod +x /tmp/pc-bin/df
pc_build() { # FREE-GB [VAR=value...]
  local gb="$1"
  shift
  fake_reset
  env -u LEM_DISK_MIN PATH="/tmp/pc-bin:$PATH" PC_FREE_KB="$((gb * 1048576))" "$@" \
    bash -c 'unset LEM_BUILDER; . scripts/lib/build.sh; lem_builder' >/dev/null 2>/tmp/pc.err
}
pc_full() { ! pc_build 9 && grep -q '^lem: 9 GB free on /' /tmp/pc.err && grep -q 'e2e-clean.sh --mine --yes.*LEM_DISK_MIN=<GB>' /tmp/pc.err && ! grep -q '^buildx create' "$FAKE/calls"; }
check "disk: 9 GB free: no builder is made, and what frees room is named" pc_full
pc_room() { pc_build 10; ! grep -q 'GB free' /tmp/pc.err; }
check "disk: 10 GB free is room" pc_room
pc_runner() { pc_build 1 GITHUB_ACTIONS=true; ! grep -q 'GB free' /tmp/pc.err; }
check "disk: a hosted runner is not asked, so the gate cannot turn on it" pc_runner

# ---- prose-report.sh: counts against a base, and work that is due ----
PC_REPORT=/tmp/pc-report
pr_git() { PATH=/usr/bin:/bin git -C "$PC_REPORT" -c user.name=t -c user.email=t@t "$@" >/dev/null 2>&1; }
rm -rf "$PC_REPORT" && PATH=/usr/bin:/bin git init -q -b main "$PC_REPORT" && mkdir -p "$PC_REPORT/scripts" "$PC_REPORT/cmd" "$PC_REPORT/internal/control/web/vendor"
cp scripts/prose-report.sh "$PC_REPORT/scripts/"
printf '# Changelog\n\n## [Unreleased]\n\n## [0.2.3] - 2026-01-01\n' >"$PC_REPORT/CHANGELOG.md"
printf 'abc\n' >"$PC_REPORT/AGENTS.md"
printf '// one\npackage main\n' >"$PC_REPORT/cmd/a.go"
printf '// theirs\n' >"$PC_REPORT/internal/control/web/vendor/x.js"
pr_git add -A && pr_git commit -qm base && pr_git switch -q -c feat
printf 'abcdef\n' >"$PC_REPORT/AGENTS.md"
printf '// one\n// two (delete after v0.2)\npackage main\n\n// Remove this after v0.3.\nvar x = 1 // no comment line\n' >"$PC_REPORT/cmd/a.go"
pr_git commit -qam change
(cd "$PC_REPORT" && PATH=/usr/bin:/bin bash scripts/prose-report.sh main) >/tmp/pr.out 2>&1
check "prose report: runs" test "$?" = 0
check "prose report: a document's bytes and their change" grep -qxF '| AGENTS.md | 7 | +3 |' /tmp/pr.out
check "prose report: comment lines, their change and share" grep -qxF '| Go | 3 | +2 | 50.0% |' /tmp/pr.out
check "prose report: vendored files are not counted" grep -qxF "| the frames' JavaScript | 0 | +0 | 0.0% |" /tmp/pr.out
check "prose report: what was to go after a version that is out" grep -qxF -- '- `cmd/a.go:2` (after v0.2)' /tmp/pr.out
check "prose report: not what waits for a later one" test "$(grep -c 'a.go:5' /tmp/pr.out)" = 0
check "prose report: in the summary of the gate's run" \
  grep -qxF '        run: ./scripts/prose-report.sh >>"$GITHUB_STEP_SUMMARY"' .github/workflows/gate.yml
rm -rf "$PC" "$PC_REPORT" /tmp/pc-main /tmp/pc-bin
