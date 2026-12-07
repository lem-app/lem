# ADR-0012: The admin dashboard

- **Status:** Proposed, 2026-12-04.
- **Date:** 2026-12-04
- **Design:** [`docs/design/admin.md`](../design/admin.md) (who it is for, pages, behaviour, the API's
  shape). This record decides where it runs, how it is reached, and what keeps it safe.

## 1. Context and decision

The operator has `lem-control admin` commands on the host (ADR-0006 §7.2, §9.1) and nothing to
look at: who signed up, who is relaying, what versions are out there, what happened to a user. The
owner asked for basic, read-only admin dashboards, reached without a public address, with the SSH
key as the login, minimal personal data, and every view of user data audited; designed so that a
later `admin.lem.gg` changes the front door, not the pages.

**Decision.** lem-control serves the admin pages and a read-only JSON API on a **second listener,
a Unix socket** on the host (`admin.socket` in `control.json`; off unless set). The operator
reaches it with an SSH local forward from the laptop to that socket. A **front door** in front of
the pages refuses anything not addressed to a loopback name, anything cross-site, and anything that
is not a GET. The API reads through a **read-only database handle**, and records each view as an
`admin.viewed` audit event. The UI is a **second Vite entry in `web/dashboard`**, built to its own
directory and served only by the admin listener.

*Amended 2026-12-06:* the Users list shows emails, by the operator's decision of 2026-12-06: each
user's email beside the id, and its search matches a part of an address. A name stays on the User
page only. A view of the list is still one `admin.viewed` event (`users`, or `user_search` when an
email is searched for), and no email reaches the audit (§6).

*Amended again 2026-12-06:* by the operator's further decision of 2026-12-06, every other list and
page shows a user's email beside each user id (machine owners, enrollment approvers, allowlist
entries' users, relay usage, report reporters and subjects, audit actors) and a machine's name
beside each machine id (the Machines list, enrollments, audit rows). The Machines list's search
matches a part of a machine's name or of its owner's email, held out of the page's address and
audited as its own view (`machine_search`) without the text. The store reads them with joins in
the same query; a user or machine no longer there leaves the id alone. An allowlist entry's own
address (an invited person, not yet a user) is still shown only one row at a time, on asking.

## 2. The listener and the front door

### 2.1 A Unix socket, not a port

lem-control runs in a container on the compose networks `edge` (with nginx) and `outbound`
(ADR-0006 §3.1). A TCP listener in that container is reachable by every container on those
networks whatever address it binds: nginx today, anything added later. Publishing it on the host's
`127.0.0.1` adds the host's every local user and process, and Docker's userland proxy makes the
peer address the bridge's, so the server cannot tell them apart.

A Unix socket has no network at all. The control container gets one host directory,
`/var/lib/lem/admin`, bind-mounted (`create_host_path: false`) at `/run/lem-admin` inside it, and
creates `admin.sock` and `admin.token` (§2.3) in it:

| Host path | Owner, group | Mode | Who can use it |
|---|---|---|---|
| `/var/lib/lem/admin/` | 10001, `lem-admin` | 2750 (setgid: what is made inside gets the group) | — |
| `/var/lib/lem/admin/admin.sock` | 10001, `lem-admin` | 0660 (set by lem-control after bind) | lem-control's uid, the `lem-admin` group, root |
| `/var/lib/lem/admin/admin.token` | 10001, `lem-admin` | 0640, rewritten at every start | the same, read only |

The directory is persistent, never in `/run`: after a reboot Docker restarts lem-control by its
restart policy before (or without) `lem-up`, and a bind mount of a directory a reboot removed would
keep the public control plane down. `provision.sh` creates it; `lem-up` sets its owner and mode,
which also covers a host upgraded in place (a new bundle and `lem-up`, no re-provisioning). A
socket or token left by an earlier run is replaced at start. And the dashboard never stops the
service: if lem-control cannot make its socket or token (the directory's mode, a file in the way),
it logs an error and serves without the dashboard (`TestAdminFailureLeavesTheServiceUp`; the bundle
test's "admin off, public up" and its reboot step).

`deploy/bin/lem-up` creates the group and the directory when `LEM_ADMIN_DASHBOARD=on` in `lem.env`,
and renders `"admin": {"socket": "/run/lem-admin/admin.sock", ...}` (the container's path) into
`control.json`; otherwise
the directory is `0700 root` and `control.json` has no `admin` key, so nothing listens (the default,
for the hosted service and self-hosters alike). The operator adds their SSH login to `lem-admin`
once (`sudo usermod -aG lem-admin ubuntu`). Nothing listens on TCP: the control container's only
listening socket stays 8082 (`scripts/bundle-test.sh` checks `/proc/net/tcp*` in it), no port is
published for it (the static check's published-port list), and nginx has no way to reach a socket.

lem-control refuses a socket path that is not absolute, longer than 100 bytes, or whose directory
does not exist; removes a stale socket file (only a socket) before binding; and stops the listener
with the server.

### 2.2 The way in: SSH

```sh
ssh -N -L 127.0.0.1:8445:/var/lib/lem/admin/admin.sock ubuntu@<control-plane host>
ssh ubuntu@<control-plane host> cat /var/lib/lem/admin/admin.token   # the access token (§2.3)
# then open http://127.0.0.1:8445/admin/ and paste the token
```

sshd connects to the socket as the login user (OpenSSH's stream-local forwarding, allowed by
default), so the SSH key and the group membership are the whole authentication: the owner's
"the SSH key is the login". No sign-in, no session, no cookie: there is no ambient credential in
the browser to steal or ride. Any local port works; the forward binds the laptop's loopback only.

### 2.3 The front door (`adminweb.LoopbackDoor`)

A browser on the operator's laptop can be made to send requests to `127.0.0.1:8445` by any page it
visits while the tunnel is open. The door wraps every admin route and refuses, before any handler
runs or anything is read or audited:

1. **Host not a loopback literal** (`127.0.0.1`, `localhost` or `[::1]`, any port): 421. This is the
   DNS-rebinding defence: a page at `evil.test` that rebinds its name to 127.0.0.1 still sends
   `Host: evil.test:8445`.
2. **`Sec-Fetch-Site` other than `same-origin` or `none`** (absent is allowed, for curl): 403. This
   refuses cross-site requests, and same-site ones from another port of localhost (a local dev
   server's page is same-site with the tunnel).
3. **An `Origin` that is not `http://<Host>`**, when one is sent: 403.
4. **A method other than GET or HEAD**: 405. There is no state to change; OPTIONS gets 405 and no
   CORS header is ever sent, so no preflight succeeds.
5. **An API request without `Lem-Admin: <the access token>`**: 401 `token`. lem-control writes a
   new random token (32 bytes, base64url) to `admin.token` at every start and compares in
   constant time. A cross-origin page cannot set the header without a preflight, which (4)
   refuses; and a program on the operator's laptop that can reach the forwarded port cannot read
   the token, which only the `lem-admin` group on the server can. The page asks for it once
   ("Paste the access token", showing the `ssh … cat` line to copy) and keeps it in the tab's
   `sessionStorage`, never in a URL or a cookie; a refused token (lem-control restarted) brings
   the prompt back. The token is never logged, audited or returned.

And every response carries: `Content-Security-Policy: default-src 'none'; script-src 'self';
style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none';
form-action 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options:
nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store` (hashed assets: immutable),
and a `Permissions-Policy` that denies every feature. No third-party origin: the build has none
(the dashboard's rule) and the CSP allows none.

**The token's limit.** It keeps out processes and other OS users on the laptop that cannot read
it; a process of the operator's own user that can read their SSH key can fetch it too, as it could
reach the database directly. That is the residual risk (§6).

**Who looked.** Each request knows the uid of the process at the socket's other end
(`SO_PEERCRED`): through `ssh -L`, the operator's SSH login on the server. Every `admin.viewed`
event carries it in its reason (`user.uid1000`), within the audit's reason grammar and with no
migration.

### 2.4 The public listener

The public listener answers 404 to `/admin` and every path under `/admin/`, on every host and for
every method, before anything else (the public host's dashboard would otherwise answer its
index-for-any-path fallback). nginx's public server block answers 404 to the same paths itself, so the request
never reaches lem-control. The admin UI files are not in the dashboard's directory (§4), so no
path on the public host can serve them.

## 3. Read-only by construction

- **The handle.** `store.OpenReader` opens the database file a second time with SQLite's
  `mode=ro` and `PRAGMA query_only=1` on every connection, two connections at most, a 2 s busy
  timeout. A write through it fails in SQLite (`SQLITE_READONLY`). It never migrates: it opens after
  the server's `store.Open` and refuses a schema version other than the binary's.
- **The interface.** The admin handlers get `adminweb.Source`, implemented by `*store.Reader`,
  whose methods are queries; and `adminweb.ViewRecorder`, whose one method records an
  `admin.viewed` event and nothing else (the event type is fixed inside it). They hold no
  `*store.DB`, no hub, no ledger: live counts come through `adminweb.Live`, an interface of four
  read methods over the hub and the relay ledger (`Hub.Counts`, `Hub.OnlineMachines`,
  `Hub.MachineConnections`, `Ledger.Status`), which read under their locks and change nothing.
- **The routes.** Only `GET` patterns are registered, so the handler's mux answers any other
  method 405 by itself; the door refuses them first.

## 4. Where the UI lives and how it is served

- **Code:** `web/dashboard/src/admin/` and the entry `web/dashboard/admin.html`, beside the
  dashboard, sharing `components/ui`, `index.css`, `lib/icons.tsx` and `lib/utils.ts`: the same
  product, the same review rules, one lockfile, one check image. A sibling package would need a
  second lockfile and a workspace setup to share the components.
- **Build:** `vite build --config vite.admin.config.ts` writes `dist-admin/` (base `/admin/`), a
  separate build from the dashboard's `dist/`. The dashboard's entry never imports `src/admin/`;
  `scripts/check-admin-bundle.mjs` fails the check image if `dist/` holds any admin marker (the
  API path, the admin entry's name) or `dist-admin/` names an origin.
- **Shipped:** the control image carries it at `/usr/share/lem-control/admin` (the source-built
  image, the release tarball's `share/admin`, the release image), next to the dashboard;
  `admin.ui_dir` points at it. Without it, the admin listener serves the API and a plain page
  saying the UI is not installed.
- **Served:** only by the admin listener, at `/admin/` (the entry for any path without an
  extension), `/admin/assets/` (hashed, immutable), and the API at `/admin/api/v1/`.

## 5. Bounded queries

SQLite in WAL mode: readers never block the server's writer, and the writer never blocks them. A
long read holds back checkpoints, so every admin request runs under a 3 s context (modernc's
driver interrupts the query), lists are capped at 100 rows and an offset of 10,000, the audit log
pages by event id with an index, and event counts scan at most the newest 100,000 audit rows. The
reader's pool has two connections, so the admin pages can hold at most two read transactions at a
time, whatever the browser does. The server's own pool and writes are untouched.

## 6. Threat model

| Threat | Control | Test |
|---|---|---|
| The internet reaches the admin | no TCP listener; socket on the host only | bundle: control listens on 8082 only; no port published (plant: a published port) |
| Another container (nginx, a future one) | a socket in a host directory mounted into control alone | bundle: static check of mounts; no admin TCP port |
| Another local user on the server | directory 2750 and socket 0660, group `lem-admin` | Go: socket mode; bundle: modes and group (plant: a world-readable directory) |
| The public dashboard origin, `*.u.lem.gg` | 404 for `/admin*` on the public host (lem-control and nginx); label hosts refuse | Go `SECURE:`; Playwright `[secure]`; bundle through nginx |
| Admin code shipped to users | separate build directory; bundle check | check image; Playwright `[secure]` reads every public script |
| DNS rebinding | Host allowlist | Go `SECURE:`; Playwright `[secure]` |
| Cross-site requests from pages the operator visits | Sec-Fetch-Site, Origin, the token header, GET only, no CORS | Go `SECURE:` (each); Playwright `[secure]` from another origin |
| Other processes on the operator's laptop reaching the forward | the access token, readable on the server by `lem-admin` only, new at each start | Go `SECURE:` (no, old, wrong token: 401, unaudited; never logged or stored); Playwright `[secure]`; bundle |
| A provider's identifier as shell code in a copyable command | arguments outside `[A-Za-z0-9._:@/+=-]` give no command; others single-quoted | Go `SECURE:` (a hostile subject and issuer, a newline included) |
| A reporter's text or a machine's name disguised on the page | the wire's display-text rule: every refused character shown as U+FFFD (a name now and at an event, on every page) | Go `SECURE:` (each) |
| The dashboard taking the public service down | a start failure is logged, the service runs without it; the directory outside `/run` | Go; bundle: reboot without `lem-up`, admin off and public up |
| Framing, clickjacking | `frame-ancestors 'none'`, `X-Frame-Options` | Go `SECURE:` |
| A handler bug that writes | read-only handle, `Source` without writes | Go `SECURE:` (a write through the reader fails; every non-GET 405) |
| The admin pages starving users | 3 s, row caps, two connections | Go: limit caps, timeout |
| Secrets on a page | queries never select them; a test seeds every secret and greps every response | Go `SECURE:` |
| Personal data spread | by the operator's decisions of 2026-12-06, a user's email only beside that user's id and a machine's name only beside that machine's id, in the field named for it; an entry's own address in one revealed row only; a name on the User page only; a machine's names at an event on the User and Machine pages only; every address as its /24 or /48 | Go `SECURE:` (each seeded email and machine name checked field by field: absent where not allowed; one planted in another response, another field, beside another id, in a response that shows no ids even beside its own, a machine's old name or an entry's own address where the name or email now goes, or an invited person's address in any list, is caught; a name made of markup reaches the page as escaped text) |
| Views not accounted for | `admin.viewed`, de-duplicated, hidden by default in the log; a view that cannot be recorded is not served | Go `SECURE:` |
| A process of the operator's own user on the laptop | **accepted residual risk** (§2.3): it can read the SSH key | — |
| A compromised control container | out of scope: it holds the database already | — |

## 7. Moving to `admin.lem.gg` later

The pages call relative `/admin/api/v1/...` and know nothing of the door. The API knows its caller
only as "the operator". A later front door (its own `server` block, an allowlist of operator
identities, its own session, a CSRF rule for its cookie) replaces `LoopbackDoor` around the same
handler; the audit event then names the operator's identity instead of the SSH login's uid.
Nothing of that is built.

## 8. Entitlements and reports

ADR-0011 §20 step 1 (migration 13) added `users.plan`, `entitlement_overrides` and `reports`. The
pages read them like everything else, through `store.Reader`: a user's plan and limits on the User
page, resolved as `internal/cp/entitlements` resolves them (the plan's, then each valid override);
each user's own relay allowance on Relay and in the over/near counts; a Reports page whose list
has no text, and whose `Show text` is one audited read (`report`, with the reported user's tenant)
that returns the words with control and bidirectional characters replaced. Changing any of it
stays `lem-control admin entitle` and `disallow`.

## 9. Consequences

- One more host directory and one host group on the control-plane instance, created by `lem-up`
  only when enabled.
- The release tarball and images carry the admin build (`share/admin`); an older release has none,
  and the admin listener then serves the API only.
- No schema change: `admin.viewed` is a new audit type (types are text, the set is closed in code).
- Nothing in the engine or the wire contract changes.
