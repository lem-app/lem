# Security policy

## Reporting a vulnerability

Email **blake@lem.gg**. Do not open a public issue, pull request or Discord thread for a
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
published.

## Supported versions

Only the [latest release](https://github.com/lem-app/lem/releases/latest) gets security fixes.
Update the engine with `lem update`; a self-hosted control plane is upgraded as in
[docs/operations/upgrade.md](./docs/operations/upgrade.md).

## Verifying releases

Every release and `install.sh` is signed with minisign. The key and how to check a download are
in the [README](./README.md#release-key).
