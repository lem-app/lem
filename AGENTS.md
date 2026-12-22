# Working on Lem

For coding agents and people. When a check refuses something, its message says why and what to do.

## What Lem is

A private network for your own machines, built on identity and the browser.
Sign in, and any browser reaches your terminals and apps. No VPN, no client software.

- **The network is the product.** Sharing, the Agent view and everything else expose it.
- **The user owns their machines, apps and data.** Connections are peer to peer, else an
  end-to-end encrypted relay.
- **The host arranges connections and sees only what that takes.** Nothing from inside a
  session, not even its timing.
- **Access is decided at the grant.** Whoever is given a terminal has the machine.
- **Anything a check can enforce is a check,** not a sentence here.

## Layout

- `cmd/lem`, `internal/engine/`: Lem Engine, the software on a machine (Go)
- `cmd/lem-control`, `internal/cp/`: the control plane (Go)
- `internal/control/web/`: the browser runtime inside resource frames (JavaScript modules)
- `internal/protocol/`, `protocol/`: the wire format and shared test vectors
- `web/dashboard/`: the dashboard (TypeScript, React, Tailwind, the shadcn/ui components in `src/components/ui`)
- `web/tests-runtime/`, `e2e/`: the browser-runtime and end-to-end suites

## Run things in containers

Nothing of the repository runs on the host (no Go, Node, pnpm or Playwright, no installer, no
upstream code): the suites install, remove and rewrite Lem's own files and services, which on the
host would be the developer's real ones. Files go into a container through the build context or a
`tar` stream, never a bind mount. Harness containers have no network; only image builds do.

```bash
scripts/gate.sh                     # what a batch's gate runs for the paths you changed (--dry-run lists it)
scripts/gate.sh --quick             # inner loop: dev.sh and the runtime specs the change reaches
scripts/dev.sh [file ...]           # dashboard: tsc, eslint, prettier, related vitest
scripts/go-test.sh [-run T ./pkg]   # Go; with -run or a package, only that selection (a file of
                                    # internal/control/web/test: only those unit tests)
scripts/rt-box.sh <spec>...         # browser-runtime specs in sealed boxes
scripts/preview.sh [-g state]       # screenshots of the bars at 320-1280 px
scripts/e2e.sh                      # the end-to-end lanes (E2E_LANES picks)
scripts/cores.sh                    # who has this machine's cores, and who waits for them
scripts/queue.sh --wait N [N...]    # merge pull requests: into the queue once each gate is green
scripts/rollup.sh N@COMMIT [...]    # merge several reviewed ones as one batch, one Gate and one queue run
scripts/e2e-clean.sh --mine --yes   # when you finish, and before removing a worktree
```

Disk is tight: `df -h /` before a suite. Create no per-run image tags or builders, and never prune
Docker globally. Several agents at once: one worktree and one scratch folder each.

## Rules no check enforces

- A security control lands with a test that fails without it: plant the attack, watch the test fail,
  then add the control.
- Loosening a control or a secure default needs the maintainer's explicit yes.
- Comments say why, in their own words: no pointers to tickets, reviews, documents or dates.
- A fix is the smallest change that removes the cause. Say so when a change is a patch over a deeper
  problem.
- Upstream BitBang changes are pulled by hand, as their own reviewed change, never automatically.
- No names or email addresses of people in commits, pull requests or docs.
- Out of scope: a scheduler, a plugin system, a public edge, native QUIC, an own identity provider.

## Interface

- A control carries a label only, no helper text under it.
- A status must not look like an action.
- A bar is one row on a phone.
- No pill around a lone dot.
- Write for a public product, never invite-only.
- The tabbed view is "Workspaces".

## Pull requests

- A pull request runs the short checks and, on three engines, the runtime specs it changes. The
  browser shards run on the batch that lands it, the full tier once, in the merge queue. So land such a
  change with `scripts/rollup.sh N@COMMIT`, a single one too: `scripts/queue.sh` refuses it alone. For
  the full tier on a pull request's commit: the `full-ci` label, then "Re-run all jobs".
- The wire format, permits, frame isolation, the focus guard, the engine, sign-in, CI and releases
  get an independent review. Layout and copy changes get one test and `scripts/preview.sh`
  screenshots.
