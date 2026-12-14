# The bundle test

`scripts/bundle-test.sh` (CI: `.github/workflows/bundle.yml`) tests the deployment bundle itself:
the production compose files, the host scripts in `deploy/bin/`, the nginx, coturn and
`control.json` templates, the IAM policy, and the images `deploy/pins.env` pins or
`deploy/control/Dockerfile` builds. It runs everything in containers, on one internal Docker
network with no route out, with no bind mount, and tears it all down.

## The topology

Three compose projects, `lem-e2e-<checkout id>-bundle-<run>-{world,cp,turn}`:

- **cp**: `deploy/control/compose.yaml` with [`cp.yaml`](cp.yaml), driven by `lem-renew`, `lem-up`,
  `lem-admin`, `lem-selfcheck`, `lem-backup` and `lem-restore` exactly as on the instance (only
  `LEM_ENV`, `LEM_PROJECT` and the override file point them at the test);
- **turn**: `deploy/turn/compose.yaml` with [`turn.yaml`](turn.yaml), the same way;
- **world** ([`world.yaml`](world.yaml)): `fakeaws` (`internal/deploytest/fakeaws`: the zone's
  authoritative DNS, every container's resolver, and a Route 53 API that decides every call by the
  rendered IAM policy as IAM would; it also serves `lemhost.test`, the frames' own domain, as a
  zone the API never writes, its `_acme-challenge` a CNAME into `lem.test`:
  [`docs/operations/frame-domain.md`](../../docs/operations/frame-domain.md)), Let's Encrypt's `pebble`, the fake OIDC provider behind its own
  TLS front, two machines (as `e2e/compose.yaml`'s) and the probe (`e2e/probe`, its `TestBundle*`
  tests and the baseline ones).

A fourth, `…-peers` ([`peers.yaml`](peers.yaml)), runs last in half 1: the pinned coturn from the
template with only its CHANGE lines filled, an IPv4 and an IPv6 relay address, production's
`external-ip` form and no `allowed-peer-ip`, on an internal dual-stack network of its own, and the
probe's `TestRelayPeerPolicy` against it (the turn project allows the run's /24, which hides what
the deny list does alone). Then the host firewall's template, rendered as `provision.sh` renders it,
is loaded into coturn's namespace (`fw`), and `TestRelayOwnHost` (`probe-own`, in the same
namespace) checks that the relay reaches its own host only at a relay port. Before it, coturn's
entrypoint runs in the pinned image, with no network, once per range form it must refuse.

What the overrides change, and nothing else: the outward networks become the world's one internal
network with fixed addresses (`edge` stays its own internal network), nothing is published, coturn
leaves host networking (and gets the provisioned TURN host's port floor, `ip_unprivileged_port_start=443`, in its own
namespace, where Docker would set 0), every host path becomes a volume filled by a tar stream from the bundle's
own files and the test's random secrets (the admin socket's directory, the host's
`/var/lib/lem/admin`, is the `admin` subdirectory of the `admin-sock` volume, mounted by subpath
so that its absence keeps lem-control from starting as the bind mount does, made 2750 with owner
10001 and the test gid 10900 in place of the host's `lem-admin` group; `lem-up`'s own directory is a stand-in in the stage, `LEM_ADMIN_DIR`), lego trusts the world's CA and calls the fake Route 53
(`AWS_ENDPOINT_URL_ROUTE_53`) and skips its random renewal sleep (`LEGO_NO_RANDOM_SLEEP`), and pebble is told by DNS that the TURN host's port 80 is lego's
container. Every hardening setting, image and environment value of the production files stays.

## What it proves

In order: lego obtains both certificates (DNS-01 through the fake Route 53 with the scoped key,
every call it makes allowed by the policy; HTTP-01 for the relay); both stacks start with
`lem-up`; coturn runs the pinned version without a configuration warning; the production files
keep coturn alone on host networking, the published ports to 80/443/9201 and lem-control on the
edge and outbound networks only, every image pinned by digest, lem-control publishing no port and
mounting `/var/lib/lem/admin` (bind, never created for it) and nothing from the host's `/run`
(emptied at boot, when Docker restarts the containers without `lem-up`); every container is read-only,
drops its capabilities, cannot gain privileges, runs as non-root, is limited and rotates its logs;
no secret is in an image layer, a compose file, a rendered configuration or a container's settings;
every secret file is 0600 and its reader's; the admin dashboard is a socket, never a
port: lem-control's only listening TCP socket is 8082, `lem-up` makes the socket directory 2750,
the socket is 0660 and the access token 0640 in a setgid 2750 directory of lem-control's uid and
the group's gid, a user outside the group cannot connect, one in it gets `/admin/api/v1/system` as
JSON with `Host: 127.0.0.1:8445` and the token, 401 without it or with `Lem-Admin: 1`, and 421 with
another name, and the public name answers `/admin`, `/admin/` and `/admin/api/v1/system` with
nginx's own 404; a reboot: Docker's own restart of the stopped containers, without `lem-up`,
brings lem-control back with a new token (the old one refused), and does not when the admin
directory is gone (the plant: what `/run`'s emptying did to the earlier layout); with the admin
directory unwritable, lem-control still serves the public `/healthz`, without the dashboard; the owner's `lem-admin allow`; sign-in, enrollment of
both machines, terminals direct and through the relay (the production nginx and coturn); TLS
(on nginx's names and coturn's `turns:`: the hybrid X25519MLKEM768 for a client that offers it,
P-384 for a classical client on nginx, P-384 certificate keys, TLS 1.2-1.3 on nginx and on
`turns:`, nothing older; a key type change alone re-issues nothing; the operator's `nginx -t`
before a restart; only a matching certificate and key reloaded), HSTS, the CP's own headers through nginx, the port-80 redirect, `/healthz`; carol, never allowed,
is refused with no row written; no relay to a private, loopback or link-local peer, and a relay to
a public one (each denied class of the template, IPv4 and IPv6, refused by its own line: removing
the line fails its check; public IPv4 and IPv6 permitted); no query string
in the access log; the terminator's request side with an echo backend in lem-control's place (Host
whole, X-Real-IP overwritten, Cookie stripped on label hosts, a 700 KB Cookie over HTTP/1.1 and
HTTP/2, no Origin added, a WebSocket idle for 95 s, at most 64 HTTP/1.1 connections and 512 HTTP/2
requests at once per address); one browser's page load (the dashboard and ten frames, twice, on one
address over HTTP/2 with each host as :authority, as a coalescing browser sends them, eight
WebSockets held) sees no 429 or 503; slow
headers cut after 10 s; the static paths' rate limit; the Route 53 key's policy (each condition,
the source address, no zone listing); the CAA values `lem-acme-account` prints name the registered
accounts with the right method, one change batch per zone; the frames' domain moved back to
`u.lem.test` (same-site) and to `lemhost.test` again as `docs/operations/frame-domain.md` does it, `lem-up` refusing a
certificate that does not name the new suffix and each new certificate naming exactly the
configured names (plant: lego renewing for the union of old and new); the self-check's warnings (`/healthz` 503 on the CP, the warning
listener closed on the TURN host), the relay's STUN not answering from the CP (a name that does not
resolve, an address that does not answer: a notice naming it, and `/healthz` still 200, plant: the
check put back among the warnings; `lem-up` before the relay is up says so and starts), and the same
signal when the self-check cannot run at all
(`lem-signal-failure`); the byte stop (899 GB up, 902 GB down, held across `lem-up`, tripped by a
seeded count); renewal reloads nginx and coturn when, and only when, the certificate changed;
`lem-renew --fresh` replaces a certificate that is not due, and a failed one exits non-zero with the
previous certificate back; `lem-acme-account` on the TURN host with its addresses from the metadata;
coturn's `turns:` on 443 under no-new-privileges with no capability in effect (NoNewPrivs 1, CapEff 0,
CapBnd NET_BIND_SERVICE), refused on Ubuntu's floor 1024, and `lem-up` refusing that floor; a `--fresh`
after a stranded one, or killed mid-lego, leaves the certificate in place, and one whose own restore
fails still says "NOT back ... by hand"; a port floor above 443 is a self-check warning on the TURN
host; the
restore gate at boot (a new instance id keeps nginx and lem-control down until `lem-restore`; the
same id leaves it open; with cloud-init's id gone the gate closes and `lem-gate-boot --same-instance`
reopens it when the metadata service names the recorded instance, and refuses on a new one); the
CP runs the image `lem-build-image --release` makes from a test release (the real `package.sh`,
signed by a throwaway key the release's ceremony tree pins), and an unsigned, altered or wrongly
signed release is refused, and so is a checkout whose tag `v0.1.0` is missing or on another commit;
the source-built fallback image serves; backup and restore (below).

**Plants.** For every security-relevant setting the test plants the defect in a container (a
changed copy of the file, a compose override, a changed copy of a host script), sees that one check
fail, restores it and sees it pass; the table is printed at the end and written to
`deploy/test/out/plants.txt`. `BUNDLE_SKIP_PLANTS=1` runs the checks alone. A slow check whose
restore puts back exactly what a run before the plant would see (the probe's checks of nginx and
coturn, the peer classes, renewal) runs planted and restored only: its row says "before not run".
Plants that each start from a fresh copy of what they change (nginx's files, coturn's template)
are restored once for a group: each planted check is still seen on its own, and the group's
restored checks share one probe run of the test they read. Within each half, sections that share
no stack, file or address run at the same time (the script says which and why); their rows and
logs (`plants-<lane>.txt`, `plants-<lane>.log`, `lane-<lane>.log`) join the rest when they end.
Every waiting step waits for the thing itself (nginx serving, coturn's log saying it has started,
fakeaws answering), not for a fixed time.

**Backup and restore.** A snapshot of the running CP's data (lem-control frozen; the database, its
WAL, the permit key: what a Lightsail snapshot holds) and a `lem-backup` tar; after them a session
signs out and machine b is removed. Then the CP is lost and restored, from the snapshot (hosted) and
from the tar (`lem-restore --from`, self-hosted), and each time: the old session is refused, the
accounts and machine a are back with their ids, machine b stays removed, a terminal opens on
machine a (its engine has seen epochs above the snapshot's), carol is still refused, the permit key
is new, `lem-admin check` says `ok`. With each of `lem-restore`'s steps left out in turn, the
matching check fails, and passes again after a full `lem-restore`; after those restores only that
step's check runs (the permit key's from the CP's log, without the probe).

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
BUNDLE_PART=1 scripts/bundle-test.sh         # the common start, then one half (1 or 2)
BUNDLE_SKIP_PLANTS=1 scripts/bundle-test.sh  # the checks only
BUNDLE_KEEP=1 scripts/bundle-test.sh         # leave the projects up on exit, to debug
scripts/e2e-clean.sh --mine --yes            # what a kept or killed run left
```

CI (`bundle.yml`) runs `BUNDLE_PART=1` and `BUNDLE_PART=2` as two jobs at once. Each builds the
images and brings up the world and both stacks, then runs its half: 1 the release image, nginx,
the terminator, container hardening, secrets, the admin dashboard, sign-up, the CP's self-check,
Route 53 and coturn; 2 the TURN host's self-check, the byte stop, renewal, CAA, the restore gate,
the failure signal, and backup and restore. The two halves together run exactly what one `scripts/bundle-test.sh` runs.

Images: `lem-e2e/b<name>:dev-<checkout id>`, built with Lem's builder (`scripts/lib/build.sh`);
the pinned images are pulled. Output: `deploy/test/out` (`$BUNDLE_OUT`).
