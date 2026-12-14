# The bundle test

`scripts/bundle-test.sh` (CI: `.github/workflows/bundle.yml`) tests the deployment bundle itself;
what it brings up and proves, in order, is in the script's header. The topology is
[`world.yaml`](world.yaml), [`cp.yaml`](cp.yaml), [`turn.yaml`](turn.yaml) and
[`peers.yaml`](peers.yaml).

## What only a real instance can show

The test has no systemd, no bind mount, no AWS and no real CA. So these are checked on an instance
(the drill in [`docs/operations/backup-restore.md`](../../docs/operations/backup-restore.md)),
not here:

- `deploy/host/provision.sh` itself: packages, Docker's repository and key, `daemon.json`, the
  uid, `docker.io` and `daemon.json` refusals, unattended upgrades;
- the nftables table: its rendering, the private-range drop, the forward and output drops to the
  metadata service (the test runs no host firewall);
- the systemd units: the timers, `lem-gate.service`'s order before Docker and after cloud-init,
  `OnFailure=` starting `lem-selfcheck-failed.service` (the scripts these units run are tested;
  their wiring is not);
- the gate's bind mount without `create_host_path` (the test uses a volume subpath, which Docker
  treats the same way: a missing path keeps the container from starting);
- the admin dashboard's host side: `lem-up`'s `groupadd --system lem-admin` and the directory's
  group (the test is not root: it sets the mode only, and seeds its volume with a test gid), the
  `sudo usermod -aG lem-admin` hint, and the operator's `ssh -L` to the socket
  ([`docs/operations/admin-dashboard.md`](../../docs/operations/admin-dashboard.md));
- CAA: pebble checks none, so the first issuance under CAA is the staging run of
  `lightsail.md` step 8;
- IMDSv2, the hop limit, the instance id cloud-init writes (the test stands in for the metadata
  service with a fake `curl`), `enable_ip_masquerade=false`;
- a release signed by the real key (`7203A5CFE7822481`): the test never holds it;
- a real browser's load through the production nginx (the test replays what one loads);
- real IAM (the fake evaluates the rendered policy as IAM documents it, but it is a
  re-implementation), Route 53, Lightsail's NAT, snapshots, alarms, budgets.

## Running it

```sh
scripts/bundle-test.sh                       # everything, in one run
BUNDLE_PART=1 scripts/bundle-test.sh         # the common start, then one part (1 to 5)
BUNDLE_SKIP_PLANTS=1 scripts/bundle-test.sh  # the checks only
BUNDLE_KEEP=1 scripts/bundle-test.sh         # leave the projects up on exit, to debug
scripts/e2e-clean.sh --mine --yes            # what a kept or killed run left
```
