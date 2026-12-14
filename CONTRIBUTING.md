# Contributing to Lem

Bug reports, fixes, docs and features are welcome. For anything bigger than a small fix, open an
issue first so we can agree on the approach before you write the code. Questions and chat go to
[Discord](https://discord.gg/xY4XXKJDZZ).

## Issues

Open an [issue](https://github.com/lem-app/lem/issues/new/choose) with the bug or feature template.
Security vulnerabilities do not go in issues: see [SECURITY.md](./SECURITY.md).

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

Everything builds and runs in Docker, through the scripts; nothing of the repository runs on your
host ([AGENTS.md](./AGENTS.md#run-things-in-containers)). You need Docker with Compose and buildx,
Git, and disk space for the harness images. Fork [lem-app/lem](https://github.com/lem-app/lem),
then:

```bash
git clone https://github.com/<your-username>/lem.git
cd lem
git checkout -b fix/short-description
scripts/go-test.sh        # proves the setup works: Go build, vet and tests in Docker
```

[AGENTS.md](./AGENTS.md) holds the layout and the project's rules for people and AI assistants
alike. New code comes with tests.

## Checks

`scripts/gate.sh` runs what the pull-request gate runs for your change; the other scripts are in
[AGENTS.md](./AGENTS.md#run-things-in-containers). CI runs the rest in the merge queue. Afterwards,
`scripts/e2e-clean.sh --mine` removes what this checkout left in Docker.

## Pull requests

1. Push your branch to your fork and open a pull request against `main`, titled
   `area: what changed` (for example `terminal: paste on Ctrl+V`).
2. Fill in the template.
3. Sign the CLA if CLA Assistant asks.
4. CI must pass, and a maintainer reviews it.

Keep a pull request to one change, and update the docs it affects in it.

## Code of conduct

Everyone taking part in Lem follows the [Code of Conduct](./CODE_OF_CONDUCT.md) (Contributor
Covenant 2.1). Report problems to **blake@lem.gg**.
