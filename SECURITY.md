# Security policy

## Reporting a vulnerability

Email **security@lem.gg**. Do not open a public issue, pull request or Discord thread for a
vulnerability.

Include:

- the affected part: engine, control plane, dashboard, browser runtime, installer, or the hosted
  service at app.lem.gg
- the version: `lem version` for the engine, the release tag, or the commit if you built from
  source
- your OS and, for anything in the browser, the browser and its version
- what the issue is and what an attacker gains
- steps to reproduce, or a proof of concept
- a suggested fix, if you have one

Test only against your own account and your own machines, or against a control plane you host
yourself ([self-hosting](./docs/operations/self-host.md)). Do not access other people's data or
disrupt the hosted service.

We will reply, work on a fix, and agree a disclosure date with you before anything is
published. Fixes are announced as GitHub Security Advisories and in the release notes.

## Supported versions

Only the [latest release](https://github.com/lem-app/lem/releases/latest) gets security fixes.
Update the engine with `lem update`; a self-hosted control plane is upgraded as in
[docs/operations/upgrade.md](./docs/operations/upgrade.md).

## Verifying releases

Every release and `install.sh` is signed with minisign. The key and how to check a download are
in the [README](./README.md#release-key).

## Security model

Lem has three parts: **Lem Engine** on each of your machines, the **control plane** (app.lem.gg, or
your own), and the **dashboard** in your browser. Terminal and app traffic goes directly between
the browser and the engine over WebRTC, encrypted end to end; a TURN relay, when one is needed,
sees only encrypted bytes.

### The control plane

The control plane signs you in (through Google, GitHub or another OpenID Connect provider),
introduces your browser to your machines, and signs a short-lived **permit** for every connection
and every operation. It never holds a machine's private key and never sees terminal or app
content. Creating, renaming, stopping and updating go to a machine sealed under a secret that
machine makes, so what the control plane relays and stores does not say which it was. It does see
metadata: who connects to which machine and resource, when, and from which IP addresses. It stores
the names of your machines and workspaces and the layout of your workspaces, and can read all of
them; never terminal titles or screen contents. The names of terminals and apps are sealed by the
machine, and it stores them sealed. A control plane that cheats can still obtain the secret that opens
them, unless [Lock](#lock) is on at that machine. An engine from before 0.3.0 sends those names
readable. Something you share has a name of its own, which the control plane, the person you share it
with and whoever opens the invitation link can read. It is cleared from the live database when the
share ends; backups keep it until they expire.

An app's address opened outside its frame (pasted, or opened in a new browser tab) is never written
down on the host, which is not the same as never sent: a Chromium or Firefox browser that has opened
the app in its own tab before keeps the address to itself, but any other browser, and WebKit (Safari)
always, sends the path and query in that one request to nginx and the control plane, which neither
log nor store them.

Without [Lock](#lock), the control plane is trusted with your authority. Anyone who controls it, or
who can read and rewrite its traffic, can do whatever you can do on every enrolled machine: open
terminals, run operations, obtain the secret that seals them, keep connections alive, enrol machines,
and hand your browser a false machine key to sit in the middle of a live connection. That includes
**a TLS-terminating proxy or load balancer in front of it**: treat such a proxy as part of the control plane. What it cannot do: extract a
machine's private key, or decrypt connections it recorded but did not tamper with. A stolen
permit-signing key alone mints permits but cannot deliver them to a machine.

### Lock

[Lock](./docs/lock.md) is optional and off by default. With it on, a machine admits only those of
the owner's browsers that hold a pass one of the owner's passkeys signed, for at most 30 days. The
machine checks the pass against the passkeys in its own file, for every connection, every operation
and every request for its secret, and the control plane's permit alone admits nobody. The rules, and
all of what follows in detail, are in [the protocol](./docs/protocol/lock.md#what-lock-does-not-do).

What stays trusted with Lock on:

- **The dashboard's code**, which the control plane serves. A page that lies can use one touch of a
  passkey to sign anything, turning Lock off included.
- **The first answer to a browser that has never seen the lock.** It can be told that there is none, or
  be given a false machine key. `lem lock status` prints the key to compare.
- **Who a guest is.** A share admits whoever the control plane names as its guest, until it ends.
- **The delivery of changes.** The owner's browsers bring them. A machine that was off when a passkey
  was removed goes on accepting it until the machine is back online and a browser that has the change
  has Lem open, with no time limit, and the control plane can keep the change back for longer. The
  removed passkey still needs a sign-in to the account.
  [What to do about a lost device](./docs/lock.md#what-lock-does-not-do).

A new passkey is taken only with the signature of one already in the lock; a sign-in is not enough. A
removed passkey opens nothing at a machine that has the removal. Lem cannot always remove its entry
from a password manager, and that makes no difference to what it opens. The names of passkeys are
sealed as the names of terminals are: the machines keep the key and give it only to an unlocked
browser. The control plane can learn that a passkey has a name and that it changed.

At a machine with Lock off, the control plane can turn on a lock of its own; `lem lock off` there undoes
it. Lock does not undo what was done at a machine before, and does not restrain what runs as your user
there. One browser's pass cannot be cancelled alone. If every passkey is lost, `lem lock off` at each
machine is [the only way back](./docs/lock.md#if-you-lose-every-passkey).

### What the engine enforces by itself

The engine opens no TCP listener and uses no fixed or well-known port; while a connection is open
it holds ordinary ephemeral UDP sockets for that connection only. It connects out to the one
control plane it enrolled with and checks every permit itself, whatever the control plane says: the signature against the keys it
pinned at enrolment, that the permit names this machine, your account and the exact resource, its
expiry (permits live 60 seconds, with 30 seconds of clock tolerance), and that it has not been
revoked. With [Lock](#lock) on it checks the browser's pass as well. Each connection is bound to the
browser's own WebRTC certificate, so a permit is useless without the browser that asked for it. Only the owner's permits are admitted, except for what the
owner shared; shares are kept on the engine. A connection holds a 5-minute lease that the control
plane renews while your browser stays connected to it. The engine refuses to run as root.

The dashboard's Update button asks a machine to update Lem Engine to the release the control plane
offers (its operator's `LEM_ENGINE_RELEASE`, or else the control plane's own release version). The
machine decides: it updates only for your own permit, only to a version newer than its own (to a
release candidate only from a candidate of the same version), and its installer installs
only a release signed with the key the machine pinned, refusing a downgrade or a change of a stored
format without someone at a terminal. So whoever controls the control plane can at most make a
machine install a genuine, newer Lem release.

Anything running as your user on the machine has your authority there: it can connect to Lem's
terminal holder and read the engine's key and state. That includes a container that mounts your home or runtime
directory.

### Browser isolation

The dashboard holds your session cookie but no private key. Every terminal and every app runs in
its own frame on its own browser origin (a host of its own under the frames' domain), so an app's
script cannot read the dashboard, other apps, terminals or other machines. Frames get no camera,
microphone, geolocation or clipboard reading; they may write the clipboard, and apps may go full
screen. A frame never receives your session cookie or a permit.

### Sessions and step-up

A session ends after 7 days without use and after 30 days at most. Adding a machine needs a
sign-in within the last 10 minutes; removing one needs only a live session. The sign-ins page lists your sessions and has **Sign out everywhere**. Your account is only as safe as
your sign-in provider's: turn on two-factor authentication there.

### A lost or copied machine key

There is no key rotation. If a machine's key is lost, the machine is reinstalled, or you think its
state was copied, remove the machine in the dashboard, run `lem uninstall --purge-state` on it if
you still can, and add it again as a new machine. The control plane records an alert in its audit
log when a copy and the original both connect; while the original is offline, a copy goes unnoticed.

### Accepted risks

- **An app's own script** can use its own connection as you would, read everything in its own
  origin (cookies included), and relay that connection to someone else while its tab is open and
  for up to 5 minutes after. It can draw fake prompts and fake browser chrome inside its frame, and
  in full screen over the whole page. Lem never asks for a password inside a frame.
- **After sign-out**, an app that opened a blank window of its own origin can write its storage
  back. Apps opened in their own tab keep their data until they are opened there again.
- **Program copy.** Once you allow it for a machine, anything printed in a terminal on that machine,
  including hosts you connect to from it, can replace your clipboard while you use that terminal.
  Each copy is shown. Lem never reads your clipboard.
- **Paste.** A multi-line paste into a terminal is not confirmed, so text an app put on the
  clipboard runs as typed.
- **Whoever serves the dashboard's code** has your full authority in the browser, with Lock on too.
  Self-hosting moves that trust to you.
- **First install.** `curl … | sh` is protected only by TLS. Check `install.sh` with minisign first
  if that matters to you (see the [README](./README.md#release-key)).
