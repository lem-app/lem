# Working on Lem

For coding agents and people.

## What Lem is

A private network for your own machines, built on identity and the browser.
Sign in, and any browser reaches your terminals and apps. No VPN, no client software.

- **The network is the product.** Sharing, the Agent view and everything else expose it.
- **The user owns their machines, apps and data.** Connections are peer to peer, else an
  end-to-end encrypted relay.
- **The host arranges connections and sees only what that takes.** Nothing from inside a
  session, not even its timing.
- **Access is decided at the grant.** Whoever is given a terminal has the machine.
- **Anything a check can enforce is a check,** not a sentence here.

## How we work

**Established practice first.** Find how mature projects and published standards solve the problem,
and do that in its simplest form. A departure says why in its pull request.

**The code is the standard.** The next change is held to what is already here, so read the
neighbours first and leave nothing you would not want copied.

**Fix the cause,** with the smallest change that removes it. A patch over a deeper problem says so
in its pull request.

**No comment where the code speaks for itself.** Write the code plain enough to need none. What is
left for a comment is a reason that lies outside the code. A comment never excuses a compromise or
a poor decision: nothing written beside it makes it right, so change the code.

**Every test, comment and line of prose proves or tells you something,** or it is deleted.

**A security control is real once its test is.** Plant the attack, watch the test fail, add the
control. Loosening one, or a secure default, waits for the maintainer's explicit yes.

**A rule a program can hold becomes a program,** and its refusal says why and what to do instead.
Before writing a rule here, write the check.

**We say no.** No scheduler, plugin system, public edge, native QUIC or identity provider of our
own. Changes from BitBang, which Lem is a fork of, come in by hand, each reviewed as its own.

**People stay private.** No one's name or email address in commits, pull requests or docs.

## Running it

Everything runs in containers, through `scripts/`: the suites install, remove and rewrite Lem's own
files and services, which on your machine are the real ones. The head of each script is its manual.

- `scripts/gate.sh --quick` is the inner loop. `--dry-run` says what the change has to pass
  and names the files an independent review reads first.
- `scripts/queue.sh N@COMMIT` lands a pull request, at the commit its review read.
- Each agent has a worktree and a scratch folder of its own. `scripts/e2e-clean.sh --mine --yes`
  in the worktree before it goes.

## The interface

Calm. A control carries its label and no helper text. A status does not look like an action, and a
lone dot has no pill around it. A bar is one row on a phone. The words are for a public product,
never invite-only, and the tabbed view is "Workspaces". A change of layout or copy brings one test
and the pictures `scripts/preview.sh` takes.
