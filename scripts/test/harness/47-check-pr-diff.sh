#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# check-pr-diff.sh and check-test-waits.sh in a real repository: main is the
# base, each case a commit on top of it, checked against main.
CD=/tmp/cd
cd_git() { PATH=/usr/bin:/bin git -C "$CD" -c user.name=t -c user.email=t@t "$@" >/dev/null 2>&1; }
cd_reset() {
  rm -rf "$CD"
  PATH=/usr/bin:/bin git init -q -b main "$CD"
  cp -r "$REPO/scripts" "$CD/"
  cd_git add -A && cd_git commit -qm base && cd_git switch -q -c feat
}
cd_commit() { # MESSAGE FILE...: each FILE gets a line, then one commit
  local m="$1" f
  shift
  for f in "$@"; do mkdir -p "$CD/$(dirname "$f")"; echo x >>"$CD/$f"; done
  cd_git add -f -A && cd_git commit -qm "$m"
}
pd() { (cd "$CD" && PATH=/usr/bin:/bin bash "${PD_SCRIPT:-scripts/check-pr-diff.sh}" main) >/tmp/cd.out 2>&1; }
pd_case() { # VERDICT NAME MESSAGE FILE...
  local v="$1" name="$2"
  shift 2
  cd_reset && cd_commit "$@"
  if [ "$v" = pass ]; then check "check-pr-diff passes: $name" pd; else check "check-pr-diff refuses: $name" eval '! pd'; fi
}
pd_case refuse "a committed *.local.md" "docs: x" docs/HANDOFF.local.md
pd_case refuse "a *.local.md anywhere" "docs: x" notes.local.md
pd_case refuse "a file under docs/*.local/" "docs: x" docs/private.local/a.txt
pd_case refuse "the workbench page" "docs: x" LEM_Workbench_02.html
pd_case pass "docs/local.md and a .local.mdx are not the maintainer's" "docs: x" docs/local.md docs/a.local.mdx
pd_case refuse "an email address in a message" "fix: thanks a.person@example.org" a.txt
pd_case refuse "a sign-off with a person's address" "$(printf 'fix: x\n\nSigned-off-by: A Person <ap@example.org>')" a.txt
pd_case refuse "a co-author who is a person" "$(printf 'fix: x\n\nCo-Authored-By: A Person <ap@example.org>')" a.txt
pd_case refuse "the attribution's address in prose" "fix: write to noreply@anthropic.com" a.txt
pd_case pass "the attribution lines" "$(printf 'fix: x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01abc')" a.txt
pd_case pass "Dependabot's sign-off" "$(printf 'deps: bump\n\nSigned-off-by: dependabot[bot] <support@github.com>')" a.txt
pd_case pass "the project's security mailbox" "docs: security@lem.gg answers reports" a.txt
pd_case pass "a scoped package is no address" "deps: bump @types/node@26.6.5" a.txt
pd_case pass "the attribution in another case" "$(printf 'fix: x\n\nCo-authored-by: Claude Opus 5.5 <noreply@anthropic.com>')" a.txt
pd_case pass "a URL's userinfo is no address" "fix: refuse http://host:8080@evil.example as a target" a.txt
pd_case refuse "an address in angle brackets" "fix: from Someone <someone@example.org>." a.txt
pd_case refuse "a mailto: address" "docs: write to mailto:someone@example.org" a.txt
pd_case refuse "an address in square brackets" "docs: [someone@example.org]" a.txt
pd_case refuse "an address in bold" "docs: **someone@example.org**" a.txt
pd_case pass "the ssh remote form" "ci: clone git@github.com:o/r.git" a.txt
pd_case pass "user@host after ssh" "ops: ssh deploy@host.example uptime" a.txt
pd_case pass "user@host after scp" "ops: scp admin@host.example:/tmp/x ." a.txt
cd_reset && cd_commit "fix: from someone@example.org" a.txt
check "check-pr-diff: says how to reword a pushed commit" eval '! pd && grep -q "git push --force-with-lease" /tmp/cd.out'
cd_reset && cd_commit "fix: one" a.txt && cd_commit "fix: two, from b@example.org" b.txt && cd_commit "fix: three" c.txt
check "check-pr-diff refuses: an address in any commit of the branch, not only its head" eval '! pd && grep -q "fix: two" /tmp/cd.out'
# Without each rule, the case passes.
pd_mutant() { # NAME SED MESSAGE FILE...
  local name="$1" expr="$2"
  shift 2
  cd_reset && cd_commit "$@"
  sed "$expr" "$CD/scripts/check-pr-diff.sh" >"$CD/scripts/m.sh"
  cmp -s "$CD/scripts/check-pr-diff.sh" "$CD/scripts/m.sh" && { bad "check-pr-diff mutant $name: nothing changed"; return; }
  check "check-pr-diff: refused with its rule ($name)" eval '! pd'
  check "check-pr-diff: passes without its rule ($name)" eval 'PD_SCRIPT=scripts/m.sh pd'
}
pd_mutant "local files" 's/^      fail=1$/      :/' "docs: x" docs/HANDOFF.local.md
pd_mutant "email" 's/^  if grep -qE "\$EMAIL" <<<"\$msg"; then/  if false; then/' "fix: from a@example.org" a.txt

# check-test-waits.sh: new lines only, a poll loop or a reason passes.
tw() { (cd "$CD" && PATH=/usr/bin:/bin bash "${TW_SCRIPT:-scripts/check-test-waits.sh}" main) >/tmp/cd.out 2>&1; }
tw_case() { # VERDICT NAME FILE CONTENT (added on feat)
  cd_reset
  mkdir -p "$CD/$(dirname "$3")"
  printf '%b' "$4" >>"$CD/$3"
  cd_git add -A && cd_git commit -qm t
  if [ "$1" = pass ]; then check "check-test-waits passes: $2" tw; else check "check-test-waits refuses: $2" eval '! tw'; fi
}
tw_case refuse "page.waitForTimeout in a runtime spec" web/tests-runtime/tests/specs/a.spec.ts "test('x', async ({ page }) => {\n  await page.waitForTimeout(500);\n});\n"
tw_case refuse "page.waitForTimeout in an e2e helper" e2e/tests/lib/h.ts "export async function f(page) {\n  await page.waitForTimeout(100);\n}\n"
tw_case refuse "a setTimeout sleep in a spec" e2e/tests/specs/a.spec.ts "test('x', async () => {\n  await new Promise((r) => setTimeout(r, 2000));\n});\n"
tw_case refuse "sleep(N) in a spec" web/tests-runtime/tests/specs/a.spec.ts "test('x', async () => {\n  await sleep(1500);\n});\n"
tw_case refuse "a setTimeout sleep in a dashboard test" web/dashboard/src/lock/a.test.ts "it('x', async () => {\n  await new Promise((r) => setTimeout(r, 30));\n  expect(asked).toBe(0);\n});\n"
tw_case refuse "one in a dashboard component's test" web/dashboard/src/components/a.test.tsx "it('x', async () => {\n  await sleep(30);\n});\n"
tw_case refuse "one in a helper of the dashboard's tests" web/dashboard/src/test-a.ts "export const settled = () => new Promise((r) => setTimeout(r, 30));\n"
tw_case refuse "one in a test of the design system" web/design-system/test/a.test.tsx "it('x', async () => {\n  await sleep(30);\n});\n"
tw_case pass "a timer in the dashboard's own code" web/dashboard/src/lock/a.ts "export const later = () => new Promise((r) => setTimeout(r, 30));\n"
tw_case refuse "time.Sleep before an assertion in a Go test" internal/x/a_test.go "func TestX(t *testing.T) {\n\tstart()\n\ttime.Sleep(200 * time.Millisecond)\n\tif !done() {\n\t\tt.Fatal(1)\n\t}\n}\n"
tw_case refuse "time.Sleep in a table loop" internal/x/a_test.go "func TestX(t *testing.T) {\n\tfor _, tc := range cases {\n\t\ttime.Sleep(time.Second)\n\t}\n}\n"
tw_case refuse "a shell test comparing elapsed seconds" scripts/test/harness/99-x.sh "t=\$SECONDS\nrun\ntest \"\$((SECONDS - t))\" -lt 5\n" # wait-ok: a planted case, not a wait
tw_case refuse "an installer case comparing elapsed seconds" e2e/installer/cases.sh "[ \$((SECONDS - start)) -ge 20 ] || fail\n" # wait-ok: a planted case, not a wait
tw_case pass "time.Sleep in a polling loop" internal/x/a_test.go "func TestX(t *testing.T) {\n\tfor !done() {\n\t\tif time.Now().After(deadline) {\n\t\t\tt.Fatal(1)\n\t\t}\n\t\ttime.Sleep(10 * time.Millisecond)\n\t}\n}\n"
tw_case pass "a sleep in a for-with-counter retry" internal/x/a_test.go "func TestX(t *testing.T) {\n\tfor i := 0; i < 50; i++ {\n\t\ttime.Sleep(10 * time.Millisecond)\n\t}\n}\n"
tw_case pass "waitForTimeout in a while poll" e2e/tests/specs/a.spec.ts "test('x', async ({ page }) => {\n  while (!(await ready(page))) {\n    await page.waitForTimeout(50);\n  }\n});\n"
tw_case pass "a wait with its reason" e2e/tests/specs/a.spec.ts "test('x', async ({ page }) => {\n  // wait-ok: proves nothing arrives in the next second\n  await page.waitForTimeout(1000);\n});\n"
tw_case refuse "a wait-ok with no reason" e2e/tests/specs/a.spec.ts "test('x', async ({ page }) => {\n  // wait-ok:\n  await page.waitForTimeout(1000);\n});\n"
tw_case pass "a shell loop whose condition is the deadline" scripts/test/harness/99-x.sh "end=\$((SECONDS + 30))\nwhile [ \"\$SECONDS\" -lt \"\$end\" ]; do check && break; done\n" # wait-ok: a planted case, not a wait
tw_case pass "a zero setTimeout yields, it does not wait" e2e/tests/specs/a.spec.ts "test('x', async () => {\n  await new Promise((r) => setTimeout(r, 0));\n});\n"
tw_case pass "a zero time.Sleep" internal/x/a_test.go "func TestX(t *testing.T) {\n\ttime.Sleep(0)\n}\n"
tw_case pass "time.Sleep outside tests" internal/x/a.go "func f() {\n\ttime.Sleep(time.Second)\n}\n"
tw_case pass "setTimeout in the fake control plane" web/tests-runtime/fakecp/a.mjs "setTimeout(f, 50);\n"
tw_case pass "test.setTimeout, a time limit" e2e/tests/specs/a.spec.ts "test.setTimeout(120_000);\n"
tw_case pass "a shell script printing elapsed time" scripts/test/harness/99-x.sh "echo \"took \$((SECONDS - t)) s\" >>log\n" # wait-ok: a planted case, not a wait
cd_reset; mkdir -p "$CD/e2e/tests/specs"; printf "test('x', async ({ page }) => {\n  await page.waitForTimeout(500);\n});\n" >"$CD/e2e/tests/specs/a.spec.ts"
cd_git add -A && cd_git commit -qm old && cd_git branch -f main HEAD && printf "// a new line\n" >>"$CD/e2e/tests/specs/a.spec.ts" && cd_git commit -qam new
check "check-test-waits passes: an old wait in a file the change touches elsewhere" tw
check "check-test-waits --all: counts what exists, per rule" eval '(cd "$CD" && PATH=/usr/bin:/bin bash scripts/check-test-waits.sh --all) | grep -x "check-test-waits: wait-for-timeout: 1" >/dev/null'
tw_mutant() { # NAME SED FILE CONTENT
  local name="$1" expr="$2"
  shift 2
  tw_case refuse "$name, with its rule" "$@"
  sed "$expr" "$CD/scripts/check-test-waits.sh" >"$CD/scripts/m.sh"
  cmp -s "$CD/scripts/check-test-waits.sh" "$CD/scripts/m.sh" && { bad "check-test-waits mutant $name: nothing changed"; return; }
  check "check-test-waits passes without its rule: $name" eval 'TW_SCRIPT=scripts/m.sh tw'
}
tw_mutant "wait-for-timeout" 's/if (\$0 ~ \/waitForTimeout\\(\/)/if (0)/' e2e/tests/specs/a.spec.ts "test('x', async ({ page }) => {\n  await page.waitForTimeout(500);\n});\n"
tw_mutant "go-sleep" 's/if (\$0 ~ \/time\\.Sleep\\(\/)/if (0)/' internal/x/a_test.go "func TestX(t *testing.T) {\n\ttime.Sleep(time.Second)\n}\n"
tw_mutant "sh-elapsed" 's/r = "sh-elapsed"/r = ""/' scripts/test/harness/99-x.sh "test \"\$((SECONDS - t))\" -lt 5\n" # wait-ok: a planted case, not a wait
tw_mutant "the dashboard's tests" 's/web\/dashboard\/src\/\*\.test\.ts /none /' web/dashboard/src/lock/a.test.ts "it('x', async () => {\n  await sleep(30);\n});\n"
tw_mutant "timer-sleep" 's/r = "timer-sleep"/r = ""/' e2e/tests/specs/a.spec.ts "test('x', async () => {\n  await sleep(1500);\n});\n"

# Both checks run in the gate's cheap job, on a pull request and in the queue,
# with the history they diff against.
pd_wired() { # gate.yml
  local job
  job="$(sed -n '/^  static:$/,/^  [a-z]/p' "$1")"
  grep -qxF '          fetch-depth: 0' <<<"$job" &&
    grep -qxF '        run: ./scripts/check-pr-diff.sh' <<<"$job" &&
    grep -qxF '        run: ./scripts/check-test-waits.sh' <<<"$job" &&
    ! grep -q '^        if:.*check-pr-diff\|continue-on-error' <<<"$job"
}
check "check-pr-diff and check-test-waits: wired into gate.yml's static job" pd_wired .github/workflows/gate.yml
sed '/run: .\/scripts\/check-test-waits.sh/d' .github/workflows/gate.yml >/tmp/pd-gate.yml
pd_unwired() { ! pd_wired "$1"; }
check "check-pr-diff wiring guard: a gate.yml without check-test-waits fails" pd_unwired /tmp/pd-gate.yml
