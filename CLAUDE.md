# Claude Coding Standards for Lem

**Purpose**: the rules for AI assistants and developers working in this repository. Kept short on purpose.

**Last updated**: 2026-12-09

---

## 🧱 What is here

| Path | What | Language |
|---|---|---|
| `cmd/lem`, `internal/engine/` | Lem Engine (the engine) | Go |
| `cmd/lem-control`, `internal/cp/` | the control plane | Go |
| `internal/control/web/` | browser runtime for resource frames | JavaScript (ES modules) |
| `internal/protocol/`, `protocol/` | protocol code and shared test vectors | Go, JSON |
| `web/dashboard/` | the dashboard | TypeScript, React |
| `web/tests-runtime/` | browser-runtime suite against fakes | Playwright |
| `e2e/` | end-to-end harness, part of **the merge gate** | Go probe, Playwright |

One Go module at the repository root. Decisions: `docs/reorientation/PLAN.md` and `docs/adr/`.

**Vocabulary:** the software on a machine is **Lem Engine**, "the engine", in code, units, the
wire, the database and prose (v0.1.4 retired its earlier name). `scripts/check-terms.sh` enforces
it; another meaning of the old word needs an allowlist entry there with its reason.

---

## 📦 Containers only (non-negotiable)

- **Never build or run the repo's code, upstream code or any installer on the host.** No
  `go build`, `go test`, `pnpm install` or `node` on the host. Use the scripts below. They
  build images and run in containers.
- **No bind mount of `$HOME` or `~/.lem`.** The scripts do not use bind mounts. Get files into
  a container through the build context or a `tar` stream.
- The harness containers have no route out. Network access is allowed only while images build.

---

## 🛠️ Toolchain and commands

```bash
scripts/gate.sh                     # the local loop: what the PR gate runs itself for the paths you
                                    # changed, in containers (--dry-run says what; --all every check
                                    # the gate runs itself, not the full tier)
scripts/ci-paths.sh                 # what a change needs (the gate's plan; fails closed)
scripts/go-test.sh                  # Go: build, vet, node --test, go test (-race where race-clean)
scripts/go-test.sh -run TestFoo -v  # extra arguments go to `go test`

# Dashboard: tsc -b, eslint, prettier --check, vitest, build, with no network
id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" \
  && docker run --rm --network none "$id"

scripts/runtime-e2e.sh              # browser runtime against fakes (RT_PROJECT, RT_SHARD, RT_SPLIT)
scripts/runtime-mutations.sh        # each control removed: its spec must fail (slow; nightly on CI)
scripts/e2e.sh                      # every e2e lane at once; E2E_LANES picks, lane:i/n is a shard
scripts/harness-test.sh             # the harness scripts' own guards, in a container
scripts/check-license-headers.sh
scripts/check-terms.sh              # vocabulary: Lem Engine, "the engine" (allowlist inside)
scripts/fork-upstream.sh status     # imported files that differ from upstream
scripts/dev.sh                      # dashboard inner loop, ~13 s: tsc, lint and related vitest on changed files
scripts/preview.sh [-g state]       # PNGs of the tab bar and Workspace header states, no lock, ~1 min
```

- **Node: `pnpm`, never npm or yarn** (`web/dashboard` pins `pnpm@10.34.9`). Lockfiles are
  installed with `--frozen-lockfile`.
- **Type check with `tsc -b`**, never a bare `tsc --noEmit`. The dashboard's `tsconfig.json` is
  solution-style, and a bare `tsc --noEmit` checks zero files and exits 0.
- Go: format with `gofmt`, and keep `go vet` clean.

---

## 💾 Disk hygiene

Disk on the dev machine is tight. Check `df -h /` before a harness run.

- The scripts tag images **per checkout** (`lem-e2e/<name>:dev-<id>`, `lem-rt-<name>:local-<id>`,
  `lem-go-test:local-<id>`; `<id>` is a hash of the checkout's path), so worktrees running at once
  never run each other's images, and a rebuild replaces that checkout's set. Use those and Lem's
  own buildx builder `lem`. Create no per-run tags, images or builders. The dashboard check runs
  the image by the ID it just built.
- `scripts/e2e-clean.sh --mine` removes this checkout's containers, networks and images only (safe
  while other checkouts run); `--stale` those of removed worktrees.
- **Before a worktree is removed, run `scripts/e2e-clean.sh --mine --yes` in it; `--stale` clears
  what removed worktrees left behind.** `scripts/e2e-clean.sh --stale --dry-run` is read-only and
  cheap: run it routinely. Each harness run ends by printing the checkout's image footprint.
- **Never run a global prune** (`docker system prune`, `docker builder prune`, `docker image prune`
  without Lem's label). The scripts prune only what carries the `org.lem.harness` label and the
  `lem` builder.
- Leave nothing running. `scripts/e2e-clean.sh --dry-run`, then `scripts/e2e-clean.sh`,
  removes everything the harnesses created from every checkout, the builder included, and nothing
  else; it refuses while any checkout's harness is running.

---

## 📜 License headers (every new source file)

Every new `.go`, `.ts`, `.tsx`, `.js`, `.jsx` and script file starts with the AGPL SPDX header.
For scripts, the shebang stays on line 1. Copy the header from any Lem file, e.g. `cmd/lem/main.go`:

```go
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
// ... (the full 14-line block)
```

**Exceptions, never "fixed":** files imported from BitBang keep their MIT licence, and vendored
files listed in `third_party/vendored.sha256` keep theirs. Never add an AGPL header to them.
Provenance for both is recorded in `THIRD_PARTY_NOTICES.md`.

---

## 🧾 Patch-ledger rule (the BitBang fork)

**Every change to an imported file is listed in `docs/fork/UPSTREAM.md`, with its reason, in the
same commit.** An imported file is any path `scripts/fork-upstream.sh map` prints. A change
without a ledger entry is incomplete. Upstream changes are pulled deliberately, never
automatically. Moving a pin is its own reviewed change.

---

## 🔒 Code rules

- **TypeScript:** `strict`, no `any` (if one is unavoidable, add a comment saying why), no `!`
  non-null assertion without a reason.
- **Security controls:** every control has a test that fails without it. Plant the attack, watch
  the test fail, then land the control. Security assertions start with `SECURE:` (Go probe) or
  `[secure]` (Playwright).
- **The merge gate is gate.yml's `gate` job**: one verdict over what the change's plan needs,
  the e2e harness and the full tier included (scripts/ci-paths.sh says which; it fails closed).
  Green unit suites are not evidence the system works.
- **Dashboard UI:** Tailwind and the shadcn/ui components in `web/dashboard/src/components/ui`,
  no hand-written CSS files. The build may reference no external origin.

---

## ✅ Before committing

- [ ] License headers on new files, and none on imported or vendored ones
- [ ] Patch-ledger entry for every changed imported file
- [ ] Tests for new code; a failing-without-it test for every security control
- [ ] Run `scripts/gate.sh`: it runs what the PR gate runs itself for what the change touches
      (for a control-plane change, the control plane's e2e set too). The rest of the full tier
      (WebKit, Firefox, go -race, bundle, installers, macOS) is CI's: the gate calls it when the
      plan says so, and every push to main runs it. Put the `full-ci` label on a PR that needs it
      and whose paths do not say so. Run a full piece locally only when working on that piece, and
      a mutation only for a spec you changed.
- [ ] Write the PR's description and labels when opening it: a later edit or label re-runs the gate.
- [ ] Nothing left running; no images outside the per-checkout tags

---

## 🔗 Related docs

- **Plan and status**: [`docs/reorientation/PLAN.md`](./docs/reorientation/PLAN.md)
- **ADRs**: [`docs/adr/`](./docs/adr/)
- **Wire messages**: [`docs/protocol/messages.md`](./docs/protocol/messages.md)
- **Fork and patch ledger**: [`docs/fork/UPSTREAM.md`](./docs/fork/UPSTREAM.md)
- **Harnesses**: [`e2e/README.md`](./e2e/README.md), [`web/tests-runtime/README.md`](./web/tests-runtime/README.md)

---

and dont forget, YAGNI: no scheduler, plugin system, public edge, native QUIC or own IdP.

**End of Coding Standards** — Keep it short, keep it scanned.
