# macOS owner's checks, run of 2026-12-01: results so far and where we are

A run of [`manual-checks.md`](./manual-checks.md) on the owner's Mac, **in progress**. Steps 0 to 8
are done; 9 to 15 are not. This file is the hand-off: the results, the deviations from the
checklist, the state the Mac is in now, and how to carry on. When the run is complete its results
go into `docs/adr/0008-implementation-notes.md` ("Owner's checks on a real Mac").

## The run

| | |
|---|---|
| Mac | Apple M3 Max, macOS 26.3.1 (25D771280a), SIP enabled, FileVault on, assessments enabled, no auto login |
| Commit under test | `refactor/platform` `6ca14591a011bfffb6569b06704579ced7316570` |
| Kit | `macos-installer.yml` run [46599556407](https://github.com/lem-app/lem/actions/runs/46599556407), attempt 1, success |
| Throwaway account | `lemcheck`, uid 502, standard (not admin) |
| Other device | a phone, **on mobile data throughout**: every terminal and app connection was relay-only, so LAN-direct was never exercised |

## Where we are now (state of the Mac)

- `lemcheck` exists and is logged in. Lem **0.1.0** is installed in it (after step 8's rollback),
  enrolled to `https://app.lem.gg`, both jobs running (`gg.lem.tmux` pid 7946 since step 3), control
  channel connected. The step 6 terminal and the step 7 app ("Test", loopback port 8000) exist in
  the dashboard; the app's server is stopped.
- `~/lem-check/` in `lemcheck` holds the kit copy, `report/` (steps 00 to 08 and `notes.txt`), and
  the step 5 scratch directories `q`, `q2`, `q3-*`, `q4`, `q5`.
- `/Users/Shared/lem-check-kit/` holds the kit, `01-kit.txt`, `04-btm.txt`, `07-localnet.txt`,
  `08-localnet.txt` and the screenshots `03-…` to `08-…` (owner's account wrote them; `lemcheck`
  copied some into its report in step 5).
- **`/etc/lem-installer-test` exists** (root-owned, created by hand in step 2, see deviation D1). It
  must be removed in step 15: `sudo rm /etc/lem-installer-test`.
- The release server of tab A is **not running** (Terminal was restarted in step 5). No later step
  needs it; `~/lem-check/server.log` is kept for step 14.
- In `lemcheck`, **Terminal is off under Privacy & Security > Developer Tools** (it was on; turned
  off in step 5). `tmux` has Desktop, Documents and Downloads allowed under Files and Folders;
  `lem` is on under Local Network. All of that is per-user and goes with the account. Nothing was
  added to Full Disk Access.
- The test build trusts test key A, whose secret is public. **Do not leave it installed overnight**:
  finish, or run the checklist's [bail-out](./manual-checks.md#bail-out).

## Results, steps 0 to 8

| Step | Result |
|---|---|
| 0 | as expected (`minisign` was installed with Homebrew) |
| 1 | as expected: `headSha` matches, one kit directory, `v0.1.0/` and `v0.2.0/` complete, `fixture-darwin-arm64` present, quarantine 0 |
| 2 | as expected once the fixture could run (D1, D2) |
| 3 | as expected: `verified release 0.1.0 (2025-11-29), signed by key 2D44DC0FC8A4922B`; enrollment approved and confirmed; no Gatekeeper dialog; `TEST BUILD`; quarantine 0; `flags=0x20002(adhoc,linker-signed)`, `Signature=adhoc`, `TeamIdentifier=not set`, **`Identifier=a.out`**; `spctl` rejected; both jobs with a PID; control channel connected. Notification: see F2 |
| 4 | Login Items & Extensions lists `lem` and `tmux` (generic "exec" icon; `tmux` with an alias badge, its path is Homebrew's symlink `/opt/homebrew/bin/tmux`), each "Item from unidentified developer.", both on. BTM: two `legacy agent` entries for `lemcheck`, `Developer Name: (null)`, `Disposition: [enabled, allowed, notified] (0xb)`: **no `visible`**, unlike "Expect". The agent's `Executable Path` is versioned (`…/lem/0.1.0/lem`) |
| 5 | **differs: F1.** A quarantined copy run from zsh is not blocked; from Finder it is |
| 6 | terminal from the phone runs as `lemcheck`, survives closing and reopening the tab. Dialogs: **"“tmux” would like to access files in your Desktop folder."** and the same for Downloads, answered **Allow** (not Don't Allow as the checklist asks). Documents: no dialog seen, readable. All three readable afterwards (`ls` exit 0; Downloads listed a real file) |
| 7 | the app shows `lem check …` (relay only). **No Local Network question at publish**: it had been asked at install (F4). Local Network pane lists **"lem"**, on |
| 8 | after D5: update 0.1.0 → 0.2.0 in 21 s, exit 0; rollback in 22 s, exit 0; `gg.lem.tmux` kept pid 7946 through both; agent reconnected each time; quarantine 0; no new Local Network prompt (nehelper log, 00:20 onwards). **"App Background Activity" shown again for the update and for the rollback** (F3). A first attempt was interrupted (F5, F6) |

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
  shows "App Background Activity" again, presumably because the agent's executable path is
  versioned (`…/lem/<version>/lem`). A stable path (`…/lem/current/lem`) would likely avoid it.
- **F4 Local Network (§6.11, Q9).** Asked when the agent first started during the install, not at
  the first app. nehelper: `Local network allowed by preference for lem (a.out), but received
  prompt`. The permission is keyed on the code-signing identifier **`a.out`** (the linker's default
  for an ad-hoc binary) and shown as **"lem"**. Q9: users see "lem". It survived the 0.1.0 → 0.2.0 →
  0.1.0 binary changes without asking again.
- **F5 `lem update` is silent during the health check** (up to 60 s plus 20 s stable,
  `internal/install/health.go`). The first attempt printed nothing after `an update is available`,
  was interrupted (probably Control-C), and ended `update to 0.2.0 failed (context canceled);
  rolled back to 0.1.0, which is running` (via the resume in the next run). A progress line would
  prevent that. Recovery itself was correct: tmux kept, agent connected.
- **F6 Resume message names the wrong direction.** After F5 the next run said `an earlier rollback
  from 0.1.0 to 0.2.0 was interrupted (restarted); finishing it first`: it was an update
  0.1.0 → 0.2.0 being rolled back (`internal/install/install.go`, `resume`).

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

## Carrying on

Remaining, in order: 9, 10, 11, 12, 13, then 14 and 15. Value and cost:

| Step | Needs | Value |
|---|---|---|
| 9 Login Items off | System Settings in `lemcheck` | medium: the error text phase 2 assumed (N4) |
| 10 logout and login | logging `lemcheck` out and in | high: Lem comes back by itself, terminals end |
| 11 reboot, FileVault | restarting the Mac | medium-high, costly; a gate item |
| 12 revoked agent | **Remove machine** on the other device | medium: Q4, respawn noise |
| 13 uninstall in a Lem terminal | nothing outside `lemcheck` | high: the detached uninstall in a real session |
| 14, 15 report and cleanup | 15 needs the **admin** account (sudo) | required |

Apply D5 (`export PATH=/opt/homebrew/bin:$PATH`) in every block. Record results in
`~/lem-check/report/` as the checklist says, and update this file.

### Running the rest with Claude Code inside `lemcheck`

Possible for most of it, with these limits:

- **Scope.** The repository's rule is never to run Lem's code on the host. This checklist is the
  owner's exception for exactly this: run only the kit's test releases, only as the checklist
  writes them, and nothing else (no builds, no `go`, no `pnpm`).
- **No sudo.** `lemcheck` is a standard account. `sfltool dumpbtm`, `log show`, removing
  `/etc/lem-installer-test` and all of step 15 are the owner's, in the admin account.
- **No screen.** The session cannot see dialogs, notifications or System Settings. The owner
  toggles Login Items (step 9), answers and screenshots dialogs, and uses the other device
  (dashboard online/offline, Remove machine in step 12).
- **It dies with the login session.** Steps 10 (logout) and 11 (reboot) end it; after logging back
  in, start it again (`claude --continue`) and run the "after" blocks.
- **Step 13** must be typed in a Lem pane. A session can do it without a screen:
  `tmux -S ~/.local/lib/lem/run/tmux.sock new-session -d -s check` then
  `tmux -S ~/.local/lib/lem/run/tmux.sock send-keys -t check '~/.local/bin/lem uninstall --yes' Enter`,
  then the checklist's check block from Terminal.app.
- Anything installed into `lemcheck` for this (Claude Code itself, a clone, a `gh` login) goes when
  the account is deleted in step 15.
