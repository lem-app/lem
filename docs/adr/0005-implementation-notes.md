# ADR-0005 implementation notes: the installer core

What branch `feat/installer-core` (cut from `refactor/platform`) builds of ADR-0005 revision 4, and
where it reads the ADR differently, chooses where the ADR is silent, or defers. The owner's stated
defaults apply throughout: one pinned key, Linux amd64/arm64, manual updates, no default control
plane, the `lem` name kept with a preflight warning, network homes refused, format changes only with
consent. Items marked **[amend]** propose a change to the ADR text.

Package layout:

| Package | What |
|---|---|
| `internal/release` | Manifest v1 grammar, minisign verification against the pinned key set, tarball selection, copy-while-hashing (`CopyVerified`), the archive allowlist (`OpenArchive`, `Extract`). Standard library plus `golang.org/x/crypto/blake2b`; the curve is `protocol.VerifyEd25519` (ADR-0002 §5 strictness). |
| `internal/release/releasetest` | Test signer and release builder; its `init` panics outside a test binary. |
| `internal/install` | `Installer.Install`, `Update` (with `--rollback`, `--check`), `Uninstall`, and `Report` for `lem status`, over an injected `Layout` and the interfaces `Systemd`, `Runner`, `Host`, `Prompter`, `Clock`, `Enroller`. `NewSystemd` and `ProcHost` are the production adapters; they never run in Go tests. |
| `internal/install/installtest` | A fake machine (temporary HOME, a fake user manager that runs whatever `current/lem` points at, fake `/proc`, clock, prompter, tmux, enroller); panics outside a test binary. |
| `cmd/lem` | `lem install|update|uninstall`, `lem version [--keys|--formats]`; the only place that reads the environment, runs commands (`execRunner`, which refuses in a test binary) or builds the production dependencies (`productionDeps`, which refuses in a test binary). |

## A. Verification and the frozen contract

**A1. The production key set is empty until the key ceremony.** `keys_production.go` pins nothing,
so a binary built from this tree verifies no release and says so (`ErrNoKeys`, `lem version` prints
"none"). The ceremony adds exactly one line there and the same key to `install.sh`. A test build is
`-tags lem_testkeys` and pins only test key A (`2D44DC0FC8A4922B`, secret in
`internal/release/testdata/minisign/test-a.key`). The pinned set is an array of literals, which
`-ldflags -X` cannot set (it sets string variables only); nothing at run time adds a key. Go tests of
the installer build their own key set and pass it in, so neither set is involved there.

**A2. Vectors from the real minisign 0.11, not 0.12.** §11.2 names minisign 0.12; Alpine 3.21 ships
0.11 (same format). `internal/release/testdata/minisign-gen` builds them with
`docker buildx build --output type=local` (network only while building, no image kept). The Go test
signer reproduces minisign's signatures byte for byte (Ed25519 is deterministic), which settles review
1's open point: the global signature covers `signature || trusted comment text`, without the
`trusted comment: ` label. minisign 0.11's `-W` leaves the secret key checksum zero. The shared JSON
file `protocol/release-v1-vectors.json` (for `install.sh` too) is not written yet (§F).

**A3. Signature file grammar.** Exactly four LF-terminated lines, each at most 1024 bytes, the whole
file at most 4 KiB; canonical (strict) base64; algorithm `ED` only (`Ed` refused); the untrusted
comment is not signed and may say anything after its prefix.

**A4. Manifest grammar details the ADR leaves open.** [amend] All `format` lines come before the
first `file` line; a schema number is 1 or more; a kind is 1 to 32 letters; a file size is at most
128 MiB; a version is `X.Y.Z` or `X.Y.Z-rc.N` (no `v`, no leading zeros, at most nine digits per
number). `lem-release vN` for N > 1 is its own error (`ErrManifestVersion`, "install it by hand").
The 16 KiB limit is checked before the signature, everything else after.

**A5. The archive allowlist.** [amend] Names are exact (no `./` prefix). The two directory entries
`units/` and `licenses/` are tolerated and ignored (GNU tar emits them unless told not to; the
installer makes directories itself); any other directory, a link, a device, a FIFO, or any entry type
other than a regular file (a PAX global header, say) is refused. Required: `lem` and the three `units/` files. R-05's "an amd64 tarball
for arm64" is caught by the ELF header of `lem` (64-bit little-endian, machine 62 or 183). The archive
is walked twice: once to check everything (and hash every entry), then to extract, refusing any
difference; nothing is extracted from an archive that fails the first walk.

**A6. Version directories are named `X.Y.Z`**, without `v`; uninstall's computed set is the names
matching exactly that grammar.

## B. Layout and bookkeeping

**B1. `XDG_CONFIG_HOME` outside HOME is refused.** §6.6 says the installer never writes outside
`$HOME`, and the units and `tmux.conf` go under `$XDG_CONFIG_HOME`. The state directory may be
anywhere (the installer only reads it).

**B2. Symlinks.** `~/.local/lib/lem` itself and everything in it, and the final component of every
file the installer writes or deletes, are opened without following symlinks (descriptor-relative
`openat`/`unlinkat`/`renameat`). Parent directories outside the library (a `~/.config` kept in a
dotfiles checkout) may be symlinks the user made; that is the user's own choice, not a planted path.
Uninstall reaches a recorded directory inside the library from the library's descriptor one
component at a time (`sub`, `O_NOFOLLOW`), so a hostile record naming `Lib/x/y/z` with `Lib/x` a
symlink removes nothing outside; a recorded directory outside the library must be exactly one of the
layout's computed directories (review installer-core-1, S-7).

**B3. The library directory is made before its record exists.** `install.json` lives in
`~/.local/lib/lem`, so the directories up to it are made, then recorded as made at once. A crash in
between leaves empty unrecorded directories, which uninstall then keeps: the safe direction.

**B4. Temporary names are fixed** (`<name>.lem-tmp`), so an interrupted write leaves a computable
path; uninstall removes it only when the path it belongs to is recorded. A leftover under that name
is unlinked, never opened, and the new temporary file is created `O_EXCL`: a planted hard link there
cannot get its other name's content overwritten (S-8).

**B5. A file already identical to what would be written is adopted** (recorded, not rewritten). This
is what makes a re-install with a lost `install.json` converge without `--force`.

**B6. Rendered units are written in place**, by temporary name and rename inside the target
directory, not renamed from the staging directory: `~/.config` can be another file system than
`~/.local`, and a rename across them fails.

**B7. A corrupt `install.json`**: install and update refuse ("move it aside"); uninstall treats it as
empty, so it deletes nothing it would have listed, and leaves the file for inspection.

**B8. R-01's "byte-identical afterwards"** holds for an existing installation (tested on update: the
staging directory's record is added and removed again). On a first install a refused tarball leaves
`~/.local/lib/lem/` with `install.json` and `.lock`: staging must live there (§6.2, `noexec` `/tmp`),
and the copy is hashed while it is made. No version directory or link is created.

## C. Units

**C1. Escaping.** [amend] Paths with `"`, `\` or a control character are refused rather than escaped.
In both contexts `%` is doubled; in `ExecStart=` `$` is doubled too; the `ExecStart=` word and the
whole `Environment=` assignment are double-quoted. An `ExecStart=` line holding a placeholder must
not hold quotes or backslashes anywhere (so the word split is unambiguous).

**C2. The placeholder rule covers comment lines.** A token anywhere outside the two contexts refuses
the template, comments included, so the embedded templates' comments no longer spell the tokens.

**C3. Verify runs `V/lem`, the placed unit runs `current/lem`.** `systemd-analyze verify` checks that
`ExecStart`'s executable exists, and before the switch `current/lem` is still the old binary (or
absent on a first install). The two renderings differ only in that path, which escapes the same way.

**C4. Template changes of §12 are in**: `StartLimitIntervalSec=60`, `StartLimitBurst=5`,
`Environment=LEM_TMUX_BIN=@TMUX_BIN@`, `RestartPreventExitStatus=3 4` on the agent; a test that
`lem-tmux.service` never gains `NoNewPrivileges`. `e2e/userd` ignores the new lines.

## D. Updates, health and rollback

**D1. `lem install` over an older installed version is an update** (consent, health check,
rollback) **and then the rest of the install**: the `~/.local/bin/lem` link, `lem-tmux.service`,
enrollment (`--cp`), the agent's start and health check, linger (`--enable-linger`), `--force`, and
removing install.sh's staging directory. A non-interactive first install stopped at enrollment is
thus resumed with whatever release is newest by then (§6.4, §7; review installer-core-1, M-1). Over
a newer installed version, the downgrade rule applies. The ADR's "users reinstall by hand" for a v2
manifest is the same command.

**D1a. The release directory is absolute.** `cmd/lem` makes `--from` and `--release-dir` absolute,
and the installer refuses a relative one; the run's own staging directory is recognised by its
resolved path (S-1). Without that, install.sh's `--release-dir .staging-…` run from the library
directory would clean its own staging directory away.

**D2. Health timing.** [amend] Healthy = active, `/proc/<MainPID>/exe` inside `V/` (both sides
resolved), `MainPID` and `NRestarts` unchanged for 20 s, within 60 s; `connected` only with
`status.json`'s `pid` = `MainPID` and `control` = `connected`. **`since` is not compared with
`ExecMainStartTimestamp`** (§8.4 says to): both are wall-clock times, and a clock step inside the
60 s window (a board without an RTC syncing NTP right after boot, an operator correcting the clock)
would make a genuine `connected` look stale and roll back a healthy update (S-4). The pid is the real
check: a killed agent's stale `connected` names its own pid. The residual is pid reuse between the old
agent's exit and the new start, which needs the pid space to wrap within seconds. A first install
requires no `connected`. An exit status 3 is reported as revoked and not rolled back. Before an update
restarts the agent it runs `reset-failed` (start limits apply to manual starts): an old agent that
crash-looped into its limit would otherwise make the restart onto the fix fail and roll back to the
broken version (S-2).

**D3. The floor.** Refused when a known kind's schema on disk is greater than the target's
manifest's (or the target's manifest lacks the kind). It fails closed: a persisted file that exists
but cannot be read, does not parse, has no integer `schema` or is over 64 MiB refuses the rollback
(S-5). `install` is compared with the record this
binary holds, so `--rollback` from a newer binary to one that cannot read its `install.json` is
refused (§8.6's accepted case).

**D4. Format-change consent** is asked when a schema changes for a persisted agent file
(`enrollment.json`, `state.json`) that exists on disk, cannot be read, or will be written: once
`enrollment.json` exists every kind counts as present, since an enrolled agent writes `state.json` on
its first start, inside the health window, in the new schema (review installer-core-2, F-1;
`TestConsentWhenEnrolledWithoutStateFile`). A machine never enrolled has none, so a first install,
or one resumed with a newer release, is never asked. `install` is not among them: the old binary runs the whole update and its
rollback and writes `install.json` itself, so its schema cannot block the automatic rollback (review
installer-core-1). Unknown kinds never need consent (they name files this binary never touches).

**D5. Interrupted updates are judged by the `current` link, not the recorded step**: a run killed
after renaming `current` but before saving the step has switched, and the next `install` or
`update` restarts the agent on it and runs the pending health check. [amend] **That resume runs in
the new binary**, `current/lem`, not the old one the ADR runs updates and rollbacks in: once `current` names
V, `~/.local/bin/lem` is V's. It applies the same rules from V's code. An update that never reached
the switch is resumed (dropped) by whichever binary runs next.

**D6. `--rollback`** re-checks `previous`'s manifest, binary and templates against their recorded
hashes, marks the version it leaves `failed` (kept, never a target), and removes the `previous`
link, so a second `--rollback` has no target.

**D7. Flags are the answers in a non-interactive run.** `--restart-terminals` and `uninstall --yes`
answer their questions; `--purge-state` unattended needs `--yes` too; `--allow-downgrade` always
needs an interactive yes (I-08), so it is refused with `--restart-terminals` from inside Lem.

**D8. "Ends N terminals"** says "ends every terminal": counting them needs tmux or a lenient read of
`state.json`'s rows; left for the systemd branch.

**D8a. Known gap: failed versions are never cleaned up.** A version marked `failed` (an automatic
rollback, or the version a `--rollback` leaves) is kept for diagnosis and is never a rollback target,
but nothing deletes it until uninstall: about one version directory per failed update. Intended rule:
after an update to a newer version passes health, delete every failed version older than the new
`previous` (keep at most the newest failed one), with the same computed, recorded, ours-only delete
as the old `previous`.

**D9. `lem status` reports, never acts** (§6.7): it reads `install.json` and compares
`/proc/<status.json pid>/exe` with `current`, without the lock and without running `systemctl`.

## E. Agent changes (§12)

All in: lenient `status.json`; `devstate.ErrNewerSchema` (the schema is peeked before the strict
decode) and `lem agent run` exit status 4; `tlstrust` reads `$XDG_CONFIG_HOME/lem/ca.pem` when
`LEM_CA_FILE` is unset (an unusable `ca.pem` is loud); the enroll hint; `-X main.commit`;
`lem version --keys` and `--formats` (the release build can emit the manifest's `format` lines from
the binary it ships).

**E1. Network file systems** are refused for every directory the installer writes or the agent keeps
state in: HOME, the library, `~/.local/bin`, `$XDG_CONFIG_HOME` with its `systemd/user` and `lem`,
and the state directory (S-9). The test helpers `releasetest` and `installtest` are checked to be no
dependency of `cmd/lem` (`go list -deps`, `TestTestHelpersAreNotInTheBinary`), and the environment
ban also covers `syscall` and `golang.org/x/sys/unix` under any import name.

## F. Deferred to the next branches (TODO)

- **`install.sh`** (§6.2) and R-07. Its staging contract with `lem install` is fixed here:
  `~/.local/lib/lem/.staging-<1..64 letters or digits>/` holding the marker `.lem-staging`,
  `lem-release.txt`, `lem-release.txt.minisig`, the tarball and `lem`; `lem install --release-dir`
  that directory; `lem install` removes it by those names after a successful run, and any other
  marked leftover at the start of a run.
- **`protocol/release-v1-vectors.json`**, shared with `install.sh` (the raw minisign files are in
  `internal/release/testdata/minisign/`).
- **The purpose-built systemd test image, `scripts/installer-test.sh`,
  `lem-installer-test-entry` and the guard** (§11.1, G-1), and every I- and S- test against a real
  `systemd --user` (§11.3, §11.4), with a `lem_testkeys` build. The Go tests here cover their logic
  over fakes; the interfaces (`Systemd`, `Runner`, `Host`) are what the real ones implement.
- **The release pipeline**: `scripts/release-build.sh`, `release-publish.sh`, `release-check.yml`
  (R-08 to R-10), R-11's script half (refuse `lem_testkeys`), R-13's byte comparison of the tarball's
  `units/` with the embedded templates, and `lem-control version` and its tarball (Q7).
- **Fetching releases** (`lem update` without `--from`, `--check` against `releases/latest`).
- **`lem agent run` reporting** a `current` that differs from its own executable (§6.7 "only
  reports"); `lem status` does.

## G. Controls and the tests that fail without them

Each control below was removed (planted defect) and `scripts/go-test.sh` run in the container; the
named test failed; the code was then restored. Three runs: batch A, batch B, and the `ca.pem` one
alone (tlstrust is outside the `-race` step, which stops the script at its first failure).

| Control | Planted defect | Fails |
|---|---|---|
| Signature before parse (R-03) | parse first | `TestSignatureBeforeParse` |
| Legacy `Ed` refused (R-02) | verify `Ed` over the raw message | `TestRealMinisignVectors` |
| Trusted comment (R-02) | unchecked | `TestTrustedCommentNamesTheVersion`, `TestRealMinisignVectors` |
| Global signature (R-01) | unchecked | `TestOneByteChangedIsRefused` |
| Archive allowlist (R-04) | every name allowed | `TestArchiveAllowlist` |
| Links refused (R-04) | links accepted, link target ignored | `TestArchiveAllowlist` |
| 128 MiB (R-04) | no total limit | `TestArchiveSizeLimit` |
| ELF architecture (R-05) | no check | `TestArchiveAllowlist` |
| Copy-while-hashing (R-01) | hash not compared | `TestCopyVerified`, `TestReleaseRefusalsChangeNothing` |
| Only the staged copy is used (R-06) | extract from `--from DIR` | `TestSwapAfterHashUsesTheStagedCopy` |
| Placeholder contexts (R-13) | tokens in comments pass | `TestRender` |
| Nothing below main reads the environment (§11.1) | an `os.Getenv` in the package | `TestNoEnvironmentOrExecBelowMain` |
| Production wiring refuses in tests (§11.1) | guard removed in `productionDeps`; in `execRunner` | `TestProductionWiringRefusesInTests` (both) |
| Exit 4 on a newer `enrollment.json` (§8.3) | exit 1 | `TestAgentRunExits4OnANewerEnrollment` |
| `ca.pem` (§12) | not read | `TestConfigCAFile` |
| Uninstall: computed set (I-04) | delete every recorded path whose hash matches | `TestUninstallDeletesOnlyWhatItComputes` (`~/.ssh/authorized_keys` deleted) |
| Uninstall: only ours (I-04) | hash not compared | `TestUninstallDeletesOnlyWhatItComputes`, `TestUninstallWithACorruptRecordDeletesNothingListed` |
| Uninstall: links only to recorded targets (I-04) | any link removed | `TestUninstallKeepsAForeignLem` |
| No symlinked library followed (I-04) | `O_NOFOLLOW` and the `Lstat` check removed | `TestUninstallRefusesASymlinkedLibrary` |
| Record before write (§6.5, I-02) | record after the write | `TestInterruptedRunsConverge` ("written before it was recorded") |
| Interrupted update judged by the link (I-02) | judged by the recorded step | `TestInterruptedRunsConverge` |
| Rollback re-renders the old units (I-11) | not re-rendered | `TestRollbackOnCrash`, `TestManualRollback` |
| `reset-failed` before the rollback's start (I-11) | removed | `TestRollbackOnCrash` |
| Stop before the floor (I-10) | floor read before the stop | `TestRollbackFloor` |
| Health: pid = MainPID (I-11) | pid unchecked | `TestHealthNeedsConnectedByPID` (stale `connected`) |
| Format-change consent (I-10) | none | `TestFormatChangeConsent` |
| Downgrade refusal (I-08) | none | `TestDowngradeRefused` |
| One run at a time | no flock | `TestConcurrentRunsRefused` |
| A newer `install.json` changes nothing (§6.5) | treated as corrupt | `TestNewerRecordChangesNothing`, `TestRecordSchema` |
| Re-run in a transient unit inside Lem (I-13) | none | `TestInsideLemReRunsInATransientUnit` |
| Network homes refused (I-07) | no check | `TestPreflightRefusals/HOME_on_NFS`, `/state_on_sshfs` |
| Shell and manager environments compared (I-07) | no check | `TestPreflightRefusals/HOME_differs`, `/XDG_STATE_HOME_set` |
| Staging cleanup only by marker or record (§6.7) | any `.staging-*` | `TestStagingLeftovers` |

After review installer-core-1, one more planted-defect run for its fixes, each caught:

| Fix | Planted defect | Fails |
|---|---|---|
| M-1 install continues after the update | return straight after the update | `TestInstallOverAnOlderVersionContinues` |
| S-1 absolute release directory | `cmd/lem` keeps it relative; the installer accepts a relative one | `TestRelativeReleaseDir`, `TestRelativeReleaseDirRefused` |
| S-2 `reset-failed` before the update's restart | removed (the fake models start limits) | `TestUpdateResetsAFailedAgent` |
| S-3 decompressed-stream limit | removed | `TestArchiveStreamLimit` (PAX records alone over the bound) |
| S-4 the pid decides, not `since` | `since` compared with the clock | `TestHealthNeedsConnectedByPID` (a clock step of −10 min) |
| S-5 the floor fails closed | an unreadable file skipped | `TestRollbackFloorRefusesAnUnreadableFile` |
| S-6 `--ca-file` is PEM | any file accepted | `TestCAFile` |
| S-7 recorded directories walked without symlinks | parent opened by path | `TestUninstallFollowsNoSymlinkToRemoveADirectory` |
| S-8 temporary name unlinked, created `O_EXCL` | truncated in place | `TestTemporaryNameIsNeverOpened` |
| S-9 network check on every written directory | HOME and state only | `TestPreflightRefusals/config_on_sshfs` (a NFS `~/.local` is also caught through the state directory) |
| S-9 environment ban | a `unix.Getenv` | `TestNoEnvironmentOrExecBelowMain` |
| S-9 no test helper in the binary | `releasetest` imported by `cmd/lem` | `TestTestHelpersAreNotInTheBinary` |
| No consent without persisted state | consent for every changed kind | `TestNoConsentWithoutPersistedState` |

After review installer-core-2 (F-1): the consent's presence rule, planted back to "the file exists"
alone, fails `TestConsentWhenEnrolledWithoutStateFile` (an enrolled machine without `state.json`,
updated unattended to a release that bumps `state`). The fake agent now writes `state.json` at its
version's schema on start, as the real one does. `TestPreflightRefusals` gained cases with only
`~/.local/lib` and only `~/.local/bin` on a network file system, which the state directory does not
share.
