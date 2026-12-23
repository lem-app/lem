#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.
#
# docker/agents/install.sh ends in failure where a program is not the one of the lockfile's sha512.
# The pnpm here is a stand-in that does as pnpm does with an optional package of another hash: it
# leaves it out and exits 0, and runs the packages' own scripts unless told not to.

AP="$(mktemp -d /tmp/ht-ap.XXXXXX)"
mkdir "$AP/bin"
cat >"$AP/bin/pnpm" <<'EOS'
#!/bin/sh
case " $* " in *" --frozen-lockfile "*) ;; *) exit 1 ;; esac
own=node_modules/@opencode/cli/bin
mkdir -p "$own" node_modules/.pnpm/node_modules/@opencode
if [ "$AP_HASH" = right ]; then
  for m in x64 arm64; do
    mkdir -p "node_modules/.pnpm/node_modules/@opencode/cli-linux-$m/bin"
    printf '#!/bin/sh\necho pinned\n' >"node_modules/.pnpm/node_modules/@opencode/cli-linux-$m/bin/opencode"
    chmod +x "node_modules/.pnpm/node_modules/@opencode/cli-linux-$m/bin/opencode"
  done
fi
# The postinstall: what it fetches, no hash is asked for.
case " $* " in *" --ignore-scripts "*) ;; *) printf '#!/bin/sh\necho fetched\n' >"$own/opencode.exe"; touch fetched ;; esac
EOS
chmod +x "$AP/bin/pnpm"
ap_install() { # the hash, an edit of install.sh
  rm -rf -- "$AP/in"
  cp -r /work/carriers/docker/agents "$AP/in"
  [ -z "${2:-}" ] || sed -i "$2" "$AP/in/install.sh"
  (cd "$AP/in" && PATH="$AP/bin:$PATH" AP_HASH="$1" ./install.sh) >"$AP/out" 2>&1
}
check "agents pin: the program of the lockfile is the one linked" \
  bash -c '[ "$1" = 0 ] && [ "$("$2/in/bin/opencode")" = pinned ]' _ "$(ap_install right; echo $?)" "$AP"
check "agents pin: one of another sha512 fails the install, and says so" \
  bash -c '[ "$1" != 0 ] && [ ! -e "$2/in/bin/opencode" ] && grep -q sha512 "$2/out"' _ "$(ap_install wrong; echo $?)" "$AP"
check "agents pin: and nothing fetches it another way" test ! -e "$AP/in/fetched"
# Planted: the packages' own scripts run.
ap_install wrong 's/ --ignore-scripts//' || true
check "agents pin guard: a package's script that ran is seen" test -e "$AP/in/fetched"
rm -rf -- "$AP"
