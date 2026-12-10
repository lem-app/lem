# Staging, and promoting to production

Staging is a second control-plane instance, `lem-staging`, that runs the newest commit of main
whose tests all passed, by itself, a few minutes after it passes. Production changes only when a
person runs `lem-promote` on it, and then takes exactly the image staging ran.

| | Production | Staging |
|---|---|---|
| Dashboard | `app.lem.gg` | `staging.lem.gg` |
| Frames | `*.lemhosted.app` | `*.staging.lemhosted.app` |
| Relay | `lem-turn-2` | none (connections are direct only) |
| Data | the service's | its own, empty at first, may be wiped |
| Sign-in | the production OAuth client | its own client, in a Testing-mode project, by allowlist |
| Updates | `lem-promote`, by a person | `lem-staging-pull`, every 5 minutes |

Staging holds nothing of production's: no AWS key, DNS key, TURN secret, OAuth secret or SSH key
of production's. Its `lem.env` says `LEM_STAGING=on`, which production's never does. With it on,
the dashboard's sign-in page and top bar say "Staging", and nothing else differs.

## Development images

Every push to main runs `.github/workflows/publish-main.yml`. It builds the control-plane image
from that commit with `deploy/bin/lem-build-image` (from source, as
`LEM_ALLOW_UNTAGGED=1 deploy/bin/lem-build-image` does by hand), pushes it as

```
ghcr.io/lem-app/lem-control:main-<full 40-character commit>
```

and nothing else: no `latest`, no `main`, no version tag. A commit whose image already exists is not
built again. The image is labelled `org.opencontainers.image.title` "lem-control (development
build of main, not a release)", `org.opencontainers.image.description` "Unsupported development
build of main. Not a release. Releases: github.com/lem-app/lem/releases", its version `main-<commit>`,
its revision the commit, and `org.lem.release.signed="no: built from source"`.

**What it is not.** Not a release. Releases are still made only as ADR-0005 says: a tag, the
maintainer's minisign signature, `lem-build-image --release`, and [`upgrade.md`](upgrade.md).
Nothing outside this project's own staging and production should run a development image.

**How it is signed.** With cosign, keyless: the workflow's GitHub OIDC token obtains a short-lived
certificate from Sigstore that names the workflow file, `refs/heads/main`, the repository and the
commit, and the signature over the image's digest is recorded in Sigstore's public log. No key is
stored anywhere. Whoever pulls checks that certificate with cosign alone, without a GitHub token:

```sh
cosign verify \
  --certificate-identity https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-github-workflow-repository lem-app/lem \
  --certificate-github-workflow-ref refs/heads/main \
  --certificate-github-workflow-sha <commit> \
  --certificate-github-workflow-trigger push \
  ghcr.io/lem-app/lem-control@sha256:<digest>
```

The instances use the cosign that `deploy/pins.env` pins (`COSIGN_VERSION`, and the SHA-256 of
its linux/amd64 binary); `deploy/bin/lem-deploy.sh` downloads it to `/usr/local/lib/lem/` the first
time and keeps it only if that SHA-256 matches. GitHub's own artifact attestations were the other
choice; `gh attestation verify` needs a GitHub token except with a bundle downloaded beforehand,
while `cosign verify` needs nothing but the binary.

## How staging updates itself

`lem-staging-pull.timer` runs `/opt/lem/deploy/bin/lem-staging-pull` every 5 minutes, as root. One
run:

1. Refuses unless `lem.env` says `LEM_STAGING=on`, and takes a lock (a second run at the same time
   does nothing). A run cut short earlier (a reboot, `systemctl stop`) is finished first, or
   reverted.
2. Asks GitHub's public API, without a token, for main's latest 100 workflow runs. Unauthenticated,
   GitHub allows 60 requests an hour from one address. Every answer is kept with its ETag and asked
   again with `If-None-Match`, so an unchanged one comes back as 304. A run makes 1 to 4
   requests.
3. Takes the newest commit pushed to main that is later than the one running and has the full tier
   green, by the rule `release-check.yml` applies to a release's commit (`deploy/bin/lem-green`):
   for each of main's workflows, its newest run on the commit completed successfully, and every
   job that run must hold succeeded. A run still in progress is not green. Its jobs are read with
   one more request. The pull-request `gate` check never runs on main's commits: on main, these
   workflows are the tests, and they cover every suite the gate can run. The commit's image must
   have been published (`publish-main.yml` green). A red or pending commit is skipped, and an
   older green one taken. Staging never goes back to an earlier commit than the one it runs.
4. Resolves `main-<commit>` to its digest, and verifies the signature as above for that commit. A
   digest not signed by `publish-main.yml` on main for that commit changes nothing.
5. Pulls the image by digest and checks its revision label. Asks the new image and the running one
   for the newest migration each holds (`lem-control schema`). If the new one is higher, or either
   cannot say, it backs up the database first (`lem-backup`, to `/var/lib/lem/staging/backups/`;
   the newest three are kept).
6. Fetches the commit's tree with git, so the bundle and the image are the same commit. Git checks
   every object against its name, so the tree is that commit's or the fetch fails. Keeps
   `lem.env` and `/opt/lem` in `/var/lib/lem/staging/previous/`, makes `/opt/lem` exactly that
   tree, sets `LEM_CONTROL_IMAGE=ghcr.io/lem-app/lem-control@sha256:…` and runs `lem-up`.
7. Checks what the operators check: `lem-control` runs the new image, has restarted 0 times, has
   logged `lem-control: listening`, and `https://staging.lem.gg/healthz` answers 200, and still
   so 15 seconds later. It waits up to 2 minutes.
8. Unhealthy, with no migration possible: puts back the kept `lem.env` and bundle, runs `lem-up`,
   and records the commit as failed. Unhealthy after a migration may have run: leaves staging on
   the new commit, says so in the log and in `status` ("DOWN after a migration"), and does not
   swap the image back, because the older image would refuse the migrated database
   ([`upgrade.md`](upgrade.md), "Rolling back"). A later green commit fixes forward.

A commit that was unhealthy is not tried again. A failure before the switch (a download, the
signature) changes nothing and is tried again at the next run.

## Looking at it

```sh
sudo /opt/lem/deploy/bin/lem-staging-pull status   # the commit running, since when, the last error
journalctl -u lem-staging-pull --since today       # every run
journalctl -t lem | grep staging                   # its log lines
```

Anyone can see what staging runs: its dashboard page carries
`<meta name="lem-staging" content="<commit> <digest> <start time>">`. The commit is public source
and the image a public build of it, so nothing in it is secret. `lem-promote` reads it. Production's
page has the same tag, empty.

To try a failed commit again: `sudo sed -i '/^failed=/d' /var/lib/lem/staging/state`.

## Pausing it

```sh
sudo touch /var/lib/lem/staging/paused             # runs do nothing until it is removed
sudo rm /var/lib/lem/staging/paused
# or stop the timer itself:
sudo systemctl disable --now lem-staging-pull.timer
sudo systemctl enable --now lem-staging-pull.timer
```

## Setting up the staging host

As [`lightsail.md`](lightsail.md) and [`deploy.md`](deploy.md) "Provisioning" describe, with these
differences in `/etc/lem/lem.env`: `LEM_STAGING=on`, `LEM_APP_HOST=staging.lem.gg`,
`LEM_ORIGIN_SUFFIX=staging.lemhosted.app`, a `LEM_TURN_HOST` that names no running relay, staging's
own OAuth client id and zone, and `LEM_CONTROL_IMAGE` set to a development image by digest (any
recent one: the first run moves on from it). `provision.sh` installs `jq` and `git`, and installs and
enables `lem-staging-pull.timer` only where `LEM_STAGING=on`; on any other host it removes the
timer if it finds one. The GHCR package `lem-control` must be public, so the host pulls without a
token.

## Promoting to production

On the production CP instance, as a person:

```sh
sudo /opt/lem/deploy/bin/lem-promote --dry-run <commit>   # every check, and the steps it would take
sudo /opt/lem/deploy/bin/lem-promote <commit>
```

It refuses unless:

- the commit is on main and the full tier is green on it (the same rule as above);
- `main-<commit>` names a digest signed by `publish-main.yml` on main for that commit;
- staging (`LEM_STAGING_URL`, default `https://staging.lem.gg`) answers `/healthz` 200 and its page
  names that commit and that digest, started at least 30 minutes ago (`--soak MINUTES` to change
  it). `--force-untested` skips this check and says so in the log;
- `lem.env` does not say `LEM_STAGING=on`, and no other `lem-promote` is running.

Then it takes staging's steps, with the exact digest staging ran: `lem-backup` first, always, to
`/root/lem-control-pre-<commit7>.tar`; `lem.env` kept as `/etc/lem/lem.env.pre-<commit7>` and the
bundle as `/root/lem-bundle-pre-<commit7>.tar`; `/opt/lem` made the commit's tree,
`LEM_CONTROL_IMAGE` the digest, `lem-up`, the health checks. Unhealthy with no migration possible:
it reverts by itself and exits 1. Unhealthy after a migration may have run: production stays on
the new commit and it prints the two ways on: fix forward through staging, or restore the backup
([`backup-restore.md`](backup-restore.md)) with the kept `lem.env` and bundle. A Lightsail snapshot
before a promotion that migrates is still wise ([`upgrade.md`](upgrade.md) step 2).

The relay meter on the TURN instance runs the lem-control image too. After a promotion, `lem-promote`
prints what to do there: set its `LEM_CONTROL_IMAGE` to the same digest, bring its bundle to the
commit, and run `lem-up` ([`upgrade.md`](upgrade.md) step 5).

## Before the first image exists

`publish-main.yml` runs only on pushes to main, so nothing of it can run before it is merged.
After the merge that adds it, make the `lem-control` package public (GitHub, the organization's
Packages, `lem-control`, Package settings), then check its first image by hand, from any machine
with Docker and cosign `v3.1.6`:

```sh
c=$(git ls-remote https://github.com/lem-app/lem.git refs/heads/main | cut -f1)   # or the merge commit
docker buildx imagetools inspect ghcr.io/lem-app/lem-control:main-$c               # the digest
d=$(docker buildx imagetools inspect ghcr.io/lem-app/lem-control:main-$c --format '{{json .Manifest}}' | jq -r .digest)
cosign verify \
  --certificate-identity https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-github-workflow-repository lem-app/lem \
  --certificate-github-workflow-ref refs/heads/main \
  --certificate-github-workflow-sha $c \
  --certificate-github-workflow-trigger push \
  ghcr.io/lem-app/lem-control@$d
docker pull ghcr.io/lem-app/lem-control@$d
docker image inspect --format '{{json .Config.Labels}}' ghcr.io/lem-app/lem-control@$d   # the labels above
docker run --rm --network none --entrypoint lem-control ghcr.io/lem-app/lem-control@$d schema
```
