# Claude Coding Standards for Lem

**Purpose**: the rules for AI assistants and developers working in this repository. Kept short on purpose.
A rule a check enforces is one line naming the check; the check's message says the rest.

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

---

## 🚦 Enforced (the check says why and what to run instead)

- **Host:** no Go, Node, pnpm, npm, yarn, tsc or Playwright on the host, no global Docker prune, no
  bind mount of `$HOME` or `~/.lem`: `scripts/hooks/host-guard.sh` (hook, `.claude/settings.json`).
- **Vocabulary:** Lem Engine, "the engine" (v0.1.4 retired the old name): `scripts/check-terms.sh`.
- **License headers:** AGPL SPDX on new source files, none on imported (BitBang, MIT) or vendored
  files: `scripts/check-license-headers.sh`. Provenance: `THIRD_PARTY_NOTICES.md`.
- **Patch ledger:** a changed imported file comes with its `docs/fork/UPSTREAM.md` entry and reason,
  in the same commit: `scripts/check-patch-ledger.sh`.
- **Dashboard:** no `any` or `!` without ` -- reason`, no hand-written CSS, `tsc -b` only, no
  external origin in the build: eslint and `web/dashboard/scripts/check-rules.mjs`.
- **Merge gate:** gate.yml's `gate` job, one verdict over what `scripts/ci-paths.sh` plans (fails
  closed), the e2e harness and the full tier included. Green unit suites are not evidence.

---

## 📦 Containers (what the hook cannot see)

- Upstream code and any installer run only in containers too. Get files into a container through
  the build context or a `tar` stream, never a bind mount.
- The harness containers have no route out. Network access is allowed only while images build.

---

## 🛠️ Commands

```bash
scripts/gate.sh                     # the local loop: what the PR gate runs itself for the paths you
                                    # changed, in containers (--dry-run says what; --all every check
                                    # the gate runs itself, not the full tier; GATE_ONLY picks)
scripts/ci-paths.sh                 # what a change needs (the gate's plan; fails closed)
scripts/dev.sh [file ...]           # dashboard inner loop, seconds: tsc -b, eslint, prettier and
                                    # related vitest on the changed dashboard files
scripts/preview.sh [-g state]       # PNGs of the tab bar and Workspace header states, 320-1280 px
scripts/rt-box.sh <spec>... [-g x]  # runtime specs in sealed boxes at once, no lock (--shards, --project)
scripts/gate.sh --quick             # inner loop: dev.sh, and rt-box on the specs the change reaches
scripts/go-test.sh [-run TestFoo]   # Go: build, vet, node --test, go test; extra args to `go test`

# Dashboard check: tsc -b, eslint, prettier --check, vitest, build, check-rules, no network
id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" \
  && docker run --rm --network none "$id"

scripts/runtime-e2e.sh              # browser runtime against fakes (RT_PROJECT, RT_SHARD, RT_SPLIT)
scripts/runtime-mutations.sh ID     # that control removed: its spec must fail (nightly on CI)
scripts/dashboard-mutations.sh ID   # the same for a dashboard control (vitest)
scripts/e2e.sh                      # the six e2e lanes at once; E2E_LANES picks, lane:i/n is a shard
scripts/harness-test.sh             # the harness scripts' own guards and the checks above
scripts/fork-upstream.sh status     # imported files that differ from upstream
```

- **Node: `pnpm`** (`web/dashboard` pins `pnpm@10.34.9`), lockfiles installed with `--frozen-lockfile`.

---

## 💾 Disk

Disk on the dev machine is tight. Check `df -h /` before a harness run.

- The scripts tag images **per checkout** and use Lem's buildx builder `lem`. Create no per-run
  tags, images or builders.
- **Before a worktree is removed, run `scripts/e2e-clean.sh --mine --yes` in it.**
  `scripts/e2e-clean.sh --stale --dry-run` is read-only and cheap: run it routinely.
- Leave nothing running: `scripts/e2e-clean.sh --dry-run`, then `scripts/e2e-clean.sh`.
- Several agents at once: one worktree and one scratch folder each (`e2e/README.md`, "Several agents at once").

---

## 🔒 Code rules

- **Security controls:** every control has a test that fails without it. Plant the attack, watch
  the test fail, then land the control. Security assertions start with `SECURE:` (Go probe) or
  `[secure]` (Playwright, vitest).
- **Migrations:** an applied migration's statements are never edited or removed; a change is a new
  migration, its pins added in `internal/cp/store/migrations_checksum_test.go` by the PR that adds it.
- **TypeScript:** `strict`. **Go:** `gofmt`ed, `go vet` clean (`scripts/go-test.sh` vets all, but
  runs `gofmt -l` only on the installer packages).
- **Dashboard UI:** Tailwind and the shadcn/ui components in `web/dashboard/src/components/ui`.
- **BitBang fork:** upstream changes are pulled deliberately, never automatically. Moving a pin is
  its own reviewed change.

---

## 🧭 Change classes

- **Core** (wire format, permits, frame isolation, focus guard, engine, sign-in, CI gate, release):
  independent review and verification, full tier (`full-ci` label where the paths do not say so).
- **Surface** (layout, tiling UI, bars, menus, copy): one test, no mutation entries, no ADR edits;
  screenshots from `scripts/preview.sh` shown before merge.
- **Docs and tests:** the gate only.
- Review rounds are capped at two. Run one mutation id, never a whole list. Spikes are throwaway
  and time-boxed.

---

## 🎨 Design rules (UI)

- A control carries a label only, no explanatory helper text under it.
- A status must not look like an action.
- A bar is one row on a phone.
- No pill around a lone dot.
- Design for a public product, never invite-only wording.
- The tabbed view is "Workspaces".

---

## ✅ Before committing

- [ ] Tests for new code; a failing-without-it test for every security control
- [ ] Run `scripts/gate.sh`: it runs what the PR gate runs itself for what the change touches
      (for a control-plane change, the control plane's e2e set too). The rest of the full tier
      (WebKit, Firefox, go -race, bundle, installers, macOS) is CI's: the gate calls it when the
      plan says so, and every push to main runs it. Run a full piece locally only when working on
      that piece.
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
