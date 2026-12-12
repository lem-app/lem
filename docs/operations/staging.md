# Staging, and promoting to production

Staging is a second control-plane instance, `lem-staging`, that runs the newest commit of main
whose tests all passed, by itself, a few minutes after it passes. Production changes only when a
person runs `lem-promote` on it, and then takes exactly the image staging ran.

| | Production | Staging |
|---|---|---|
| Dashboard | `app.lem.gg` | `staging.lem.gg` |
| Frames | `*.lemhosted.app` | `*.staging.lemhosted.app` |
| STUN and relay | `lem-turn-2` | a small coturn beside the control plane, outside the bundle |
| Data | the service's | its own, empty at first, may be wiped |
| Sign-in | the production OAuth client | its own client, in a Testing-mode project, by allowlist |
| Updates | `lem-promote`, by a person | `lem-staging-pull`, every 5 minutes |

Staging needs STUN and a relay at its `LEM_TURN_HOST` for any connection across networks: the
relay host is also the only STUN server, so without it nothing connects from outside the machine's
own network. Ours runs a small coturn beside the control plane, outside the bundle, until the bundle
supports a one-host mode.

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

1. Refuses unless both marks of the staging instance are there: `lem.env`'s own line
   `LEM_STAGING=on` (never the environment), and the marker `/etc/lem/staging-instance`, root's,
   naming `LEM_APP_HOST` (see "Setting up the staging host"). Takes a lock (a second run at the
   same time does nothing). A switch cut short earlier (a reboot, `systemctl stop`) is finished
   or put back first (step 8).
2. Asks GitHub's public API, without a token, for main's latest 100 workflow runs. Unauthenticated,
   GitHub allows 60 requests an hour from one address, a 304 included. Every answer is kept with
   its ETag and asked again with `If-None-Match`; answers not asked for a week are dropped. A run
   makes 1 to 4 requests. A refusal (403, 429) fails the run; the next one asks again.
3. Takes the newest commit pushed to main that has the full tier green (`deploy/bin/lem-green`,
   with `release-check.yml`'s table of workflows, suites and jobs: `scripts/ci-full-green.sh
   --want`): for each of main's workflows, its newest *successful* run on the commit from a push,
   the schedule or a manual run (a later failed re-run of the same commit does not cancel it), and
   in that run every job the table lists, each succeeded (each job's newest attempt, every page of
   them). A workflow with no successful run, still in progress or failed, is not green. The
   pull-request `gate` check
   never runs on main's commits: on main, these workflows are the tests, and they cover every suite
   the gate can run. The commit's image must have been published (`publish-main.yml` green). A
   red or pending commit is skipped, and an older green one taken. The commit must be later than
   the one running, which is read from the running image's own revision label, and "later" is
   decided by git from main's history (a clone of its commits only), never from the API: staging
   never goes back.

   **A suite main skipped by reuse** (the lead's decision, 2026-12-09: a staging that finds no
   deployable commit is of no use). Since `reuse.yml`, main's push run skips a suite whose pull
   request ran it green on the same tree. A job the table lists may then be `skipped` and still
   count, only when all of these hold, and refused otherwise (an API error, an unknown conclusion,
   a missing job, an attempt that is not 1):
   1. the workflow's suite in the table is not `-`: `e2e.yml`, `dashboard.yml` and `ci.yml` must
      always have run green on main;
   2. the run is its first attempt (`run_attempt` 1): a re-run's skip counts for nothing;
   3. every attempt of every listed job of that workflow in the run (the commit's check runs, all
      of them) is a success or skipped: none failed, was cancelled, or ended any other way, and
      the run's job `reuse / tested on its pull request? (<suite>)` succeeded. A matrix skipped
      whole is never expanded: GitHub lists one job under its unexpanded name
      (`runtime-e2e (${{ matrix.engine }} ${{ matrix.shard }}/2)`). Only the workflow's own
      matrix job name counts (lem-green's `unexpanded` table, checked against the workflows and
      kept equal to `scripts/ci-full-green.sh --unexpanded`, release-check's same rule),
      only as a skip, and only for a listed job of that run it can expand to; under any other
      conclusion the run is not green;
   4. the commit is main's, as for any commit. Staging does not run a separate on-main check: it
      relies on the commit's image being signed by `publish-main.yml` for a push to
      `refs/heads/main` (the certificate's identity, verified for that commit), and on the commit
      descending, by git, from the one running. `lem-promote` also checks with git that the commit
      is on main.

   A skip can come only from `reuse.yml`: `scripts/harness-test.sh` fails if a job of a reusable
   workflow carries any job condition but the reuse one (or, in `macos-installer.yml`, success of
   the job before it), or if a job of `e2e.yml`, `dashboard.yml` or `ci.yml` carries any condition
   at all. Without that guard, a later `if: false` on a suite would make a never-run suite count.

   What this trusts: main's own run decided the skip, with `reuse.yml`. Staging does not prove again
   that the pull request's run stands for this tree; it has no token, and does not copy
   `scripts/ci-reuse.sh`. That independent proof stays `release-check.yml`'s, which every tagged
   release still passes. Promotion applies the same rule as staging.
4. Resolves `main-<commit>` to its digest, and verifies the signature as above for that commit. A
   digest not signed by `publish-main.yml` on main for that commit changes nothing.
5. Refuses, changing nothing and blaming nothing, if `lem-control` is already unhealthy (below)
   or if less than 2 GB is free (`LEM_DEPLOY_MIN_FREE_MB`). Pulls the image by digest and checks
   its revision label. Asks the new image and the running one for the newest migration each holds
   (`lem-control schema`, a minute at most). A lower one is refused. If the new one is higher, or
   either cannot say, it backs up the database first (`lem-backup`, to
   `/var/lib/lem/staging/backups/`, the newest three kept); a backup that is empty or holds no
   `control.db` stops the switch.
6. Fetches the commit's tree with git, so the bundle and the image are the same commit. Git checks
   every object against its name, so the tree is that commit's or the fetch fails. Keeps
   `lem.env` and `/opt/lem` in `/var/lib/lem/staging/previous/`, then writes the record of the
   switch there (`switching`: the commit, the new image, the previous one, whether a migration
   is possible) and reads it back. Until that record is on disk intact (a full disk stops here),
   nothing of the instance has changed. Then it makes `/opt/lem` exactly that tree, then sets
   `LEM_CONTROL_IMAGE=ghcr.io/lem-app/lem-control@sha256:…`, then runs `lem-up`.
7. Checks `lem-control`'s own health: it runs the new image, has restarted 0 times, has logged
   `lem-control: listening`, its `/healthz` answers 200 when asked from nginx's container
   (`http://control:8082`), and `https://staging.lem.gg/healthz` answers through nginx; still so
   15 seconds later. It waits up to 2 minutes. A 503 `warning` there is the host self-check's flag
   (`lem-selfcheck status`: a certificate near expiry, the disk), not `lem-control`'s, and does
   not count against the commit.
8. Unhealthy (or a switch found cut short and still unhealthy once finished): the image goes back
   only on positive evidence that no migration ran, read from the record: it is intact, and
   either `lem.env` still names the previous image (the image was never switched: only the bundle
   goes back) or both images hold the same migrations, both known. Then it puts back the kept
   files, runs `lem-up`, and records the commit as failed. In every other case (a migration
   possible, an image whose schema is unknown, a record missing or damaged) it leaves staging as it
   is, says DOWN in the log and in `status`, and sets the record aside as `switching.left`: the
   older image would refuse a migrated database ([`upgrade.md`](upgrade.md), "Rolling back"). A
   later green commit fixes forward, deployed over the DOWN instance.

A commit that was unhealthy is not tried again. A failure before the switch (a download, the
signature, an unhealthy instance, a full disk) changes nothing and is tried again at the next run.
After a healthy switch, every other `ghcr.io/lem-app/lem-control` image but the one running and the
one before it is removed, by ID.

A deploy changes `/opt/lem`, `lem.env`'s `LEM_CONTROL_IMAGE` and the containers. It does not
install the host's units (`deploy/host/systemd`) or packages from the new tree: a change to them
needs `provision.sh` run again by hand, on staging first.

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

To try a failed commit again: `sudo sed -i '/^failed=/d' /var/lib/lem/staging/state`. After a
switch left DOWN, `/var/lib/lem/staging/previous/` holds the `lem.env` and bundle from before it
and `switching.left`, its record; the backup is in `/var/lib/lem/staging/backups/`.

## Pausing it

```sh
sudo touch /var/lib/lem/staging/paused             # runs do nothing until it is removed
sudo rm /var/lib/lem/staging/paused
# or stop the timer itself:
sudo systemctl disable --now lem-staging-pull.timer
sudo systemctl enable --now lem-staging-pull.timer
```

Staging moves to every green commit of main, and `lem-promote` wants it to have run the commit for
30 minutes. When main moves fast, pause staging on the commit to promote, wait, promote, then
remove `paused`.

## Setting up the staging host

As [`lightsail.md`](lightsail.md) and [`deploy.md`](deploy.md) "Provisioning" describe, with these
differences in `/etc/lem/lem.env`: `LEM_STAGING=on`, `LEM_APP_HOST=staging.lem.gg`,
`LEM_ORIGIN_SUFFIX=staging.lemhosted.app`, `LEM_TURN_HOST` naming staging's own STUN and relay
server, staging's own OAuth client id and zone, and `LEM_CONTROL_IMAGE` set to a development image by digest (any
recent one: the first run moves on from it). Then, on the staging host only, the second mark, by
hand:

```sh
echo staging.lem.gg | sudo tee /etc/lem/staging-instance >/dev/null   # its LEM_APP_HOST
sudo chmod 0644 /etc/lem/staging-instance
```

Never on production: `lem-promote` refuses to run where this file exists, where `lem.env` says
`LEM_STAGING=on`, or where `LEM_APP_HOST` is staging's host. `provision.sh` installs `jq` and `git`,
and installs and enables `lem-staging-pull.timer` only where `LEM_STAGING=on` and the marker is
root's and names `LEM_APP_HOST`; on any other host it removes the timer if it finds one. The GHCR
package `lem-control` must be public, so the host pulls without a token.

## Promoting to production

On the production CP instance, as a person:

```sh
sudo /opt/lem/deploy/bin/lem-promote --dry-run <commit>   # every check, and the steps it would take
sudo /opt/lem/deploy/bin/lem-promote <commit>
```

It refuses unless:

- this is not the staging instance: `lem.env` does not say `LEM_STAGING=on`, there is no
  `/etc/lem/staging-instance`, and `LEM_APP_HOST` is not staging's host;
- the commit is on main and later than the one production runs (its image's revision label),
  both decided by git from main's history. `--allow-rollback` takes an earlier commit, or one it
  cannot compare, and says so in the log; a commit whose image holds fewer migrations than the
  running one is refused even then;
- the full tier is green on it (the same rule as above);
- `main-<commit>` names a digest signed by `publish-main.yml` on main for that commit;
- staging (`LEM_STAGING_URL`, default `https://staging.lem.gg`) answers `/healthz` 200 (or 503
  `warning`, staging's host self-check) and its page names that commit and that digest, started at
  least 30 minutes ago (`--soak MINUTES` to change it). `--force-untested` skips this check and
  says so in the log;
- production's `lem-control` is healthy now (`--fix-forward` deploys over an unhealthy one), there
  is room on the disk, and no other `lem-promote` is running.

Then it takes staging's steps, with the exact digest staging ran: `lem-backup` first, always, to
`/root/lem-control-pre-<commit7>.tar`; `lem.env` kept as `/etc/lem/lem.env.pre-<commit7>` and the
bundle as `/root/lem-bundle-pre-<commit7>.tar` (the newest three of each are kept, older ones
removed); `/opt/lem` made the commit's tree, `LEM_CONTROL_IMAGE` the digest, `lem-up`, the health
checks. Unhealthy, and the record proves no migration can have run: it reverts by itself and exits
1. Otherwise production stays on the new commit, DOWN, and it prints the two ways on: fix forward
through staging (`lem-promote --fix-forward`), or restore the backup
([`backup-restore.md`](backup-restore.md)) with the kept `lem.env` and bundle. A promotion cut short
(a reboot) is finished or put back by the next `lem-promote`, which first copies its kept files to
those names. A Lightsail snapshot before a promotion that migrates is still wise
([`upgrade.md`](upgrade.md) step 2).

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
