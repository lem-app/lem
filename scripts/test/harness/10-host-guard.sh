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
# ---------------------------------------------------------------------------
# Harness tests, section 10: host-guard.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 10. the host guard: Claude Code's PreToolUse hook -----------------------------------
# Each line: the verdict (block: exit 2, allow: exit 0), then the command
# line as typed. HOME is /home/t here; the working directory /work/repo.
# A refusal is exit 2 with the guard's own reason (bash's own exit 2, a
# syntax error, says something else).
guard() {
  local err rc
  err="$(bash scripts/hooks/host-guard.sh --command "$1" 2>&1 >/dev/null)"
  rc=$?
  [ "$rc" != 2 ] || grep -q '^host-guard (scripts/hooks/host-guard.sh): refused: ' <<<"$err" || rc=99
  return "$rc"
}
export -f guard
guard_table() {
  local verdict cmd rc
  while read -r verdict cmd; do
    [ -z "$verdict" ] || [ "${verdict:0:1}" = '#' ] && continue
    guard "$cmd"
    rc=$?
    case "$verdict" in
      block) check "host guard refuses: $cmd" test "$rc" = 2 ;;
      allow) check "host guard allows: $cmd" test "$rc" = 0 ;;
    esac
  done
}
guard_table <<'EOF'
# Go and Node on the host, however started.
block go test ./...
block go build ./cmd/lem
block go vet ./...
block go run ./cmd/lem
block go install ./cmd/lem
block GOFLAGS=-mod=mod go test ./internal/...
block /usr/local/go/bin/go test ./...
block gofmt -l .
block cd web/dashboard && pnpm install
block npm ci
block npx playwright test
block yarn
block node --test
block tsc --noEmit
block playwright test
block sudo -u t go test ./...
block env -i PATH=/usr/bin go test ./...
block timeout 60 go test ./...
block nice -n 10 go build ./...
block bash -c 'go test ./...'
block sh -ec "pnpm exec tsc -b"
block eval "go vet ./..."
block git status; go test ./...
block true && node x.js
block false || npx tsc
block ls | xargs -0 gofmt -l
block find . -name '*.go' -exec gofmt -l {} +
block echo "$(go env GOPATH) $(go test ./...)"
block echo `npm --version`
block (cd web/dashboard; pnpm test)
block for f in a b; do go vet ./$f; done
block if go build ./...; then echo ok; fi
block command go test ./...
# Docker prunes that are not Lem's alone.
block docker system prune -af
block docker --context default system prune
block docker image prune -a
block docker image prune -a --filter label!=org.lem.harness
block docker container prune -f
block docker volume prune
block docker network prune
block docker builder prune -af
block docker buildx prune --all
# Bind mounts of $HOME, above it, or ~/.lem.
block docker run --rm -v $HOME:/h debian ls
block docker run --rm -v "$HOME/.lem:/data" debian ls
block docker run --rm -v ~/.lem/state:/s debian ls
block docker run --rm -v ~:/h debian ls
block docker run --rm --volume=/home/t:/h debian ls
block docker run --rm -v /home/t/:/h:ro debian ls
block docker run --rm -v /home:/h debian ls
block docker run --rm -v /:/host debian ls
block docker run --rm -v /home/t/dev/../.lem:/x debian ls
block docker run --rm --mount type=bind,source=/home/t,target=/h debian ls
block docker container run -v ${HOME}:/h debian
block docker create -v $HOME:/h debian
block docker compose run -v ~/:/h svc
block docker-compose run -v $HOME:/h svc
# What passes: the repo's scripts, builds, harness images, git, gh, and
# words that only look like a command.
allow scripts/go-test.sh -run TestFoo -v
allow scripts/e2e.sh
allow E2E_LANES=chromium scripts/e2e.sh
allow bash scripts/harness-test.sh
allow scripts/e2e-clean.sh --mine --yes
allow scripts/check-terms.sh && scripts/check-license-headers.sh
allow deploy/bin/lem-up
allow id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" && docker run --rm --network none "$id"
allow docker run --rm --network none lem-dashboard:local pnpm exec vitest run
allow docker exec ctr go test ./...
allow docker image prune -f --filter label=org.lem.harness
allow docker image prune --filter=label=org.lem.harness.checkout=abc
allow docker buildx prune --builder lem -f
allow docker run --rm -v lemdata:/d debian ls
allow docker run --rm -v "$v:/d" debian ls
allow docker run --rm -v /home/t/dev/lem/out:/out debian ls
allow docker run --rm -v /tmp/x:/x debian ls
allow git commit -m "Run go test in containers; pnpm install never on the host"
allow git log --grep 'npm'
allow gh pr create --title t --body "never run node on the host"
allow grep -rn "go test" docs
allow rg 'pnpm|npx' web
allow echo go build
allow command -v node
allow which pnpm
allow go version
allow go env GOPATH
allow docker ps
allow ls # go test ./...
allow df -h /
EOF
# Heredoc bodies are data, also inside $(...) in a quoted argument, and a
# lone ")" in the body does not end the substitution.
check "host guard allows: a commit message from a heredoc" guard "$(printf '%s\n' \
  'git commit -m "$(cat <<'"'"'EOF'"'"'' 'Keep go test in containers' '' '1) node, pnpm: containers only' \
  'go test ./... is scripts/go-test.sh' 'EOF' ')"')"
check "host guard allows: a file written from a heredoc" guard "$(printf '%s\n' "cat <<'EOF' >/tmp/x" 'go test ./...' 'npm ci' 'EOF')"
check "host guard refuses: a command after the heredoc" bash -c 'guard "$1"; [ $? = 2 ]' _ "$(printf '%s\n' "cat <<EOF >/tmp/x" 'text' 'EOF' 'go vet ./...')"
check "host guard refuses: a second line" bash -c 'guard "$1"; [ $? = 2 ]' _ "$(printf '%s\n' 'ls' 'pnpm install')"

# The hook's input: JSON on stdin, the command at tool_input.command, the
# working directory at cwd (relative bind sources resolve against it).
hook() { printf '%s' "$1" | bash scripts/hooks/host-guard.sh 2>"$T/err"; }
export T=/tmp/ht/guard
export -f hook
mkdir -p "$T"
hook '{"session_id":"s","cwd":"/work/repo","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"go test ./...","description":"Run the tests"}}'
check "host guard hook: refuses with exit 2 and says what to run instead" \
  bash -c '[ "$1" = 2 ] && grep -q "scripts/go-test.sh" "$2"' _ "$?" "$T/err"
check "host guard hook: an escaped quote stays inside the string" \
  hook '{"tool_name":"Bash","tool_input":{"command":"git commit -m \"go test \\\"x\\\"\"","description":"d"}}'
check "host guard hook: a key-like text in another member is not the command" \
  hook '{"tool_name":"Bash","tool_input":{"description":"\"command\":\"go test\"","command":"ls"}}'
check "host guard hook: \\n in the string is a new line" \
  bash -c 'hook "$1"; [ $? = 2 ]' _ '{"tool_name":"Bash","tool_input":{"command":"ls\ngo vet ./..."}}'
check "host guard hook: \\u escapes decode" \
  bash -c 'hook "$1"; [ $? = 2 ]' _ '{"tool_name":"Bash","tool_input":{"command":"\u0067o test ./..."}}'
check "host guard hook: a relative bind source resolves against cwd (home: refused)" \
  bash -c 'hook "$1"; [ $? = 2 ]' _ '{"cwd":"/home/t","tool_name":"Bash","tool_input":{"command":"docker run -v .:/w debian"}}'
check "host guard hook: a relative bind source resolves against cwd (below home: allowed)" \
  hook '{"cwd":"/home/t/dev","tool_name":"Bash","tool_input":{"command":"docker run -v .:/w debian"}}'
check "host guard hook: no command, nothing to refuse" hook '{"tool_name":"Bash","tool_input":{}}'

# Wired: .claude/settings.json runs this script on every Bash call.
check "host guard: .claude/settings.json runs it before Bash" bash -c '
  test -x scripts/hooks/host-guard.sh &&
  tr -d " \n" <.claude/settings.json | grep -qF "\"PreToolUse\":[{\"matcher\":\"Bash\",\"hooks\":[{\"type\":\"command\",\"command\":\"\\\"\$CLAUDE_PROJECT_DIR\\\"/scripts/hooks/host-guard.sh\""'

