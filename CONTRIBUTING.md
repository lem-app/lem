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
([licensing@lem.gg](mailto:licensing@lem.gg)). That is only possible if the maintainer can license the
whole codebase, your contributions included.

**How.** When you open your first pull request, [CLA Assistant](https://cla-assistant.io) comments
on it with a link. Follow it, sign in with GitHub and accept. The `license/cla` check turns green,
and your later pull requests pass without asking again. CLA Assistant checks
every commit author on the pull request, so the commit email must belong to your GitHub account
(set it in GitHub's email settings or with `git config user.email`). If you contribute on behalf
of your employer, or your employer owns what you write, check with them first and email
licensing@lem.gg if you have questions.

## Development setup

Everything builds and runs in Docker, through the scripts; nothing of the repository runs on your
host ([AGENTS.md](./AGENTS.md#running-it) says why). You need Docker with Compose and buildx,
Git, and disk space for the harness images. Fork [lem-app/lem](https://github.com/lem-app/lem),
then:

```bash
git clone https://github.com/<your-username>/lem.git
cd lem
git checkout -b fix/short-description
scripts/go-test.sh        # proves the setup works: Go build, vet and tests in Docker
```

[AGENTS.md](./AGENTS.md) says how the project works. New code comes with tests.

Colours, type, icons and shared components are in
[`web/design-system`](./web/design-system/README.md), with a catalog to work on them in.

## Checks

`scripts/gate.sh` runs what the pull-request gate runs for your change, but for the bundle,
installer and macOS suites and the browser runtime's Firefox and WebKit. Afterwards,
`scripts/e2e-clean.sh --mine` removes what this checkout left in Docker.

What a pull request runs is decided by its paths, in [`scripts/ci-table.txt`](scripts/ci-table.txt):
the first class a path matches names its suites, and a change to security code runs all of that
code's own; a change to what decides that runs every suite. A path no class matches is refused, so a
new directory adds a line there. The merge queue then checks that the merged tree builds, and
[`full.yml`](.github/workflows/full.yml) runs every suite on main, one run for all that merged
meanwhile. While that run is red, nothing merges but its
fix: a `gh pr revert`, labelled `fixes-main`. A release takes only a commit on which every suite passed.

## Pull requests

Push your branch to your fork and open a pull request against `main`, titled `area: what changed`
(for example `terminal: paste on Ctrl+V`). CI must pass, and a maintainer reviews it.

Keep a pull request to one change, and update the docs it affects in it.

A change that whoever uses Lem will notice says so in `changelog.d/<branch>.md` (`/` as `-`), as it
will read in the changelog, links included:

```markdown
### Fixed

- What changed. A second line
  is indented by two spaces.
```

The sections are Added, Changed, Deprecated, Removed, Fixed and Security.
`scripts/changelog.sh` prints what the next release has so far; `CHANGELOG.md` is written at a release.

## Code of conduct

Everyone taking part in Lem follows the [Code of Conduct](./CODE_OF_CONDUCT.md) (Contributor
Covenant 2.1). Report problems to **conduct@lem.gg**.
