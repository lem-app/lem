# Staging, and promoting to production

Staging is a second control-plane instance that runs the newest commit of main
whose tests all passed, by itself, a few minutes after it passes. Production changes only when a
person runs `lem-promote` on it, and then takes exactly an image staging ran healthy for its soak,
even after staging moved on.

Staging needs STUN and a relay at its `LEM_TURN_HOST` for any connection across networks: the
relay host is also the only STUN server, so without it nothing connects from outside the machine's
own network. The bundle has no one-host mode, so run a small coturn beside the control plane,
outside the bundle.

Staging holds nothing of production's: no AWS key, DNS key, TURN secret, OAuth secret or SSH key
of production's. Its `lem.env` says `LEM_STAGING=on`, which production's never does.

## Development images

Run a development image only on a staging instance, and in production only through `lem-promote`.

## How staging updates itself

A switch left DOWN (a migration may have run, so the older image would refuse the database:
[`upgrade.md`](upgrade.md), "Rolling back") is fixed forward by a later green commit, deployed over it.
A deploy changes `/opt/lem`, `lem.env`'s `LEM_CONTROL_IMAGE` and the containers. It does not
install the host's units (`deploy/host/systemd`) or packages from the new tree: a change to them
needs `provision.sh` run again by hand, on staging first.

## Looking at it

```sh
sudo /opt/lem/deploy/bin/lem-staging-pull status   # the commit running, since when, the last error
journalctl -u lem-staging-pull --since today       # every run
journalctl -t lem | grep staging                   # its log lines
```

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

A paused staging still checks the health of what it runs, and records it.

## The record of the builds staging ran

Every run of `lem-staging-pull`, every 5 minutes, first checks the health of what runs: lem-control
running with no restart, its listening line, its `/healthz` directly and through nginx. It keeps a
line per run of a build in `/var/lib/lem/staging/runs`, the newest last:

```text
COMMIT DIGEST START LAST RESULT
```

`START` is when the build was deployed healthy, or first seen healthy; `LAST` its latest check that
passed, in seconds since the epoch on staging's clock. Every check between them passed, none more
than 10 minutes apart, on one start of lem-control. `RESULT` is `running` (the last line: it still
runs), `ended` (replaced, or no longer watched without a break: a gap in the checks, lem-control
started anew, which begins a new run) or `failed` (a check failed, or its deploy was unhealthy). The
newest 200 lines are kept. A copy in `/etc/lem/control/staging-runs` is what lem-control serves at
`/staging-runs`; production's never has one.

`lem-staging-pull status` prints the newest five.

## Setting up the staging host

As [`lightsail.md`](lightsail.md) and [`deploy.md`](deploy.md) "Provisioning" describe, with these
differences in `/etc/lem/lem.env`: `LEM_STAGING=on`, `LEM_APP_HOST=staging.example.org`,
`LEM_ORIGIN_SUFFIX=staging.example-frames.net`, `LEM_TURN_HOST` naming staging's own STUN and relay
server, staging's own OAuth client id and zone, and `LEM_CONTROL_IMAGE` set to a development image by digest (any
recent one: the first run moves on from it). Then, on the staging host only, the second mark, by
hand:

```sh
echo staging.example.org | sudo tee /etc/lem/staging-instance >/dev/null   # its LEM_APP_HOST
sudo chmod 0644 /etc/lem/staging-instance
```

Never on production. The GHCR
package `lem-control` must be public, so the host pulls without a token.

## Promoting to production

On the production CP instance, as a person:

```sh
sudo /opt/lem/deploy/bin/lem-promote --dry-run <commit>   # every check, and the steps it would take
sudo /opt/lem/deploy/bin/lem-promote <commit>
sudo /opt/lem/deploy/bin/lem-promote --newest             # the latest commit that passes them all
```

`lem-promote` takes a commit when:

- it is on main, and later than the commit production runs (`--allow-rollback` takes an earlier one,
  never across a migration; not with `--newest`);
- its full tier is green, and its image is signed by `publish-main.yml` on main for it;
- staging's record shows that exact image healthy in one run for the soak: 30 minutes, or 5 when every
  path that differs from production's commit is under `web/dashboard/`, `internal/control/web/` or
  `docs/` (a rule on paths: a migration or Go file is outside them). It prints which and why;
  `--soak MINUTES` names the time instead. Staging may have moved on since: a run that ended counts.
  Two shorter runs are not one long one;
- no run of it in the record failed;
- still on staging, staging's `/healthz` answers now.

`--newest` tries staging's commits later than production's, the latest first, and takes the first
that passes; when none does, production stays as it is and it exits 0. `--force-untested` skips the
record, and only with a named commit.

What production takes from staging is its record, over HTTPS from `LEM_STAGING_URL`, as it took
staging's page before: anyone who can change the record could already change that page. The record
says only how long an image ran healthy. Whether the commit is on main and later than production's,
its full tier and the image's digest and signature, production checks itself, from git, GitHub and
the registry, and the record's digest must be the one it verified.

A database migration still waits for a person: `lem-promote` runs only by hand, and it backs up the
database before the switch.

Set `LEM_STAGING_URL` to your staging dashboard's URL, such as `https://staging.example.org`; the
default is the hosted service's.

Unhealthy, and the record proves no migration can have run, it reverts by itself. Otherwise production stays on the new commit, DOWN, and it prints the two ways on: fix forward
through staging (`lem-promote --fix-forward`), or restore the backup
([`backup-restore.md`](backup-restore.md)) with the kept `lem.env` and bundle. A promotion cut short
(a reboot) is finished or put back by the next `lem-promote`. A snapshot of the host before a promotion that migrates is still wise
([`upgrade.md`](upgrade.md) step 2).

The relay meter on the TURN instance runs the lem-control image too. After a promotion, `lem-promote`
prints what to do there: set its `LEM_CONTROL_IMAGE` to the same digest, bring its bundle to the
commit, and run `lem-up` ([`upgrade.md`](upgrade.md) step 5).

## Checking an image by hand

The workflow and the bundle name `lem-app/lem` and `ghcr.io/lem-app/lem-control`: a fork that runs
its own staging changes them to its own, and makes its `lem-control` package public (GitHub, the
organization's Packages, `lem-control`, Package settings). To check an image by hand, from any
machine with Docker and cosign `v3.1.6`:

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
docker image inspect --format '{{json .Config.Labels}}' ghcr.io/lem-app/lem-control@$d   # the labels
docker run --rm --network none --entrypoint lem-control ghcr.io/lem-app/lem-control@$d schema
```
