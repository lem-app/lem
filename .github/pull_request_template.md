<!--
Thanks for contributing to Lem! Fill in what applies and delete what doesn't.
Everything below mirrors the pre-commit checklist in CLAUDE.md.
-->

## Summary

<!-- What does this change do, and why? One or two sentences is plenty. -->

## Related issues

<!-- e.g. "Closes #123", "Part of #456". Write "None" if this stands alone. -->

## Type of change

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] New feature (non-breaking change that adds functionality)
- [ ] Breaking change (existing behaviour changes in an incompatible way)
- [ ] Refactor / internal cleanup (no user-visible change)
- [ ] Documentation
- [ ] Build, CI, or tooling

## Components touched

- [ ] `cmd/lem`, `internal/engine/` — engine
- [ ] `cmd/lem-control`, `internal/cp/` — control plane
- [ ] `internal/control/web/` — browser runtime
- [ ] `internal/protocol/`, `protocol/` — protocol and vectors
- [ ] `web/dashboard/` — dashboard
- [ ] `e2e/`, `web/tests-runtime/` — test harnesses
- [ ] `deploy/` — deployment templates
- [ ] Docs only

## How was this tested?

<!--
Describe what you actually ran, and on what, including the platform and,
for browser changes, the browsers. Screenshots or a short clip are very
welcome for UI changes.
-->

- Platform(s):
- Steps:

---

## Pre-commit checklist

From [CLAUDE.md](../blob/main/CLAUDE.md). CI enforces all of these, so running
them locally first saves you a round trip.

- [ ] **License headers** — every new `.go` / `.ts` / `.tsx` / `.js` / `.jsx`
      file starts with the SPDX header (`./scripts/check-license-headers.sh`)
- [ ] **Patch ledger** — every change to an imported BitBang file is listed in
      `docs/fork/UPSTREAM.md`, in the same commit
- [ ] **Tests** — new code has tests; every security control has a test that
      fails without it
- [ ] **Gates** — the commands below pass (all of them run in containers)
- [ ] **No `any`** unless there is a comment explaining why

<details>
<summary>Commands (click to expand)</summary>

```bash
scripts/go-test.sh                 # Go: build, vet, node --test, go test (-race where race-clean)
id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" \
  && docker run --rm --network none "$id"   # dashboard: tsc -b, eslint, prettier, vitest, build
scripts/runtime-e2e.sh             # browser runtime against fakes
scripts/e2e.sh                     # the merge gate: real control plane and engines, every lane
scripts/check-license-headers.sh
```

</details>

## Contribution requirements

- [ ] I have signed the [CLA](../blob/main/CLA.md), or will when CLA Assistant asks on this
      pull request (once per contributor; see [CONTRIBUTING.md](../blob/main/CONTRIBUTING.md#contributor-license-agreement))
