# ADR-0001: Transport — fork a vertical slice of BitBang

**Status:** accepted 2026-11-27 · **Deciders:** Blake Martz (owner), architect thread

## Context

Lem needs one browser-to-host data plane: WebRTC data channels, direct first with TURN
fallback, carrying terminals and proxied HTTP/WebSocket traffic, with each app on its own
browser origin. Three options were on the table: keep Lem's own stack (Python `aiortc`
host, tunnel protocol v3, same-origin Service Worker), fork BitBang (MIT, Go, Pion), or
build on p2claw (MIT, Rust).

## Evidence

Discovery reports and the spike live in `~/dev/lem-upstream/` (`p0-reports/`,
`spike/p1a/REPORT.md`). Pinned upstream commits:

| Repo | SHA |
|---|---|
| richlegrand/bitbang-cli | `4d1610a5d68041298fe20431e04834974aaa0b84` (two commits after tag 0.5.4) |
| richlegrand/bitbang-server | `dbad2a72e5f661e756140c8d33cc77516e17b0e5` |
| richlegrand/bitbang (docs) | `f25920642f5e927efebcc706396816b5873f831f` |

Measured in containers, upstream unmodified (spike P1-A):

- Both Go modules build; tests pass (server 103 pass / 1 skip, CLI 477 pass / 17 skip).
- All dependencies are MIT, BSD-2 or BSD-3 (go-licenses); nothing blocks AGPL-3.0-or-later.
- A fully self-hosted stack (wildcard DNS, TLS, signaling, coturn, two devices, Chromium)
  ran with no upstream code changes.
- Direct path: ~1.1 s to content, 100 MB up/down at ~32–36 MB/s, device peak ~41 MB RSS.
  Forced relay: ~2.6 s, path confirmed as TURN from connection stats. Cookies, WebSocket,
  SSE beyond 60 s, terminal echo and resize all work.
- Distinct device origins do partition cookies, Cache and IndexedDB, and app script cannot
  read the parent page.

Lem's own stack, by contrast: no TURN, a plaintext relay that does not work, one peer per
host, same-origin framing that lets a hostile app reach the dashboard, and no terminal.
Tunnel v3 itself is sound, but it is the smaller part of what is missing. p2claw's browser
half is unpublished and its wire protocol is weaker than tunnel v3.

## Decision

Fork a vertical slice of BitBang into this repository as the Lem agent and the transport
half of the control plane, in Go. The fork's protocol (SWSP v4) is Lem's single data plane.
Tunnel v3, the current Service Worker and `cloud/relay` are retired; tunnel v3's golden
vectors and limits become hardening tests. p2claw contributes patterns only.

This is a fork, not a dependency: upstream's packages are `internal/` and not importable.
Every imported file is recorded with its SHA in `THIRD_PARTY_NOTICES.md` and keeps its MIT
notice. Upstream changes are pulled deliberately, never automatically.

## Defects the fork must close before any outside user

Each was confirmed by the spike and becomes a regression test that fails without the fix.

1. Signaling TLS verification is disabled unconditionally in the CLI.
2. Device registration is unauthenticated: knowing a device ID is enough to evict its
   listener.
3. TURN credentials last 24 h and are minted for any connector; the rate limiter is a
   no-op.
4. The proxy target resolver lets a request path name a host outside the allowlist
   (confirmed at function level). ADR-0004 removes dynamic targets entirely.
5. The content-frame message listener checks the sender but not its origin, and app script
   can poison routing so a device's apps share an origin (confirmed in source; the cookie
   consequence was not reproduced at runtime).
6. App script can drive the session of its own origin through the exposed peer connection.
   ADR-0003 narrows what one origin can reach; ADR-0002 states the residual.
7. The terminal UI loads xterm.js from a CDN without an integrity hash; it must be vendored.
8. The installer does not verify signatures.

## Consequences

- The host agent and control plane are Go; `server/` and `cloud/` (Python) are deleted as
  their replacements pass their gates. The dashboard stays React/TypeScript.
- Lem owns the security of a one-maintainer, pre-1.0 codebase. The fork is pinned and
  audited; divergence from upstream is expected and accepted.
- Open item for implementation: whether Pion's mDNS binds UDP 5353 by default, which
  ADR-0004's listener test would flag.

## Alternatives rejected

- **Keep Lem's stack:** every missing piece (TURN, per-app origins, multi-peer, terminals,
  key-bound peer auth) would be built from scratch on a Python agent that is hard to ship
  as a signed artifact.
- **p2claw:** no published browser runtime; coordinator unpublished; weaker wire protocol.
- **Rust agent:** the reusable code is Go; a Rust agent means rewriting it or running two
  languages.
