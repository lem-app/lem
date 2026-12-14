# Contributing to Lem

Bug reports, fixes, docs and features are welcome. For anything bigger than a small fix, open an
issue first so we can agree on the approach before you write the code. Questions and chat go to
[Discord](https://discord.gg/xY4XXKJDZZ).

## Reporting bugs

Open an [issue](https://github.com/lem-app/lem/issues/new/choose) with the bug template. Include:

- the output of `lem version` (or the commit, if you built from source)
- your OS (Linux distribution or macOS version, and CPU architecture) and, for anything in the
  browser, the browser and its version
- the steps that reproduce it, what you expected, and what happened
- relevant logs: engine output, control-plane output or the browser console. Redact tokens,
  cookies, permits and keys.

Lem supports Linux (amd64, arm64) and Apple-silicon Macs with macOS 15 or later. Windows is not
supported.

Security vulnerabilities do not go in issues: see [SECURITY.md](./SECURITY.md).

## Feature requests

Search the existing issues first, then open one with the feature template. Describe the problem
you are trying to solve before the solution you have in mind. Check what Lem does not do yet in the
README.

## Your first contribution

Issues labelled [good first issue](https://github.com/lem-app/lem/labels/good%20first%20issue)
are scoped so that you do not need to know the whole codebase. Issues labelled
[help wanted](https://github.com/lem-app/lem/labels/help%20wanted) are ones we would like
someone to take. Say on the issue that you are working on it.

## Contributor License Agreement

Before we can merge your first pull request, you sign the [Lem CLA](./CLA.md), once.

**Why.** Lem is AGPL-3.0-or-later, and is also offered under commercial licences
([blake@lem.gg](mailto:blake@lem.gg)). That is only possible if the maintainer can license the
whole codebase, your contributions included.

**How.** When you open your first pull request, [CLA Assistant](https://cla-assistant.io) comments
on it with a link. Follow it, sign in with GitHub and accept. The `license/cla` check turns green,
and your later pull requests pass without asking again. CLA Assistant checks
every commit author on the pull request, so the commit email must belong to your GitHub account
(set it in GitHub's email settings or with `git config user.email`). If you contribute on behalf
of your employer, or your employer owns what you write, check with them first and email
blake@lem.gg if you have questions.

## Development setup

Everything builds and runs in Docker. Never build or run Lem's code, its dependencies or an
installer on your host: no `go build`, `go test`, `pnpm install` or `node` there. The scripts
build images and run in containers, without bind-mounting your home directory.

You need:

- Docker with Compose and buildx
- Git
- disk space for the harness images and build cache (see [`e2e/README.md`](./e2e/README.md))

You do not need Go, Node or pnpm installed.

Fork [lem-app/lem](https://github.com/lem-app/lem) on GitHub, then:

```bash
git clone https://github.com/<your-username>/lem.git
cd lem
git checkout -b fix/short-description
scripts/go-test.sh        # proves the setup works: Go build, vet and tests in Docker
```

The layout is in [AGENTS.md](./AGENTS.md#layout).

## Rules for changes

[AGENTS.md](./AGENTS.md) holds the project's rules for people and AI assistants alike. Also:

- **TypeScript:** `pnpm`, never npm or yarn.
- **Tests** for new code.

## Checks

Run what your change touches. All of these run in containers.

```bash
scripts/gate.sh                     # what the pull-request gate runs for the paths you changed
scripts/check-license-headers.sh
scripts/go-test.sh -run TestFoo -v  # extra arguments go to `go test`

# Dashboard: tsc -b, eslint, prettier --check, vitest, build, with no network
id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" \
  && docker run --rm --network none "$id"

scripts/runtime-e2e.sh              # browser runtime against fakes
E2E_LANES=chromium scripts/e2e.sh   # one lane of the end-to-end gate
```

**The end-to-end harness is the merge gate.** Green unit suites are not evidence that the system
works. CI runs the lanes your change reaches on your pull request, and every lane of
`scripts/e2e.sh` it needs (Chromium, Firefox, WebKit and the Go probe, among others) in the merge
queue before it lands on main, so you do not need to run them all locally. See
[`e2e/README.md`](./e2e/README.md) for what it proves.

The harnesses use a lot of disk. Check `df -h /` first. Afterwards, `scripts/e2e-clean.sh --mine`
removes this checkout's containers, networks and images. Never run a global prune
(`docker system prune` and the like): the scripts clean up only what they created.

## Pull requests

1. Push your branch to your fork and open a pull request against `main`.
2. Fill in the template: what changed and why, the linked issue, and what you ran to test it.
3. Sign the CLA if CLA Assistant asks.
4. CI must pass, and a maintainer reviews it. Expect questions and requested changes.

Keep a pull request to one change. Write commit messages that say what changed in the summary
line (for example `Terminal: paste on Ctrl+V`) and why in the body. Update the docs a change
affects in the same pull request.

## Code of conduct

Everyone taking part in Lem follows the [Code of Conduct](./CODE_OF_CONDUCT.md) (Contributor
Covenant 2.1). Report problems to **blake@lem.gg**.
