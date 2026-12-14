<!--
Thanks for contributing to Lem! Fill in what applies and delete what doesn't.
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

- [ ] **Tests** — new code has tests; every security control has a test that
      fails without it
- [ ] **Gates** — `scripts/gate.sh` passes (see [CONTRIBUTING.md](../blob/main/CONTRIBUTING.md#checks))

## Contribution requirements

- [ ] I have signed the [CLA](../blob/main/CLA.md), or will when CLA Assistant asks on this
      pull request (once per contributor; see [CONTRIBUTING.md](../blob/main/CONTRIBUTING.md#contributor-license-agreement))
