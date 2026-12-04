# macOS owner's checks, run of 2026-12-01

A run of [`manual-checks.md`](./manual-checks.md) on the owner's Mac, **complete**: steps 0 to 15
(9 to 14 run with Claude Code inside `lemcheck`, see the end). This file holds the full results,
the deviations from the checklist and the follow-ups. The summary is in
`docs/adr/0008-implementation-notes.md` ("Owner's checks on a real Mac").
The run predates v0.1.4: it quotes the engine under its earlier name (`gg.lem.agent`,
`agent.log`), as the Mac showed it then.

## The run

| | |
|---|---|
| Mac | Apple M3 Max, macOS 26.3.1 (25D771280a), SIP enabled, FileVault on, assessments enabled, no auto login |
| Commit under test | `refactor/platform` `6ca14591a011bfffb6569b06704579ced7316570` |
| Kit | `macos-installer.yml` run [46599556407](https://github.com/lem-app/lem/actions/runs/46599556407), attempt 1, success |
| Throwaway account | `lemcheck`, uid 502, standard (not admin) |
| Other device | a phone, **on mobile data throughout**: every terminal and app connection was relay-only, so LAN-direct was never exercised |

## State of the Mac after the run

- `lemcheck` is deleted with its home folder (after D12); the machine is removed in the dashboard;
  `/etc/lem-installer-test` and `/Users/Shared/lem-check-*` are gone. Nothing of Lem is in the
  owner's account, and BTM holds no `gg.lem` entry.
- Kept on the owner's machine, not committed: `~/lem-check-report.tgz` (the report, steps 00 to 13,
  `12-sigquit-stacks.txt`, the uninstall log, `server.log`, `notes.txt`) and `~/lem-check-extras/`
  (screenshots 03 to 08, the BTM dumps 04, 09 and 15, the nehelper logs 07 and 08).

## Results, steps 0 to 15

| Step | Result |
|---|---|
| 0 | as expected (`minisign` was installed with Homebrew) |
| 1 | as expected: `headSha` matches, one kit directory, `v0.1.0/` and `v0.2.0/` complete, `fixture-darwin-arm64` present, quarantine 0 |
| 2 | as expected once the fixture could run (D1, D2) |
| 3 | as expected: `verified release 0.1.0 (2025-11-29), signed by key 2D44DC0FC8A4922B`; enrollment approved and confirmed; no Gatekeeper dialog; `TEST BUILD`; quarantine 0; `flags=0x20002(adhoc,linker-signed)`, `Signature=adhoc`, `TeamIdentifier=not set`, **`Identifier=a.out`**; `spctl` rejected; both jobs with a PID; control channel connected. Notification: see F2 |
| 4 | Login Items & Extensions lists `lem` and `tmux` (generic "exec" icon; `tmux` with an alias badge, its path is Homebrew's symlink `/opt/homebrew/bin/tmux`), each "Item from unidentified developer.", both on. BTM: two `legacy agent` entries for `lemcheck`, `Developer Name: (null)`, `Disposition: [enabled, allowed, notified] (0xb)`: **no `visible`**, unlike "Expect". The engine's `Executable Path` is versioned (`…/lem/0.1.0/lem`) |
| 5 | **differs: F1.** A quarantined copy run from zsh is not blocked; from Finder it is |
| 6 | terminal from the phone runs as `lemcheck`, survives closing and reopening the tab. Dialogs: **"“tmux” would like to access files in your Desktop folder."** and the same for Downloads, answered **Allow** (not Don't Allow as the checklist asks). Documents: no dialog seen, readable. All three readable afterwards (`ls` exit 0; Downloads listed a real file) |
| 7 | the app shows `lem check …` (relay only). **No Local Network question at publish**: it had been asked at install (F4). Local Network pane lists **"lem"**, on |
| 8 | after D5: update 0.1.0 → 0.2.0 in 21 s, exit 0; rollback in 22 s, exit 0; `gg.lem.tmux` kept pid 7946 through both; engine reconnected each time; quarantine 0; no new Local Network prompt (nehelper log, 00:20 onwards). **"App Background Activity" shown again for the update and for the rollback** (F3). A first attempt was interrupted (F5, F6) |
| 9 | **differs: F7.** Turning `lem` off stopped the engine (job unloaded, process gone; `tmux` untouched), but `print-disabled` has **no** `gg.lem` line; BTM says `[enabled, disallowed, not notified]`. `lem update` while off **succeeded** (0.1.0 → 0.2.0, exit 0), started the engine again and left Login Items showing `lem` off. Turned back on: no notification; `lem update --rollback` 0.2.0 → 0.1.0 in 22 s, exit 0 (D9). `lem status` printed a dead engine PID (F10) |
| 10 | as expected: offline on the phone at once on logout; after login both jobs back with new PIDs, engine connected, clean log; the step 6 terminal's tmux session gone, shown as **"lost"** in the dashboard; no notification at login; Login Items lists both, on. Log noise: `lease.extend … no live lease` ×2 after the restart |
| 11 | as expected (owner: offline until `lemcheck` logged in, then online): new `kern.bootsessionuuid`, new `run/tmux.sock`, both jobs running, engine connected, clean start; **Create terminal** works (`whoami` → `lemcheck`) |
| 12 | **differs: F8.** Revocation recorded (`revoked` file, `control channel: revoked`, `REMOVED by its owner` in `lem status`), but the engine **did not exit**: it hung in shutdown with an attached terminal. After `kill -QUIT` (owner's OK; stack dump in the report) launchd showed `- 3 gg.lem.agent` and respawned it every 30 s, each run logging 2 lines and exiting 3 (Q4: see F9) |
| 13 | as expected, with D10: `Lem is uninstalled.`; no jobs, plists, `~/.local/lib/lem`, `~/.local/bin/lem`; state kept; Lem's tmux server gone; Login Items no longer lists `lem` or `tmux`, at once (no new login) |
| 14 | report packed: `/Users/Shared/lem-check-report.tgz` (652 KB) |
| 15 | as expected, with D12: `id lemcheck` → no such user; no Lem files, LaunchAgents or logs in the owner's account; **BTM `gg.lem` count 0** (macOS did not keep the deleted user's background items, §6.7); `/etc/lem-installer-test` removed. `sysadminctl -deleteUser` left part of the home folder behind (D12). Full Disk Access had nothing of Lem's; the dashboard check was not reported |

## Findings (for ADR-0008)

- **F1 Gatekeeper (§3.3, P1.10).** On macOS 26.3.1 a quarantined, ad-hoc-signed `lem` executed from
  zsh is **not** assessed: it runs, exit 0. Shown with the checklist's hand-written mark (`0083`),
  with a cdhash never run on the Mac (a copy re-signed `codesign -f -s - -i gg.lem.quarantine-test`),
  and with a **real Safari download** (`0081;…;Safari;<event UUID>`, fresh cdhash), all with Terminal
  **off** in Developer Tools and Terminal relaunched. The same file double-clicked in Finder **is**
  blocked: "“lem” Not Opened. Apple could not verify “lem” is free of malware that may harm your
  Mac or compromise your privacy." [Move to Trash] [Done]. So `xattr -d` matters for Finder launches
  only. Also: Terminal was **on** in Developer Tools in a freshly created standard account; with it
  on, nothing Terminal starts is assessed.
- **F2 Notification wording (§6.11).** macOS 26 says **"App Background Activity — “lem” can run in
  the background. You can manage background activity in Login Items & Extensions."**, not
  "Background Items Added"; the pane's section is "App Background Activity". At install there was
  one notification, for `lem`; none for `tmux`. The installer's text ("macOS may now say
  "Background Items Added" … Login Items") is out of date.
- **F3 Re-notification on every update and rollback (§6.7, §6.11).** Each update and each rollback
  shows "App Background Activity" again, presumably because the engine's executable path is
  versioned (`…/lem/<version>/lem`). A stable path (`…/lem/current/lem`) would likely avoid it.
  (Step 9 did not settle it: no notification was reported when `lem` was turned back on, but
  whether its update and rollback showed one was not recorded.)
- **F4 Local Network (§6.11, Q9).** Asked when the engine first started during the install, not at
  the first app. nehelper: `Local network allowed by preference for lem (a.out), but received
  prompt`. The permission is keyed on the code-signing identifier **`a.out`** (the linker's default
  for an ad-hoc binary) and shown as **"lem"**. Q9: users see "lem". It survived the 0.1.0 → 0.2.0 →
  0.1.0 binary changes without asking again.
- **F5 `lem update` is silent during the health check** (up to 60 s plus 20 s stable,
  `internal/install/health.go`). The first attempt printed nothing after `an update is available`,
  was interrupted (probably Control-C), and ended `update to 0.2.0 failed (context canceled);
  rolled back to 0.1.0, which is running` (via the resume in the next run). A progress line would
  prevent that. Recovery itself was correct: tmux kept, engine connected.
- **F6 Resume message names the wrong direction.** After F5 the next run said `an earlier rollback
  from 0.1.0 to 0.2.0 was interrupted (restarted); finishing it first`: it was an update
  0.1.0 → 0.2.0 being rolled back (`internal/install/install.go`, `resume`).
- **F7 Login Items "off" is invisible to launchctl, and `lem update` overrides it (§6.11, N4).** The
  toggle unloads `gg.lem.agent` and marks its BTM entry `disallowed`, but writes nothing that
  `launchctl print-disabled` shows. Phase 2's assumption (update fails its start, says the job is
  turned off in Login Items, rolls back) does not hold: `lem update` bootstraps the plist again and
  the engine runs while System Settings shows it off. The user's choice is silently undone by the
  next update. Detecting it means reading BTM, or treating "plist present, job not loaded" as off.
- **F8 A revoked engine with an attached terminal never exits (blocker for "revoked → exit 3").**
  At revocation a terminal from the phone was attached. The engine logged `removed by its owner` and
  then hung for 7 minutes in `resources.(*Manager).Close` (`manager.go:524`), which waits for
  `ShellHandler.waitAndFinish` (`shell.go:959`) → `shellSession.wait` → `wait4` on the
  `tmux attach` child. That child was stuck exiting (`ps` state `?Es`, not reaped); the engine still
  held `/dev/ptmx` and the tty. `waitAndFinish` keeps the PTY master open until the child exits (by
  design); on macOS the child's exit waits for its tty output to drain, which nobody reads any
  more. So each waits for the other. Fix direction: close (or keep draining) the PTY master on
  shutdown before waiting, or bound the wait and kill the child. Stack dump:
  `report/12-sigquit-stacks.txt`. Not checked: whether the same hang happens on any engine
  shutdown with an attached terminal (e.g. an update), not only on revocation.
- **F9 Revoked-engine respawn noise (§12 Q4).** Every 30 s, 2 log lines (`tls: system pool…`,
  `this machine was removed…`) and exit 3: about 5,800 lines a day in `agent.log`, with no bound.
  No notification or crash dialog. Acceptable short term; consider `RestartPreventExitStatus`-like
  behaviour (launchd has none) by having the revoked engine `launchctl bootout` itself, or rate-limit
  the log.
- **F10 `lem status` reports a dead engine PID (nit).** With the engine unloaded (step 9) or exited
  (step 12), `lem status` still printed `agent: pid <old>` from `status.json`, next to
  `gg.lem.agent: not loaded` / `not running`. It should say the PID is stale.

## Deviations from the checklist, and doc fixes for `manual-checks.md`

- **D1 (step 2, blocker).** `fixture` exits `lem-installer-fixture: only inside the installer test
  image (/etc/lem-installer-test)` (`e2e/installer/fixture/main.go`). The checklist never creates the
  marker. Created by hand from the admin account:
  `printf 'boot %s\nmanual-checks %s\n' "$(sysctl -n kern.bootsessionuuid)" "$(date -u +%FT%TZ)" | sudo tee /etc/lem-installer-test`.
  Fix: add this to step 0 or 2, `sudo rm /etc/lem-installer-test` to step 15, and the path to the
  residue check. Only the fixture and the test scripts read it; `lem` and `install.sh` do not.
- **D2 (step 2).** `ls -d ~/.local ~/.config ~/Library/LaunchAgents/gg.lem.*` aborts in zsh (no
  match) before listing anything. Fix: `ls -d ~/.local ~/.config; ls ~/Library/LaunchAgents | grep gg.lem`.
- **D3 (step 3, nit).** `xattr -lr ~/.local/lib/lem` prints `Operation not supported on socket` for
  `run/tmux.sock`. Fix: `2>/dev/null` on the xattr.
- **D4 (step 5).** The checklist's expectation does not hold (F1). It must also have Terminal off in
  Developer Tools (and Terminal relaunched), and use a binary whose cdhash has not run on the Mac
  (run step 5 before step 3, or re-sign a copy). `log show` is not permitted for a standard user:
  run log queries from the admin account (also step 7).
- **D5 (steps 8, 9).** A new Terminal in `lemcheck` has no `/opt/homebrew/bin` on PATH; `lem update`
  then refuses with `tmux is not installed`, changing nothing. Fix: `export PATH=/opt/homebrew/bin:$PATH`
  in every block that runs `lem update`.
- **D6 (step 6).** `ls ~/Documents | head -n 3; echo "Documents: $?"` prints `head`'s status. Fix:
  `ls -la ~/Documents >/dev/null; echo "Documents: $?"`, and put a file in each folder first so a
  listing proves access.
- **D7 (step 7).** The Local Network question comes at install (step 3), not at the first app.
- **D8 (wording).** "Background Items Added" → "App Background Activity"; "Allow in the Background" →
  "App Background Activity"; Disposition without `visible`.
- **D9 (step 9).** The "off" block's update succeeds (F7), so 0.2.0 is already installed when the
  "on" block tries to update to 0.2.0. Run instead `lem update --rollback` (to be back on 0.1.0 for
  step 10), and add `sudo sfltool dumpbtm` (admin account) to the "off" block: BTM, not
  `print-disabled`, is where the toggle shows. Ask for notifications at the update explicitly.
- **D10 (step 13).** Typed by Claude Code with `tmux send-keys` into a new session on Lem's
  socket (no screen). The pane and Lem's whole tmux server were gone before `capture-pane`, so
  the "continues outside this terminal, detached" text was **not** observed; only the log
  (`Lem is uninstalled.`). Step 13 ran with the engine revoked and stopped (after step 12), and with
  an orphaned terminal session left from F8.
- **D11 (step 12).** Not in the checklist: `kill -QUIT` on the hung engine, to get its stacks and to
  let launchd show the respawn behaviour the step expects.

- **D12 (step 15).** `sudo sysadminctl -deleteUser lemcheck` logged "Removing lemcheck's home" but
  left `/Users/lemcheck` with most of its content (owned by the bare uid 502); `sudo rm -rf` then
  left `Desktop`, `Documents` and `Library`, which root cannot enter without Full Disk Access. It
  went once Terminal had Full Disk Access (granted, used, revoked). Fix: step 15 should say so, and
  end with `ls -d /Users/lemcheck`. Also: long blocks pasted into a narrow Terminal wrapped and
  split commands; keep step 15's lines short, one command per line.

## Follow-ups

- Turn F7 and F8 into issues: F8 blocks the revoked-engine behaviour ADR-0008 relies on; F7 decides
  how the Login Items toggle is handled (N4). F1 to F6, F9 and F10 are smaller.
- Fix `manual-checks.md` with D1 to D12.
- Not covered by this run: LAN-direct connections (the phone was on mobile data), the "Don't
  Allow" path of the Files and Folders dialogs (answered Allow), and whether F8 also hangs an
  update with an attached terminal.

### How steps 9 to 14 were run

With Claude Code in a terminal of `lemcheck` (a clone of the repository at `~/lem`), within the
owner's exception: only the kit's test releases and `lem`'s own commands, no builds. The owner
toggled Login Items, used the phone, ran `sfltool dumpbtm` from the admin account, and restarted
`claude --continue` after the logout (10) and the reboot (11). Deviations: D9, D10, D11.
