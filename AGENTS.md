# Working on Lem

For coding agents and people. When a check refuses something, its message says why and what to do.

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
scripts/gate.sh                     # what the PR gate runs for the paths you changed (--dry-run lists it)
scripts/gate.sh --quick             # inner loop: dev.sh and the runtime specs the change reaches
scripts/dev.sh [file ...]           # dashboard: tsc, eslint, prettier, related vitest
scripts/go-test.sh [-run T ./pkg]   # Go: build, vet, test; with -run or a package: builds and runs only that selection
scripts/rt-box.sh <spec>...         # browser-runtime specs in sealed boxes
scripts/preview.sh [-g state]       # screenshots of the bars at 320-1280 px
scripts/e2e.sh                      # the end-to-end lanes (E2E_LANES picks)
scripts/queue.sh --wait N           # merge pull request N: into the queue once its gate is green
scripts/e2e-clean.sh --mine --yes   # when you finish, and before removing a worktree
```

Disk is tight: `df -h /` before a suite. Images are tagged per checkout on the `lem` buildx builder;
create no per-run tags, images or builders, and never prune Docker globally. Several agents at once:
one worktree and one scratch folder each.

## Rules no check enforces

- A security control lands with a test that fails without it: plant the attack, watch the test fail,
  then add the control.
- Loosening a control or a secure default needs the maintainer's explicit yes.
- Comments say why, in their own words: no pointers to tickets, reviews, documents or dates.
- A fix is the smallest change that removes the cause. Say so when a change is a patch over a deeper
  problem.
- Upstream BitBang changes are pulled by hand, as their own reviewed change, never automatically.
- Go code is `gofmt`ed (the gate checks only the installer packages).
- No names or email addresses of people in commits, pull requests or docs.
- Out of scope: a scheduler, a plugin system, a public edge, native QUIC, an own identity provider.

## Interface

- A control carries a label only, no helper text under it.
- A status must not look like an action.
- A bar is one row on a phone.
- No pill around a lone dot.
- Write for a public product, never invite-only.
- The tabbed view is "Workspaces"; the machine software is "Lem Engine", "the engine".

## Pull requests

- Title `area: what changed`. Write the body and labels when opening: a later edit re-runs the gate.
- A pull request runs the fast tier. `scripts/queue.sh N` puts it in the merge queue, which runs
  the full tier on the very commit that becomes main; main reuses that result. The `full-ci` label
  runs the full tier on the pull request too, before it is queued.
- A browser test that passes only on retry fails pull requests and scheduled runs; in the queue
  and on main it is reported, not fatal.
- Merge only on a green `gate`; green unit suites are not evidence.
- The wire format, permits, frame isolation, the focus guard, the engine, sign-in, CI and releases
  get an independent review and the full tier (the `full-ci` label where the paths do not ask for
  it: a full run on the pull request before it is queued). Layout and copy changes get one test
  and `scripts/preview.sh` screenshots.
