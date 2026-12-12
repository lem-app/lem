# Upgrades and rollback (ADR-0006 §3.7, §9.2)

Two kinds of change reach an instance: a new **lem-control** (a release), and new **pinned images**
(nginx, coturn, lego: `deploy/pins.env`). Both happen in the maintenance window (Sunday 03:00
Pacific, `LEM_MAINTENANCE_CALENDAR`) unless a CVE says sooner, and both pass the gates first.

## The gates, before anything is deployed

On the commit to deploy, in a checkout (never on an instance):

```sh
scripts/go-test.sh && scripts/e2e.sh && scripts/bundle-test.sh
```

`scripts/bundle-test.sh` runs the same compose files, scripts, images and configuration templates
the instances will run. A coturn bump also re-runs the credential-expiry measurement (H3,
`E2E_CONTROL_CONFIG=control-ttl1m.json LEM_E2E_TURN_MEASURE=12 E2E_LANES=probe scripts/e2e.sh`,
[`coturn.md`](coturn.md)).

## Getting an image onto the instance

ADR-0005 ships no image (its Q7): a release carries the signed, reproducible control-plane tarball
`lem-control_V_linux_amd64.tar.gz` (the binary, the dashboard build, the frame runtime). The image
is made from that tarball on the workstation, after the whole release has verified against the key
set the release's own commit pins, and carried over as a tar:

```sh
git checkout v0.1.0                              # a clean checkout of the release's tag
gh release download v0.1.0 --repo lem-app/lem --dir /tmp/lem-v0.1.0
deploy/bin/lem-build-image --release /tmp/lem-v0.1.0 /tmp/lem-control-v0.1.0.tar.gz
#   lem-build-image: release v0.1.0 (commit ...), verified and signed; manifest sha256 ...
#   image id here: sha256:d5b0...         <- this machine's image store only: not for lem.env
#   /tmp/lem-control-v0.1.0.tar.gz sha256 9e7a...   <- the identity to check on the instance
scp /tmp/lem-control-v0.1.0.tar.gz ubuntu@CP_IP:/tmp/
# then, on the instance:
echo "9e7a...  /tmp/lem-control-v0.1.0.tar.gz" | sha256sum -c      # must say OK; stop otherwise
gunzip -c /tmp/lem-control-v0.1.0.tar.gz | sudo docker load
#   Loaded image ID: sha256:1580...       <- the value for LEM_CONTROL_IMAGE in /etc/lem/lem.env
sudo docker image inspect --format '{{index .Config.Labels "org.lem.release.manifest-sha256"}}' sha256:1580...
#   the manifest sha256 lem-build-image printed (a source build: org.opencontainers.image.revision)
rm /tmp/lem-control-v0.1.0.tar.gz
```

**Which identity to compare.** Not the image id: Docker's classic image store and its containerd
image store (Docker 29's default on a fresh install) give the same image different ids (first
deployment, 2026-11-29: built as `sha256:d5b0647e…` on the workstation, loaded as
`sha256:1580f97e…` on the instance, where the workstation's id does not exist). The operator checks
the tar's SHA-256, which `lem-build-image` printed, on the instance before `docker load`, and pins
the id `docker load` prints there; the label check ties that id to the release (the manifest hash
the verification checked). Whether `lem-build-image` could print an id that is the same in both
stores (an OCI export, the manifest digest) is **not verified**: this repository's tests run on the
classic store only, and nothing here relies on it.

`--release` builds `deploy/control/Dockerfile.release`: `lem-release verify -pinned` over the whole
directory (the manifest and `install.sh` signed by a pinned key with the release's trusted comments,
every file with its signed size and hash, every engine tarball pinning that key), then the release's
own `lem-control` and `share/` copied into the image, unchanged; the image's labels and
`/usr/share/doc/lem-control/RELEASE` record the version, commit and manifest hash. An unsigned,
wrongly signed or altered release fails the build and nothing is written; so does a release not
signed by the release key (`7203A5CFE7822481`, the key ceremony of 2026-11-29,
`docs/release/README.md` §1), and a checkout that is
not the release's commit, or whose tag `vX.Y.Z` (fetched: `git fetch --tags`) names another commit.
Both modes build for `linux/amd64` (the instances'), whatever the workstation is: an arm64 laptop
needs no emulation, since nothing runs inside the target image while it is built.

**The release notes record** the tag and commit, the manifest's SHA-256 (or "built from source at
<commit>, not from the signed release"), the tar's SHA-256, and the id `docker load` printed on the
instance: the `LEM_CONTROL_IMAGE` in force.

**The fallback**, when no signed release exists yet (before v0.1.0 is published) or for a test build:
`deploy/bin/lem-build-image /tmp/lem-control-<commit>.tar.gz` (no `--release`) builds lem-control
from source (`deploy/control/Dockerfile`). It wants a tagged checkout, and before v0.1.0
no release tag exists, so the first deployment built an untagged, clean commit with
`LEM_ALLOW_UNTAGGED=1 deploy/bin/lem-build-image /tmp/lem-control-<commit>.tar.gz` (first
deployment, 2026-11-29). That image is **not the signed artifact**: another, unsigned build of the
binary and the dashboard, labelled `org.lem.release.signed="no: built from source"`. When it is
deployed, the release notes say "lem-control image built from source at <commit>, not from the
signed release". It is carried over and loaded the same way: the tar's SHA-256, then the id
`docker load` prints.

**Development builds of main, on the hosted service:** staging runs main's newest green commit by
itself, and production takes a commit staging ran with `lem-promote`, which pulls the signed
development image by digest, backs up, switches and checks ([`staging.md`](staging.md)). It replaces
the build, copy and `docker load` above for those builds only; releases are deployed as above.

Compose refuses to start an image id that is not loaded (`pull_policy: missing` cannot pull an
id), so a wrong `LEM_CONTROL_IMAGE` fails at `lem-up`, never silently.

## Upgrading lem-control

1. The image is loaded on the instance (above: the tar's SHA-256 checked first) and the id
   `docker load` printed there recorded.
2. A snapshot, named for the release with hyphens (`lem-cp-pre-v0-1-3` for v0.1.3, as every
   upgrade so far):
   `aws lightsail create-instance-snapshot --instance-name lem-cp --instance-snapshot-name lem-cp-pre-v0-1-3 --tags key=project,value=lem`;
   wait until `get-instance-snapshot` says `available` (about a minute and a half on 2026-12-01).
3. On the CP instance, keep a copy of the variables file (`sudo cp -p /etc/lem/lem.env
   /etc/lem/lem.env.pre-v0.1.3`), bring the bundle to the same tag if it changed (`git archive … |
   tar`, as in [`deploy.md`](deploy.md) "Provisioning"; keep `/etc/lem` as it is; check `git diff
   --diff-filter=D --name-only vOLD vNEW` first: extracting over `/opt/lem` removes no file a
   release deleted), set `LEM_CONTROL_IMAGE=sha256:…` in `/etc/lem/lem.env`, and `sudo
   /opt/lem/deploy/bin/lem-up`. Compare the new `deploy/lem.env.example` with the old one: a new
   variable is absent from a `lem.env` made earlier, and takes its default there.
   Compose recreates `control`, and `nginx` when its configuration changed (v0.1.3 did both;
   `lem-up` then restarts `control` once more, to read the rendered `control.json`). Its
   `stop_grace_period` (30 s) lets `Hub.Close` send 4000 to every socket and the HTTP server
   drain (ADR-0006 §9.2). Every open tab reconnects once, without a click; terminals keep working
   meanwhile.
4. Check: `curl https://app.lem.gg/healthz`, `docker logs --since 5m lem-cp-control-1` (no error;
   the `control core ready` line shows the same `kid` as before: an upgrade never changes the key),
   a sign-in and a terminal.
5. **The TURN instance**, right after: bring its bundle to the same tag (as in step 3, with its own
   `lem.env.pre-…` copy), and with a relay allowance (deploy.md "The relay allowance": the meter
   runs the lem-control image) load the same tar there (the SHA-256 checked first), set its
   `LEM_CONTROL_IMAGE` to the id `docker load` printed **there**, and `sudo
   /opt/lem/deploy/host/provision.sh` (it lists anything missing), then `sudo
   /opt/lem/deploy/bin/lem-up`. Compose recreates `meter`, and `coturn` only if its configuration
   changed (every relayed tab then reconnects once). While the meter restarts the CP gets no report
   for a few seconds, far under the 60 s after which it fails closed. Check as deploy.md "The relay
   allowance" step 3 does. Do both hosts in one window.

The CP upgrades first; engines may lag one release (ADR-0005 §4.2), except across v0.1.4 (below).

**Workspaces move to version 2** (ADR-0015 §4.5; `LEM_PANES` is retired, and may be removed from
`lem.env`): a user's version-1 workspace is moved to version 2 when they next open it, and the move
is saved over it. A tab version 2 cannot hold is dropped then,
without a notice: a second tab of the same terminal, and any tab on a machine whose ID is not of the
form this control plane mints (`m_` and 26 characters). Every machine enrolled by a Lem control plane
has such an ID; a row written by hand may not. Before upgrading, this lists any other, in any
SQLite client on `/var/lib/lem/control/control.db`:
`SELECT id FROM machines WHERE length(id) <> 28 OR substr(id, 1, 3) NOT GLOB 'm_[0-7]' OR substr(id, 4) GLOB '*[^0-9A-HJKMNP-TV-Z]*';`.

## Rolling back

- **Before any migration ran** (the new release has no new migration, or step 4 failed before it
  started serving): set `LEM_CONTROL_IMAGE` back to the previous id and `lem-up` (or put back
  `/etc/lem/lem.env.pre-<version>`), on the TURN instance too if step 5 ran. The previous image is
  still loaded: `docker image ls -a --no-trunc` (a loaded image has no tag, so a plain `docker
  image ls` leaves it out), or `docker image inspect <id>`. Every release's image stays loaded
  (about 190 MB each) until removed by hand (`docker image rm <id>`, never a prune).
- **After a new migration ran**: an older binary refuses a newer database (ADR-0002 L22), by
  design. Roll back by restoring the pre-upgrade snapshot from step 2, exactly as
  [`backup-restore.md`](backup-restore.md) restores (the restore flag, `lem-restore` naming the
  removals made since the upgrade, then the static IP). Everything since the snapshot is lost, so
  decide within the maintenance window.
- **Pages still open from the newer release** keep its dashboard until they are reloaded, and can
  send fields the older control plane does not know. Since 2026-12-08, a connection request that
  gives up an earlier attempt names it in `replaces`. A control plane from before then answers
  that request 400 (an unknown member). The page cannot connect again (a relay fallback or a
  Reconnect) until it is reloaded; the reload serves the older dashboard.
- **Workspace documents of version 2** (ADR-0015 §4.2, no migration: the same `workspaces.state`
  column). A control plane from before version 2 cannot read such a row: that user's
  `GET /v1/workspace` fails until the row goes. Rolling back past it, first delete those rows,
  with `lem-control` stopped and the database copied, in any SQLite client on
  `/var/lib/lem/control/control.db`:
  `DELETE FROM workspaces WHERE state LIKE '{"v":2,%';`. Those users start again with an empty
  workspace; their own tabs and shares are untouched.
- **Back to a release from before `LEM_PANES` was retired**, by hand, with `LEM_PANES` gone from
  `lem.env`: that release takes it as off, and its dashboard keeps version 1 and refuses the
  stored version 2, so every user's Workspace says "Not saved" and saves nothing. Put
  `LEM_PANES=on` back in `lem.env` before `lem-up`. `lem-promote`'s rollback restores the saved
  `lem.env`, which still has it.

Release notes say whether a release migrates. Delete the pre-upgrade snapshot a week after a
successful upgrade.

## Upgrading to v0.1.4

v0.1.4 renames the software on each machine to Lem Engine: the command, the service, the macOS
job, the files it writes, the control endpoint and the database columns. A v0.1.3 machine and a
v0.1.4 control plane do not talk to each other, nor a v0.1.4 machine and a v0.1.3 control plane.
So the order matters: a machine reachable only through Lem must be upgraded while it can still be
reached, that is before the control plane.

**0. Copy the database.** The release migrates it (step 3), and there is no image-swap rollback
after that. Take the pre-upgrade snapshot ("Upgrading lem-control", step 2; self-hosted: a
`lem-backup` copy, [`backup-restore.md`](backup-restore.md)).

**1. Publish v0.1.4.** Nothing updates by itself, and `lem update` on v0.1.3 refuses this release:
it stops with "this release uses a newer manifest format than this lem can read; install it by hand
as its release notes say" and changes nothing. The way up is the installer.

**2. Machines reachable only through Lem, with the control plane still on v0.1.3.** On each, open a
Lem terminal and run the installer:

```sh
curl -fsSL https://lem.gg/install.sh | sh
```

(Self-hosted: the same `install.sh` line you installed with; a machine already enrolled stays
enrolled where it is, so `--cp` is not needed.) What you see:

- The terminal's connection drops, and the machine shows offline: the installer has replaced the
  engine (`lem-agent.service` is stopped, disabled and removed, `lem-engine.service` enabled and
  started; macOS: `gg.lem.agent` booted out, `gg.lem.engine` bootstrapped), and the new engine
  dials `/v1/engine/control`, which a v0.1.3 control plane does not serve. The terminal server
  and the installer keep running.
- After about a minute the installer ends with an error and exit status 1: "update to 0.1.4: version
  0.1.4 is not healthy after 1m0s: Lem Engine did not connect to the control plane, and the version
  before it was connected; there is no rollback across the rename to Lem Engine (v0.1.4). The likely
  cause: the control plane has not been upgraded to v0.1.4 yet; the engine is installed and will
  connect when it is", then install.sh's "lem install failed (status 1)". **This is expected.** The
  engine stays installed, enabled and running, and retries with its backoff (up to every 60 s).
  You read this in the same terminal after step 3: it is still open.

The installer does not exit 0 here because it cannot tell an old control plane from a release that
cannot connect, and a 0 would tell a script that the machine is healthy.

**3. Deploy the control plane** ("Upgrading lem-control"). Migration 12 renames
`machines.agent_version` to `engine_version` and `enrollments.hint_agent_version` to
`hint_engine_version`, and the audit reason `agent_rejected` to `engine_rejected`; v0.1.3 refuses
the migrated database, so going back is restoring the copy from step 0 ("Rolling back", after a new
migration ran). Nothing to change in `lem.env`, `control.json` or nginx (it proxies `/v1/` by
prefix). Then:

- The machines from step 2 reconnect within about a minute. Their `lem status` stops showing the
  step-2 error once the engine is connected; the next installer run or `lem update` clears it from
  the record.
- Every machine still on v0.1.3 goes offline: its engine dials the retired `/v1/agent/control`,
  which now answers 410 Gone. `lem status` there shows the control channel disconnected (`control:
  dial: websocket: bad handshake`); it retries with its backoff, indefinitely. Nothing on the
  machine is lost and nothing crashes.
- Reload every open dashboard tab: a tab loaded before the deploy refuses the renamed fields until
  it is reloaded.

**4. Every other machine** (reachable over SSH or at the console): run the installer again, as in
step 2. With the control plane on v0.1.4 it ends "Lem 0.1.4 is installed and running". Running the
installer is also the recovery for a migration that was interrupted (a kill, a reboot, a lost SSH
session): it finishes where the last run stopped and leaves exactly one engine, enabled and running.

**5. Keep the time between steps 1 and 3 short.** A new machine installed in between gets v0.1.4,
which cannot enroll against a v0.1.3 control plane (it refuses the enrollment with 400 over the
renamed `hints.engine_version`).

**Self-hosted.** Upgrade the control plane first only if every machine has another way in (SSH, a
console). While the control plane is still on v0.1.3, install new machines with
`curl -fsSL https://lem.gg/install.sh | sh -s -- --version v0.1.3 --cp https://<your control plane>`
(or `LEM_VERSION=v0.1.3`) and upgrade them with the rest.

What the installer does on each machine:

- before it changes anything, it refuses, and says what to do, if you edited `lem-agent.service`
  yourself (move it aside) or added drop-ins in `~/.config/systemd/user/lem-agent.service.d/`
  (move them to `lem-engine.service.d/`, so that they still apply);
- it keeps the enrollment, the device key and the engine's state, so the machine keeps its name and
  its place in the dashboard;
- it leaves the terminal server and every open terminal running, with nothing to restart;
- on macOS, "Background Items Added" (macOS 26: "App Background Activity") appears again, for the
  new job `gg.lem.engine`. An engine you had turned off in Login Items is started (the switch
  belonged to `gg.lem.agent`): turn `lem` off there again if you want it off.
  `~/.local/state/lem/agent.log` is the old log: delete it when you like.

Afterwards v0.1.3 is not a rollback target: `lem update --rollback` refuses it. Until the installer
has run, the old unit may start the new binary with the old command (after a reboot in the middle
of an upgrade, say): that works, and the engine's log says to run the installer again.

**Scripts and habits.**

- `lem agent run` is now `lem engine run`.
- Linux: `systemctl --user status lem-engine.service`, `journalctl --user -u lem-engine.service`.
- macOS: `launchctl print gui/$(id -u)/gg.lem.engine`; the log is
  `~/.local/state/lem/engine.log`, which `lem status` prints as `engine log:`.

## Machines that ran v0.1.5 or v0.1.6: tmux control clients

v0.1.5 and v0.1.6 read program copies through a tmux control-mode client, one per watched
terminal. Later engines attach no tmux client at all (they read through `pipe-pane`, ADR-0003 §7),
because control clients crash tmux 3.2 to 3.6, and every terminal with it
([implementation notes](../adr/0003-implementation-notes.md), "Program copy without control mode").

- **The upgrade ends the old clients.** The engine's restart stops `lem-engine.service`, and
  systemd ends every process in its cgroup (no `KillMode=` is set, so `control-group`), the
  clients and v0.1.6's keepers included. On macOS, v0.1.6's keeper ends its client itself once
  the engine is gone (the engine's end of a pipe it holds closes).
- **What can stay behind** is tmux's own record of a client whose output broke under v0.1.5 (no
  keeper): tmux keeps it until the server stops, and on tmux before 3.7 it can still be the
  client one of those crashes needs. The engine never detaches or kills one (on those versions
  that is a crash path too). At its start it looks, and logs one line if it finds any (one of the
  user's own, `tmux -CC` say, counts too): `tmux: N control-mode client(s) attached to Lem's tmux
  server (pids …)`. Check with
  `journalctl --user -u lem-engine.service | grep control-mode` (macOS: `grep control-mode
  ~/.local/state/lem/engine.log`).
- **To clear them**, restart Lem's tmux server when no terminal is in use: `systemctl --user
  restart lem-tmux.service` (macOS: `launchctl kickstart -k gui/$(id -u)/gg.lem.tmux`). This
  ends every terminal and its programs. The engine does not need a restart: program copy works
  again on the new server by itself (its FIFOs are in the engine's own runtime directory, which a
  `lem-tmux` restart leaves alone).

## Migration 13: entitlements and abuse reports

The first release with ADR-0011 §20 step 1 runs **migration 13** when `lem-control` starts. It adds
`users.plan` (every existing user gets `free`), the `entitlement_overrides` table and the `reports`
table; it changes no existing row. Take the snapshot of step 2 ("Upgrading lem-control") before
deploying it: **a control plane from before migration 13 refuses the migrated database**
(`ErrNewerSchema`), so rolling back means restoring that pre-upgrade snapshot ("Rolling back",
after a new migration ran), and the limits set and reports kept since are lost with it. Nothing to
change in `lem.env`, `control.json` or nginx; users see no change (the relay allowance stays
`LEM_TURN_ALLOWANCE`). The new commands are in [`deploy.md`](deploy.md), "Limits and abuse reports".

## Migration 14: shares and the report hold

The first release with sharing's control-plane store (ADR-0010 phase 1) runs **migration 14** when
`lem-control` starts. It adds the `shares` table, the audit table's `grant_id`, `grantee_user_id`
and `resource_id` columns, and `reports.held` (every existing report gets `0`, not held); it
changes no existing row. As with migration 13, take the snapshot of step 2 first: **a control plane
from before migration 14 refuses the migrated database** (`ErrNewerSchema`), so rolling back is
restoring that snapshot, and the shares and holds made since are lost with it. Sharing stays off
until `LEM_SHARING=on` (or `sharing.enabled`) is set, and that needs `LEM_PLANS` `free` or
`unlimited` and `LEM_ABUSE_CONTACT` ([`deploy.md`](deploy.md), "Limits and abuse reports"). The new command, `lem-admin hold-report`, is
there too.

## The relay's peer list (2026-12-09)

A TURN host set up before 2026-12-09 refuses every IPv4 peer (the template's
`denied-peer-ip=::-::ffff:ffff` line; [`coturn.md`](coturn.md), "Checking it"), so a connection
relays only when both ends relay. **Update the template and restart coturn:** bring the TURN
host's bundle to a release with the fix (as in "Upgrading lem-control" step 5), then `sudo docker
restart lem-turn-coturn-1`, unless the byte stop holds. `lem-up` alone does not restart coturn for
a template change: the template is a bind-mounted file, which compose does not compare. A coturn
of your own: change that line to `denied-peer-ip=::1-::ffff:ffff` and restart it. Check as
[`coturn.md`](coturn.md) "Checking it" does, with `-e 1.1.1.1`: the permission is granted.

The first release after v0.1.10 also adds the host firewall's rules that keep the relay off its own
host, and checks for them ([`coturn.md`](coturn.md)). Until `provision.sh` has run, the rules loaded
are the ones installed before, older than the new bundle's template: the self-check then only warns
("run provision.sh") and stops nothing, and `lem-up` refuses and leaves a running coturn as it is.
The self-check stops coturn only when the loaded rules are neither the template's nor the installed
ones. Stopping the self-check's timer for the upgrade keeps even a self-check that reads a half
extracted bundle out of the way. On the TURN host, in this order:

1. **Check `LEM_TURN_DENIED_PEERS` and `LEM_TURN_ALLOWED_PEERS`** in `/etc/lem/lem.env`. coturn's
   entrypoint now refuses a range coturn would read as unbounded or as matching nothing: an end at
   `::` or `0.0.0.0`, two families, a first address above the last, a leading zero, or an IPv4-mapped
   or IPv4-compatible end (`::ffff:a.b.c.d`, `::a.b.c.d`: write it as IPv4). A refused entry stops
   coturn starting, and relaying stops until it is fixed; the log names the entry
   (`sudo docker logs lem-turn-coturn-1`). Lem needs no `LEM_TURN_ALLOWED_PEERS` at all.
2. `sudo systemctl stop lem-selfcheck.timer`, then wait until `systemctl is-active
   lem-selfcheck.service` prints `inactive`.
3. `sudo cp -p /etc/lem/lem.env /etc/lem/lem.env.pre-<tag>`. Extract the bundle and load the image
   ("Upgrading lem-control" step 5: the SHA-256 first, and `LEM_CONTROL_IMAGE` if a relay allowance
   is set).
4. `sudo /opt/lem/deploy/host/provision.sh`: it installs the new firewall file, reloads
   `lem-nftables` (whenever what is loaded is not that file, so a run again after a failure loads
   it too), reserves the relay ports from the kernel's ephemeral ports, and starts
   `lem-selfcheck.timer` again (`enable --now`), so the timer runs again only once the rules are
   loaded.
5. **Confirm the rules are loaded and the check agrees:** `sudo nft list chain inet lem_host output`
   shows the 169.254.169.254 rule and four `fib daddr type local` rules for `meta skuid 64534`,
   **and** `sudo /opt/lem/deploy/bin/lem-selfcheck status` says `host firewall: ok (compared in a
   throwaway network namespace)`, shows no warning about the host firewall and no `firewall stop:
   holding`. If not, `sudo systemctl reload-or-restart lem-nftables` and look again; never enable
   Ubuntu's `nftables.service` beside it (its `flush ruleset` removes the table).
6. `sudo /opt/lem/deploy/bin/lem-up`.
7. `sudo docker restart lem-turn-coturn-1`, unless the byte stop holds or step 6 already recreated
   coturn (`sudo docker ps` shows its uptime).
8. `systemctl is-active lem-selfcheck.timer` prints `active`. If `provision.sh` failed, the timer
   may still be stopped: start it (`sudo systemctl start lem-selfcheck.timer`) only once
   `sudo /opt/lem/deploy/bin/lem-selfcheck status` says `host firewall: ok`; if it says `stop`,
   `sudo systemctl reload-or-restart lem-nftables` first, and look again. Check as [`coturn.md`](coturn.md) "Checking it" does, with
   `-e 1.1.1.1`, and read coturn's log. `journalctl -t lem | grep 'FIREWALL STOP'` prints nothing
   from this window.

With this order the relay is down for one restart (step 7): it runs on the old rules until step 4,
as before, and never without the rules after that.

## The plans block (LEM_PLANS)

The release with ADR-0011 §20 step 2's groundwork reads `LEM_PLANS` from `lem.env`. It has no
default. Leave it unset and `control.json` keeps no `plans` block, as before: nothing is limited,
and `lem-control` logs a warning at every start. The hosted deployment adds `LEM_PLANS=free`
before `lem-up`; a self-hosted one may add `free` or `unlimited`. Any other value makes `lem-up`
refuse. The same release reads `LEM_ABUSE_CONTACT`, the mailbox every refused abuse report names;
the hosted deployment adds `LEM_ABUSE_CONTACT=abuse@lem.gg`. [`deploy.md`](deploy.md), "Limits and abuse reports", has the blocks each value writes.

## The monthly image bumps (pins.env)

Every month, and within 7 days of a CVE in coturn, nginx or the Go toolchain:

1. In a checkout, update each line of `deploy/pins.env` (and `deploy/test/test-pins.env`): the
   new version tag and its index digest, from
   `docker buildx imagetools inspect <repository>:<tag>` (the `Digest:` line). Dependabot cannot see
   these lines (they are not `FROM` literals), so this is by hand. The Go, Node and Debian lines
   rebuild lem-control: that is a lem-control release.
2. The gates above, then commit.
3. On each instance, the bundle at the new commit, then `sudo /opt/lem/deploy/bin/lem-up`. Compose
   recreates only the containers whose image changed. A coturn restart ends every relayed session
   (the dashboard reconnects); an nginx restart drops connections for a second.
4. lego's image is used from the next `lem-renew` on; nothing to restart.

OS packages are not images: unattended upgrades install Ubuntu's security updates and Docker's
updates daily (no reboot; `live-restore` keeps the containers through a `docker-ce` upgrade), and
`lem-maintenance` reboots in the window only when `/var/run/reboot-required` exists.
