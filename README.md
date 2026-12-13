<p align="center">
  <a href="https://lem.gg">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/lem-white.svg">
      <img src="./docs/assets/lem-black.svg" alt="Lem" width="200">
    </picture>
  </a>
</p>

<p align="center"><strong>Your terminals and apps, from any browser.</strong></p>

<p align="center">
  <a href="https://lem.gg">lem.gg</a> · <a href="https://app.lem.gg">Dashboard</a> · <a href="https://github.com/lem-app/lem/releases">Releases</a> · <a href="https://discord.gg/xY4XXKJDZZ">Discord</a>
</p>

> **Alpha.** Lem is public and moving fast. Tell us what you find in
> [issues](https://github.com/lem-app/lem/issues) or on Discord.

## Quick start

On the Linux or Mac machine you want to reach:

```sh
curl -fsSL https://lem.gg/install.sh | sh
```

The installer signs the machine in to your account at [app.lem.gg](https://app.lem.gg) and
starts it. Then open the dashboard from any browser.

Lem runs on Linux (amd64, arm64) and on Apple-silicon Macs with macOS 15 or later (see
[macOS](#macos)). On Linux it needs a `systemd --user` session, tmux 3.2 or later, and OpenSSL 3 or
`minisign` for the installer's check; a home directory on a network file system is refused. Without
linger (the installer asks), Lem and its shells stop when you log out. To use your own control plane
instead of the hosted one, add `-s -- --cp https://your.host` and see
[self-hosting](./docs/operations/self-host.md).

## How it works

Each machine runs Lem Engine. You sign in to a control plane from a browser, and it
introduces your browser to the machine. Terminals and apps then flow over WebRTC: directly,
peer to peer, where the network allows it, and through a TURN relay that sees only encrypted
bytes where it does not. The data plane is a fork of
[BitBang](https://github.com/richlegrand/bitbang-cli) (MIT, Go, Pion), hardened for Lem.

- **Persistent terminals** (tmux) that survive a closed tab and an engine restart.
- **Your web apps**, each on its own browser origin, isolated from the dashboard and from each
  other. Cookies,
  WebSocket, SSE and large transfers work, direct or relayed.
- **Signed, short-lived permits** for every connection, checked by the engine, and per-connection
  TURN credentials. Each account sees only its own machines.
- **Revoke a machine** from the dashboard at any time.
- **Signed releases.** Every release and `install.sh` is signed with minisign (see
  [Release key](#release-key)).

The end-to-end gate (`scripts/e2e.sh`) proves all of this on Chromium, Firefox and WebKit
against the real control plane, coturn and engines on an isolated Docker network, including
hostile-app tests: an app's script cannot reach the dashboard, other apps, terminals or other
machines.

**Not yet:** Compose/OCI app installs and a local API. Safari and iOS are not in the automated tests
(WebKit is), and the peer-binding protocol has had no external review.

## Good to know

- **Connections need the browser and the control plane.** A connection ends within about 5 minutes
  when the tab is suspended (a phone in the background) or the control plane is unreachable. The
  terminal itself keeps running, and the page reconnects when it can.
- **Apps.** Most web apps work, including cookies, WebSocket, SSE, uploads and large downloads. Not
  supported: an app's own service worker, cross-origin isolation (COOP and COEP), sign-in callbacks
  to the app itself, camera, microphone, geolocation, WebAuthn and payments, and apps that build
  absolute URLs from the `Host` header.
- **Program copy** (a program in a terminal writing your clipboard, such as `"+y` in Neovim) is set
  per machine and per browser: Ask first (the default), Allowed or Off.
- **Sign-out** ends the session and clears what Lem kept in this browser: every app's cookies,
  storage, caches and workers, the saved Workspace layout and the program-copy choices. Apps opened
  in their own tab keep their data until you open them there again.
- **The dashboard stopped loading** because of an app's cookies: open `/__lem/clear-cookies` on the
  dashboard's address and confirm.

## macOS

Lem runs on **Apple-silicon Macs with macOS 15 or later** (not Intel Macs, not under Rosetta),
installed per user like on Linux. Install the two
prerequisites with [Homebrew](https://brew.sh), then the same command:

```sh
brew install tmux minisign
curl -fsSL https://lem.gg/install.sh | sh
```

What is different on a Mac:

- **Lem runs while you are logged in.** Its two LaunchAgents (`gg.lem.tmux`, `gg.lem.engine`) live
  in your login session: a locked screen or fast user switching keeps them running, logging out
  stops them, and after a reboot they start when you log in. macOS has no linger. A Mac that must
  stay reachable after a reboot needs automatic login, which needs FileVault off.
- **Background Items Added** (on macOS 26, "App Background Activity"): macOS lists the two
  LaunchAgents under System Settings > General > Login Items as `tmux` and `lem`. Turning them off
  there stops Lem. The notice comes again after each `lem update` and each rollback.
- **Local Network:** the first connection from a device on your LAN may make macOS ask whether
  Lem may use the local network; until you allow it, such connections go over the Internet
  instead. macOS may ask again after an update.
- **Files and Folders:** reading `~/Documents`, `~/Desktop` or `~/Downloads` from a Lem terminal
  may need Full Disk Access for `tmux` (System Settings > Privacy & Security), again after
  `brew upgrade tmux`.
- **The binary is signed ad hoc, not by an Apple developer.** `curl | sh` and `lem update` mark
  nothing as downloaded, so Gatekeeper does not get involved. A tarball downloaded in a browser is
  marked, and its `lem` is blocked; clear the mark with `xattr -d com.apple.quarantine lem` after
  checking the release's signature.
- An app in an Apple `container` is published like any local app if its port is published on
  loopback: `container run -p 127.0.0.1:8080:80 …`.
- **A self-hosted control plane with a private CA** needs a server certificate macOS accepts, and
  the CA in your keychain ([self-hosting](./docs/operations/self-host.md#macs-and-a-private-ca)).

## Layout

```
cmd/lem/            the engine
cmd/lem-control/    the control plane (one static binary)
internal/engine/    engine packages (part forked from bitbang-cli)
internal/cp/        control plane: OIDC sign-in, sessions, enrollment, permits, signaling, TURN
internal/control/web/  browser runtime for resource frames (forked from bitbang-server)
internal/protocol/  identity, permit and wire protocol
web/dashboard/      the dashboard (React, TypeScript, Tailwind)
web/tests-runtime/  browser-runtime suite against fakes (Playwright)
e2e/                end-to-end harness: the merge gate
protocol/           test vectors shared by Go and JavaScript
deploy/coturn/      TURN server template
docs/               protocol, fork ledger, operations, releases
```

## Building and testing

Everything builds and runs in Docker. Nothing builds or runs on the host.

```bash
scripts/go-test.sh          # Go: build, vet, node --test, go test (with -race on the race-clean packages)
id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" \
  && docker run --rm --network none "$id"   # dashboard: tsc -b, eslint, prettier, vitest, build
scripts/runtime-e2e.sh      # browser runtime against fakes
scripts/gate.sh             # what the pull-request gate runs for the paths you changed
scripts/e2e.sh              # end-to-end harness, six lanes in parallel
scripts/check-license-headers.sh
scripts/e2e-clean.sh        # remove every image, container and cache the harnesses created
```

See [`e2e/README.md`](./e2e/README.md) for the topology, what the gate proves and what it does
not, and its disk use.

## Documentation

- [Wire messages](./docs/protocol/messages.md)
- [The BitBang fork: upstream pins and patch ledger](./docs/fork/UPSTREAM.md)
- [Self-hosting](./docs/operations/self-host.md) · [Operating coturn](./docs/operations/coturn.md)
- [Releases: building, signing, verifying](./docs/release/README.md) · [Changelog](./CHANGELOG.md)
- [Security model](./SECURITY.md#security-model)
- [End-to-end harness](./e2e/README.md) · [Browser runtime harness](./web/tests-runtime/README.md)

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Contributors sign the [CLA](./CLA.md) once, through
the CLA Assistant link on their first pull request, so Lem can keep offering commercial licences. New source
files need the SPDX header, and changes to imported BitBang files need a patch-ledger entry
([CLAUDE.md](./CLAUDE.md)).

## License

Lem is licensed under the **GNU Affero General Public License v3.0 or later
(AGPL-3.0-or-later)**. Files imported from BitBang keep their MIT licence. See
[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

AGPL-3.0's network clause (§13) applies when you **modify** Lem. You can run an unmodified Lem,
including as a paid service, and owe nothing back. If you modify Lem and offer the modified
version to users over a network, or distribute it, you must publish your changes under the same
licence.

- [License FAQ](./AGPL-FAQ.md) · [Full license text](./LICENSE) · [Notice](./NOTICE)
- Commercial licensing: **blake@lem.gg**

## Release key

Releases and `install.sh` are signed with [minisign](https://jedisct1.github.io/minisign/). The
one release key, also in [`lem-release.pub`](./lem-release.pub):

```
key ID 7203A5CFE7822481
RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA
```

Check a download with `minisign -Vm install.sh -P RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA`
(see [`docs/release/README.md`](./docs/release/README.md)).

## Security

Report vulnerabilities by email to **security@lem.gg**, not in public issues. Only the latest
release gets security fixes. See [SECURITY.md](./SECURITY.md) for what to include.
