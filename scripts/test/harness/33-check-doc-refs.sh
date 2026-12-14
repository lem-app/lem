#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 33: check-doc-refs.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 33. scripts/check-doc-refs.sh: the runbooks name what the tree has ----------------
# DIR mode over a planted tree: deploy scripts, compose files, units, a
# lem.env.example, the Go that registers lem's, lem-control's and
# lem-admin's subcommands and flags, install.sh, and one runbook whose
# every reference resolves. Each case adds one dangling reference and
# asserts the check's reason for it on that line: with the class switched
# off, the reason is missing and the case fails.
T=/tmp/ht/docrefs
plant() { mkdir -p "$T/$(dirname "$1")" && printf '%s\n' "$2" >"$T/$1"; }
docrefs_tree() {
  rm -rf "$T"
  plant deploy/bin/lem-common.sh 'lem_load() { lem_need LEM_ROLE "^(cp|turn)$" "cp or turn"; }'
  plant deploy/bin/lem-selfcheck '#!/usr/bin/env bash
# seed: named in a comment only, which handles nothing
case "${1:-check}" in
  check) ;;
  status) echo ok ;;
esac'
  plant deploy/bin/lem-up '#!/usr/bin/env bash'
  plant deploy/bin/lem-admin '#!/usr/bin/env bash
exec docker compose run --rm admin "$@"'
  plant deploy/bin/lem-promote '# pulls ghcr.io/lem-app/lem-control:main-<commit>'
  plant deploy/control/compose.yaml 'name: lem-cp
services:
  control:
    image: x
  admin:
    profiles: [admin]'
  plant deploy/host/systemd/lem-stack.service '[Service]'
  plant internal/engine/units/lem-engine.service '[Service]'
  plant internal/engine/units/gg.lem.engine.plist '<plist/>'
  plant deploy/lem.env.example '# The role.
LEM_ROLE=cp'
  plant internal/cp/admin/admin.go 'var commands = map[string]cmd{
	"allow":   {func(n int) bool { return n == 2 }},
	"entitle": {func(n int) bool { return n == 4 }},
}
func entitle(args []string) { if args[2] != "--note" {} }
// "purge" and "--force" are words here, not commands'
  plant cmd/lem-control/main.go 'func main() { if os.Args[1] == "admin" {} }
var doc = "migrate"'
  plant cmd/lem/main.go 'func run(args []string) {
	switch args[0] {
	case "status":
	case "install", "update":
	case legacyCommand:
	}
	switch goos {
	case "darwin":
	}
	fs.BoolVar(&o.Rollback, "rollback", false, "")
	fs.String("cp", "", "")
	_ = "force"
}'
  plant cmd/lem/legacy.go 'const legacyCommand = "relic"
// a retired unit, named but not defined: "lem-relic.service"'
  plant install.sh '# --channel: named in a comment only
case "$1" in
--version) ;;
--version=*) ;;
esac'
  plant docs/operations/run.md '# Running it

```sh
sudo /opt/lem/deploy/bin/lem-selfcheck status && sudo lem-up
sudo docker compose -p lem-cp --profile admin restart control
sudo docker compose --project-name=lem-cp restart admin
sudo docker compose -f /opt/lem/deploy/control/compose.yaml restart control
docker compose -p "$P" restart whatever
lem-admin allow google x@example.org
lem-admin entitle u_1 relay=1GB --note why
lem status && lem update [--rollback] && lem relic run
curl -fsSL https://lem.gg/install.sh | sh -s -- --version v1.0.0 \
  --cp https://cp.example
systemctl is-active lem-stack; systemctl --user status lem-engine.service
journalctl -t lem --since today
launchctl print gui/$(id -u)/gg.lem.engine
```

1. A step, continued:

    lem not a command, a list paragraph

`docker logs lem-cp-control-1`, `ghcr.io/lem-app/lem-control@sha256:...`, `deploy/bin/lem-*` and
`/opt/lem/deploy/bin/lem-*`, and look-alikes it leaves alone: `/etc/docker/daemon.json`, `usermod
-aG lem-admin ubuntu`, `lem-cp-pre-v0-1-3`, `lem-cp-restored-2`, `gg.lem.relic`, Ubuntu'"'"'s
`nftables.service`, a lone `--whatever`, and `lem-cp`.'
}
docrefs_tree
check "check-doc-refs: a runbook whose every reference resolves, with look-alikes, passes" \
  bash scripts/check-doc-refs.sh "$T"
dangling() { # name, reason, line(s) appended to the runbook: the reason is on its last line
  docrefs_tree
  printf '%s\n' "$3" >>"$T/docs/operations/run.md"
  local n out rc=0
  n="$(wc -l <"$T/docs/operations/run.md")"
  out="$(bash scripts/check-doc-refs.sh "$T" 2>&1)" || rc=$?
  check "check-doc-refs: $1 fails, with its reason" \
    bash -c '[ "$1" = 1 ] && grep -qF "docs/operations/run.md:$2: $3" <<<"$4"' _ "$rc" "$n" "$2" "$out"
}
dangling "a subcommand a deploy script names only in a comment" "lem-selfcheck seed: no such subcommand" \
  '`sudo lem-selfcheck seed 10`'
dangling "a subcommand after a continued line" "lem-selfcheck bogus: no such subcommand" \
  '```sh
sudo /opt/lem/deploy/bin/lem-selfcheck \
  bogus'
dangling "a bare lem-* command deploy/bin lacks" "lem-rotate-keys: no such command in deploy/bin" \
  '`sudo lem-rotate-keys`'
dangling "a lem-admin subcommand lem-control admin does not register" "lem-admin purge: no such subcommand" \
  '`lem-admin purge u_1`'
dangling "a lem-admin flag it does not compare" "lem-admin --force: no such flag" \
  '`lem-admin entitle u_1 relay=1GB --force why`'
dangling "a lem-control subcommand it does not register" "lem-control migrate: no such subcommand" \
  '`docker run --rm img lem-control migrate`'
dangling "a lem subcommand that is only a string of another switch" "lem darwin: no such subcommand" \
  '`lem darwin`'
dangling "a lem flag in brackets" "lem --bogus: no such flag" \
  '`lem update [--bogus]`'
dangling "a lem flag that is only a string" "lem --force: no such flag" \
  '`lem update --force`'
dangling "an installer flag after a continued line" "install.sh --channel: no such flag" \
  '```sh
curl -fsSL https://lem.gg/install.sh | sh -s -- \
  --channel beta'
dangling "a flag in a ~~~ fence" "lem --tilde: no such flag" \
  '~~~sh
lem update --tilde'
dangling "a flag in an indented block" "lem --indent: no such flag" \
  '
    lem update --indent'
dangling "a unit systemctl names that is only a string in Go" "lem-relic.service: no unit file" \
  '`systemctl --user restart lem-relic`'
dangling "a timer systemctl names that does not exist" "lem-gone.timer: no unit file" \
  '`sudo systemctl restart lem-gone.timer`'
dangling "a unit journalctl -u names that does not exist" "lem-gone.service: no unit file" \
  '`journalctl -u lem-gone`'
dangling "a launchd job launchctl names that does not exist" "gg.lem.gone.plist: no unit file" \
  '`launchctl kickstart -k gui/$(id -u)/gg.lem.gone`'
dangling "a compose service the project lacks" "compose service nginx: not in deploy/control/compose.yaml" \
  '`sudo docker compose -p lem-cp restart nginx`'
dangling "a compose service, the project given with =" "compose service bogus: not in deploy/control/compose.yaml" \
  '`sudo docker compose --project-name=lem-cp restart bogus`'
dangling "a compose service, the file given with -f" "compose service bogus: not in deploy/control/compose.yaml" \
  '`sudo docker compose -f deploy/control/compose.yaml restart bogus`'
dangling "a compose file that does not exist" "compose file deploy/edge/compose.yaml: not in the tree" \
  '`sudo docker compose -f deploy/edge/compose.yaml ps`'
dangling "a compose project no compose file names" "compose project lem-edge: no deploy/*/compose.yaml" \
  '`sudo docker compose -p lem-edge ps`'
dangling "a compose profile the project lacks" "compose profile meter: not in deploy/control/compose.yaml" \
  '`sudo docker compose -p lem-cp --profile meter stop`'
dangling "a container of a service the project lacks" "compose service nginx: not in deploy/control/compose.yaml" \
  'See `docker logs lem-cp-nginx-1`.'
dangling "a container whose service name has a digit" "compose service bogus2: not in deploy/control/compose.yaml" \
  'See `docker logs lem-cp-bogus2-1`.'
dangling "an image neither deploy/ nor a workflow names" "image ghcr.io/lem-app/lem-relay: neither" \
  '`docker pull ghcr.io/lem-app/lem-relay:1`'
dangling "an image that is a prefix of a named one" "image ghcr.io/lem-app/lem-contro: neither" \
  '`docker pull ghcr.io/lem-app/lem-contro`'
dangling "an /opt/lem path the tree lacks" "/opt/lem/deploy/bin/lem-rotate: deploy/bin/lem-rotate is not in the tree" \
  'Run `/opt/lem/deploy/bin/lem-rotate`.'
docrefs_tree
plant deploy/bin/lem-up 'lem_need LEM_MAINTENANCE_CALENDAR "." "a calendar"'
out="$(bash scripts/check-doc-refs.sh "$T" 2>&1)" && rc=0 || rc=$?
check "check-doc-refs: a key the deploy scripts require that lem.env.example lacks fails, with its reason" \
  bash -c '[ "$1" = 1 ] && grep -qF "deploy/lem.env.example:1: LEM_MAINTENANCE_CALENDAR: deploy/bin/lem-up requires it" <<<"$2"' _ "$rc" "$out"
rm -rf "$T"
