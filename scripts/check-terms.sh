#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# Lem's vocabulary: the software on a machine is Lem Engine, "the engine"
# (v0.1.4 renamed it from "the agent"). This check fails on any "agent", in
# any case and inside any word, in a tracked text file, unless an ALLOWLIST
# entry below accounts for that very occurrence.
#
# Usage:
#   ./scripts/check-terms.sh          the repository's tracked files
#   ./scripts/check-terms.sh DIR      every file under DIR (an unpacked
#                                     source tarball, or the harness test's
#                                     planted tree); stale entries are then
#                                     not reported
#
# An entry is PATH<TAB>PATTERN<TAB>REASON: PATH a shell glob over the path
# from the root (* crosses /), PATTERN a POSIX extended regular expression,
# matched case-sensitively. On a line of a file PATH matches, every match of
# PATTERN is removed; whatever "agent" is left fails. An entry that accounts
# for nothing fails too (a stale entry), so the list stays exactly what is
# in the tree. Keep entries narrow: a path, and the one spelling there.
#
# Exits 0 when every occurrence is accounted for, 1 otherwise. In GitHub
# Actions it also emits ::error annotations.
# ---------------------------------------------------------------------------

set -euo pipefail

ALLOWLIST="$(
  cat <<'EOF'
# Other meanings of the word.
internal/cp/auth/useragent.go	(User-Agent|AgentSummary)	the browser's User-Agent, summarised for the session list
internal/engine/resources/internal/loopback/title.go	User-Agent	the HTTP header of app discovery's title request (ADR-0004 §4.4)
internal/engine/resources/internal/loopback/discover_test.go	User-Agent	the HTTP header of app discovery's title request, checked byte for byte
docs/adr/0004-engine-resources-execution-and-local-api.md	User-Agent	the HTTP header of app discovery's title request (§4.4)
internal/cp/auth/auth.go	CreatedAgent: +AgentSummary\(r\.UserAgent\(\)\)	the sign-in's browser (User-Agent)
internal/cp/auth/sessions.go	Agent: +sess\.CreatedAgent	the sign-in's browser in session.list
internal/cp/cptest/cptest.go	a user agent	a browser, as HTTP calls it
internal/cp/server/sessions_test.go	(User-Agent|\.Agent)	the sign-in's browser in session.list
internal/cp/store/store.go	(CreatedAgent|created_agent)	the sign-in's browser: a column of sessions (migration 5)
internal/cp/store/store_test.go	(CreatedAgent|created_agent)	the sign-in's browser: a column of sessions
internal/cp/store/reader.go	created_agent	the sign-in's browser: a column of sessions, read for the admin dashboard
internal/cp/cptest/adminseed.go	created_agent	the sign-in's browser: a column of sessions, seeded for the admin dashboard
internal/protocol/wire/schema.json	"agent"(: \{|\])	session.list's member: the sign-in's browser
internal/protocol/wire/messages.go	Agent +string `json:"agent,omitempty"`	session.list's member: the sign-in's browser
internal/protocol/wire/gen/main.go	Agent: "Firefox on Linux"	a session.list vector: the sign-in's browser
protocol/vectors/wire/http.json	\\"agent\\":\\"Firefox on Linux\\"	session.list vectors: the sign-in's browser
web/dashboard/src/api/types.ts	agent\?: string	session.list's member: the sign-in's browser
web/dashboard/src/components/SecurityLists.tsx	s\.agent	session.list's member: the sign-in's browser
web/dashboard/src/components/dialogs/ActivityDialog.test.tsx	agent: `Browser	session.list's member: the sign-in's browser
web/dashboard/src/components/dialogs/ActivityDialog.tsx	s\.agent	session.list's member: the sign-in's browser, in Activity's Recent
web/dashboard/src/components/pages/SettingsPage.test.tsx	agent: 'Firefox on Linux'	session.list's member: the sign-in's browser
web/tests-runtime/tests/specs/screens.spec.ts	agent: '(Chrome on Linux|Safari on iOS)'	session.list's member: the sign-in's browser
web/tests-runtime/tests/specs/screens-activity.spec.ts	agent: '(Chrome on Linux|Safari on iOS)'	session.list's member: the sign-in's browser
web/dashboard/src/components/ui/kbd.tsx	userAgent	navigator.userAgent
web/dashboard/src/lib/own-tab.ts	userAgent	navigator.userAgent: Safari's own-tab line is shown on WebKit only (ADR-0014 §13)
web/dashboard/src/runtime/focus-guard.ts	userAgent	navigator.userAgent: only Chromium lands a frame's focus late (LAND_MS, ADR-0015 notes §1.1)
web/tests-runtime/tests/specs/own-tab.spec.ts	(userAgent|user agent)	Playwright's userAgent: Safari's own-tab line on a phone, measured in Chromium (ADR-0014 §13)
internal/control/web/term.js	(userAgent|a user agent|the user agent)	navigator.userAgent: telling an Apple device by it where navigator.platform is empty (the software-GL rule)
internal/control/web/test/term.test.mjs	(userAgent|user agent)	navigator.userAgent: the software-GL rule's tests
web/dashboard/src/components/ui/dialog.tsx	the user agent	the browser, as CSS calls it
deploy/nginx/nginx.conf	\$http_user_agent	nginx's User-Agent variable in the access log
*	Origin-Agent-Cluster	an HTTP response header
*	originAgentCluster	the DOM's window property for that header
internal/control/web/vendor/xterm-6.0.0/lib/xterm.js	[Aa]g[Ee]nt	vendored xterm.js (third_party/vendored.sha256): userAgent, magenta, DragEnter; not Lem's text
internal/control/web/vendor/addon-webgl-0.19.0/lib/addon-webgl.js	[Aa]g[Ee]nt	vendored xterm.js WebGL addon (third_party/vendored.sha256): userAgent, DragEnter; not Lem's text
internal/control/web/vendor/addon-search-0.16.0/lib/addon-search.js	[Aa]g[Ee]nt	vendored xterm.js search addon (third_party/vendored.sha256): userAgent; not Lem's text
web/dashboard/pnpm-lock.yaml	agent-base|https-proxy-agent|http-proxy-agent	npm packages in the lockfile
internal/engine/host/conn.go	ICE-controlling agent	ICE's term (RFC 8445)
deploy/host/provision.sh	amazon-ssm-agent	the AWS console agent on the host
*	LaunchAgents?	Apple's term for a per-user launchd job
scripts/check-terms.sh	[Aa][Gg][Ee][Nn][Tt]	this check names the word it looks for
# The engine's earlier name, where a machine or a database still has it.
internal/cp/store/migrations.go	(created_agent|User-Agent|hint_agent_version|agent_version|agent_rejected|the agent version|machine's agent|key's agent|renamed from agent|"agent" was its earlier)	applied migrations 1 to 11 are immutable byte for byte; 12 renames the engine's
internal/cp/store/engine_rename_test.go	(agent_version|hint_agent_version|agent_rejected)	migration 12's test plants the old columns and reason
internal/install/legacy.go	(lem-agent\.service|gg\.lem\.agent(\.plist)?|agent-stopped-itself|called the agent|agent\.log)	the installer removes the pre-v0.1.4 names (delete after v0.2)
internal/install/legacy_test.go	(lem-agent\.service|gg\.lem\.agent(\.plist)?|agent-stopped-itself|agent run|agent\.log|called the agent|host agent|"agent"|<string>agent</string>)	the pre-v0.1.4 layout the migration's tests plant
internal/install/record.go	json:"agent_off,omitempty"	install.json's key under RecordSchema 1: renaming it is a schema change
e2e/installer/cases.sh	(lem-agent\.service|agent-stopped-itself|agent run|\(agent\||called the agent)	the legacy cases: a machine installed by v0.1.3 (delete after v0.2)
e2e/installer/make-releases.sh	lem-agent\.service	the legacy release: v0.1.3 built from its source (delete after v0.2)
docs/adr/0007-step-up-authentication.md	(created_agent|AgentSummary|User-Agent|`agent`)	the sign-in's browser in session.list
docs/protocol/messages.md	agent\?: string	session.list's member: the sign-in's browser (generated)
docs/adr/0008-macos-engine.md	(hosted-compute-agent|legacy agent \(0x10008\)|launchd agents|Launch Daemons and Agents|agents run)	Apple's and GitHub's own words
docs/adr/0004-engine-resources-execution-and-local-api.md	(p2claw-agent|crates/agent/)	the upstream repository's own paths
docs/adr/0010-sharing-between-users.md	(open-policy-agent|openpolicyagent|Open Policy Agent)	the Open Policy Agent project's own URLs
CLAUDE.md	(Several agents|agents at once)	coding agents working on this repository, not the engine
e2e/README.md	(Several agents|agents at once|Each agent|worktrees/agent-\*|the agent or|next agent)	coding agents working on this repository, and their worktrees' names
scripts/test/harness/22-worktrees.sh	(Several agents|worktrees/agent-[*ab])	coding agents' worktrees, as the harness tests plant them
# History, kept as written.
docs/fork/UPSTREAM.md	[Aa]gent	the patch ledger records each change as it was made
docs/macos/owner-checks-2026-12-01.md	[Aa]gent	a dated record of what the Mac showed on 2026-12-01
THIRD_PARTY_NOTICES.md	(internal/agent/|agent packages the host agent)	provenance: paths and a ledger title as they were imported
docs/adr/0002-implementation-notes.md	(agent_version|agent-transport)	dated notes: migration 2's column, a review's name
docs/adr/0003-browser-origins-domains-and-runtime-isolation.md	internal/agent/shellweb	a dated code reference
docs/adr/0003-implementation-notes.md	(agent-transport|feat/agent-)	past workstream and branch names
docs/adr/0004-implementation-notes.md	(agent-resources|internal/agent/)	past branch, review and path names
docs/adr/0005-implementation-notes.md	(`agent_version`|`lem-agent enroll`)	dated notes: migration 10's column, a finding
docs/adr/0008-macos-engine.md	(macos-agent|lem-\{agent|gg\.lem\.agent|lem agent run)	the brief's and branch's names, findings and measurements of their day, the old label
docs/adr/0008-implementation-notes.md	(gg\.lem\.agent|agent_off)	the old label in the rename note; install.json's kept key
docs/reorientation/PLAN.md	"the agent"	the glossary's note on the earlier name
# The rename itself: what v0.1.4 changes from.
docs/operations/upgrade.md	(hint_agent_version|agent_version|agent_rejected|/v1/agent/control|lem-agent\.service|gg\.lem\.agent|agent\.log|lem agent run)	Upgrading to v0.1.4 names what it renames
docs/adr/0002-identity-enrollment-and-connection-permits.md	(agent_rejected|lem-agent-auth-v1|/v1/agent/control|the agent became)	the rename's note: the old audit reason and M_auth tag
docs/adr/0005-engine-install-release-update.md	(called the agent|lem-agent\.service|gg\.lem\.agent(\.plist)?|agent-stopped-itself|/v1/agent/control|agent_off)	§6.9: what the installer migrates; install.json's kept key
cmd/lem/legacy.go	(lem-agent\.service|= "agent"|called the agent)	the hidden alias for the pre-v0.1.4 unit's command (delete after v0.2)
cmd/lem/main_test.go	(\{"agent"(, "[a-z]+")*\}|LegacyAgentRun|"agent", "run"|agent run|"agent"\))	the hidden alias's tests (delete after v0.2)
internal/install/preflight.go	lem-agent\.service	inside Lem on a machine not yet moved from before v0.1.4 (delete after v0.2)
internal/install/internal_test.go	lem-agent\.service	inside Lem on a machine not yet moved from before v0.1.4 (delete after v0.2)
internal/cp/server/server.go	(/v1/agent/control|called the agent)	the retired endpoint, answered 410 Gone (delete after v0.2)
internal/cp/server/retired_test.go	/v1/agent/control	the retired endpoint, answered 410 Gone (delete after v0.2)
internal/engine/resources/internal/tmux/units/*	(The agent never starts a tmux|the agent sets it on)	placed on machines as v0.1.3 placed them, byte for byte: a change would report a terminal server restart pending on every upgraded machine
internal/install/testdata/plist/gg.lem.tmux.plist.golden	The agent never starts a tmux	the rendered gg.lem.tmux.plist, kept as v0.1.3 placed it
e2e/macos/legacy-test.sh	(gg\.lem\.agent|\(agent\||lem agent run|called the agent|agent-stopped-itself)	the macOS legacy case: a Mac installed by v0.1.3 (delete after v0.2)
docs/macos/manual-checks.md	(gg\.lem\.agent(\.plist)?|called the agent|"agent","run"|\(agent\||agent\.log|agent-stopped-itself)	step 13a: a Mac on v0.1.3 (delete after v0.2)
EOF
)"

DIR_MODE=0
if [ $# -gt 0 ]; then
  ROOT="$(cd "$1" && pwd)"
  DIR_MODE=1
  cd "$ROOT"
else
  ROOT="$(git rev-parse --show-toplevel)"
  cd "$ROOT"
fi

list_files() {
  if [ "$DIR_MODE" = 1 ]; then
    find . -type f -print0 | sed -z 's|^\./||'
  else
    git ls-files -z
  fi
}

# Every line with "agent" in any case, in text files: path:line:text.
matches="$(list_files | xargs -0 -r grep -n -i -I -H -- agent 2>/dev/null || true)"

result="$(
  awk -v dir_mode="$DIR_MODE" '
    function glob_re(g,   r, i, c) {
      r = "^"
      for (i = 1; i <= length(g); i++) {
        c = substr(g, i, 1)
        if (c == "*") r = r ".*"
        else if (c == "?") r = r "."
        else if (index(".[]()+{}^$|\\", c)) r = r "\\" c
        else r = r c
      }
      return r "$"
    }
    FNR == NR {
      if ($0 ~ /^#/ || $0 == "") next
      split($0, f, "\t")
      n++
      path[n] = glob_re(f[1]); pat[n] = f[2]; raw[n] = f[1] "\t" f[2]; used[n] = 0
      next
    }
    {
      i = index($0, ":"); p = substr($0, 1, i - 1); rest = substr($0, i + 1)
      j = index(rest, ":"); ln = substr(rest, 1, j - 1); text = substr(rest, j + 1)
      left = text
      for (k = 1; k <= n; k++) {
        if (p !~ path[k]) continue
        if (gsub(pat[k], "", left) > 0) used[k] = 1
      }
      if (tolower(left) ~ /agent/) printf "BAD\t%s\t%s\t%s\n", p, ln, text
    }
    END {
      if (dir_mode == 1) exit
      for (k = 1; k <= n; k++) if (!used[k]) printf "STALE\t%s\n", raw[k]
    }
  ' FS='\n' <(printf '%s\n' "$ALLOWLIST") <(printf '%s\n' "$matches")
)"

bad=0
while IFS=$'\t' read -r kind a b c; do
  case "$kind" in
    BAD)
      bad=$((bad + 1))
      echo "$a:$b: \"agent\": the engine is Lem Engine, \"the engine\": ${c:0:160}" >&2
      [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,line=%s,title=Lem vocabulary::"agent": the software on a machine is Lem Engine, "the engine" (scripts/check-terms.sh)\n' "$a" "$b"
      ;;
    STALE)
      bad=$((bad + 1))
      echo "scripts/check-terms.sh: allowlist entry accounts for nothing (remove it): $a	$b" >&2
      ;;
  esac
done <<<"$result"

if [ "$bad" -gt 0 ]; then
  echo "check-terms: $bad problem(s). The term is Lem Engine, \"the engine\"; another meaning of \"agent\" needs an ALLOWLIST entry with its reason." >&2
  exit 1
fi
echo "check-terms: every \"agent\" is accounted for."
