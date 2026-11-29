// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// Package install is `lem install`, `lem update` and `lem uninstall`
// (ADR-0005 §6 to §8) as logic over an injected Layout and injected
// interfaces: Systemd (systemctl --user, systemd-analyze, loginctl,
// systemd-run), Runner (tmux -V), Host (/proc, /etc/os-release), Prompter,
// Clock and Enroller. Nothing here reads the environment, resolves HOME or
// executes a command itself (§6.1, §11.1); TestNoEnvironmentOrExecBelowMain
// keeps it so.
//
// The safety rules, each with a test that fails without it:
//
//   - Write-ahead record: install.json notes every path and the hash about
//     to be written (a directory: that it is being made) before the write,
//     so an interrupted run leaves nothing unrecorded and converges.
//   - Uninstall deletes only a set the code computes (fixed names; inside
//     SemVer-named version directories only allowlisted names), intersected
//     with install.json, and only files whose content is a recorded hash,
//     opened relative to a directory descriptor without following symlinks.
//     A directory goes only if empty and recorded as made here. Purge
//     renames the state directory; nothing deletes it.
//   - Updates: downgrade refusal, the format-change consent, render and
//     verify the new units before switching, the health check by MainPID,
//     /proc/<pid>/exe and status.json's pid and since, and the rollback
//     (stop first, then the floor read from disk, re-render the previous
//     version's own templates, reset-failed, health-check the rollback).
//   - One run at a time: a non-blocking flock on ~/.local/lib/lem/.lock.
package install
