# ADR-0005 implementation notes: the installer core

What branch `feat/installer-core` (cut from `refactor/platform`) builds of ADR-0005 revision 4, and
where it reads the ADR differently, chooses where the ADR is silent, or defers. The owner's stated
defaults apply throughout: one pinned key, Linux amd64/arm64, manual updates, no default control
plane (revised 2026-11-29: the hosted service is the default, §Q), the `lem` name kept with a preflight warning, network homes refused, format changes only with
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

**A1. The production key set is the one key of the key ceremony of 2026-11-29** (key ID
`7203A5CFE7822481`, `lem-release.pub`; `lem version --keys` prints it). Before the ceremony
`keys_production.go` pinned nothing, so a binary built from such a tree verifies no release and says
so (`ErrNoKeys`, `lem version` prints "none"); a fork without its own key still does. The ceremony
added exactly one entry there and the same key to `install.sh`; `TestProductionBuildPinsNoTestKey`
requires the binary to pin exactly the key of `lem-release.pub`. A test build is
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
`Environment=LEM_TMUX_BIN=@TMUX_BIN@`, `RestartPreventExitStatus=3 4` on the engine; a test that
`lem-tmux.service` never gains `NoNewPrivileges`. `e2e/userd` ignores the new lines.

## D. Updates, health and rollback

**D1. `lem install` over an older installed version is an update** (consent, health check,
rollback) **and then the rest of the install**: the `~/.local/bin/lem` link, `lem-tmux.service`,
enrollment (`--cp`), the engine's start and health check, linger (`--enable-linger`), `--force`, and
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
check: a killed engine's stale `connected` names its own pid. The residual is pid reuse between the old
engine's exit and the new start, which needs the pid space to wrap within seconds. A first install
requires no `connected`. An exit status 3 is reported as revoked and not rolled back. Before an update
restarts the engine it runs `reset-failed` (start limits apply to manual starts): an old engine that
crash-looped into its limit would otherwise make the restart onto the fix fail and roll back to the
broken version (S-2).

**D3. The floor.** Refused when a known kind's schema on disk is greater than the target's
manifest's (or the target's manifest lacks the kind). It fails closed: a persisted file that exists
but cannot be read, does not parse, has no integer `schema` or is over 64 MiB refuses the rollback
(S-5). `install` is compared with the record this
binary holds, so `--rollback` from a newer binary to one that cannot read its `install.json` is
refused (§8.6's accepted case).

**D4. Format-change consent** is asked when a schema changes for a persisted engine file
(`enrollment.json`, `state.json`) that exists on disk, cannot be read, or will be written: once
`enrollment.json` exists every kind counts as present, since an enrolled engine writes `state.json` on
its first start, inside the health window, in the new schema (review installer-core-2, F-1;
`TestConsentWhenEnrolledWithoutStateFile`). A machine never enrolled has none, so a first install,
or one resumed with a newer release, is never asked. `install` is not among them: the old binary runs the whole update and its
rollback and writes `install.json` itself, so its schema cannot block the automatic rollback (review
installer-core-1). Unknown kinds never need consent (they name files this binary never touches).

**D5. Interrupted updates are judged by the `current` link, not the recorded step**: a run killed
after renaming `current` but before saving the step has switched, and the next `install` or
`update` restarts the engine on it and runs the pending health check. [amend] **That resume runs in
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

## E. Engine changes (§12)

All in: lenient `status.json`; `devstate.ErrNewerSchema` (the schema is peeked before the strict
decode) and `lem engine run` exit status 4; `tlstrust` reads `$XDG_CONFIG_HOME/lem/ca.pem` when
`LEM_CA_FILE` is unset (an unusable `ca.pem` is loud); the enroll hint; `-X main.commit`;
`lem version --keys` and `--formats` (the release build can emit the manifest's `format` lines from
the binary it ships).

**E1. Network file systems** are refused for every directory the installer writes or the engine keeps
state in: HOME, the library, `~/.local/bin`, `$XDG_CONFIG_HOME` with its `systemd/user` and `lem`,
and the state directory (S-9). The test helpers `releasetest` and `installtest` are checked to be no
dependency of `cmd/lem` (`go list -deps`, `TestTestHelpersAreNotInTheBinary`), and the environment
ban also covers `syscall` and `golang.org/x/sys/unix` under any import name.

## F. Deferred to the next branches (TODO)

*Status after `feat/installer-release` (§H to §M below): `install.sh` and R-07, the systemd
image, `scripts/installer-test.sh`, the entry point and its guard, the release pipeline (R-08 to
R-11's script half, R-13), and `lem-control version` and its tarball are built. Still open: the
shared vectors file, the `lem engine run` report, and the rest of §M (fetching releases: §N).*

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
- **`lem engine run` reporting** a `current` that differs from its own executable (§6.7 "only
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
| Exit 4 on a newer `enrollment.json` (§8.3) | exit 1 | `TestEngineRunExits4OnANewerEnrollment` |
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
| S-2 `reset-failed` before the update's restart | removed (the fake models start limits) | `TestUpdateResetsAFailedEngine` |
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
updated unattended to a release that bumps `state`). The fake engine now writes `state.json` at its
version's schema on start, as the real one does. `TestPreflightRefusals` gained cases with only
`~/.local/lib` and only `~/.local/bin` on a network file system, which the state directory does not
share.

---

# Branch `feat/installer-release`: the bootstrap, the real-systemd tests, the release pipeline

Cut from `refactor/platform` at `9594322`, after the installer core. It builds what ADR-0005 still
needed before a v0.1.0 could be cut, short of the key itself (§M), and records the owner's answers
of 2026-11-28 in ADR-0005 §15 (revision 5).

| Path | What |
|---|---|
| `install.sh` | The bootstrap (§6.2): POSIX sh, verify with the pinned key, hand over to `lem install --release-dir` |
| `internal/release/publish.go` | `Manifest.Encode`, `LicenseName` (frozen), `VerifyDetached`, `InstallScriptKey`, the two trusted comments |
| `internal/release/cmd/lem-release` | The pipeline's tool: `licenses`, `manifest`, `verify` (the gate), `key-id`. Never shipped |
| `scripts/release/package.sh`, `compare.sh` | Builds every asset of one commit inside the pinned image; R-08's comparison |
| `docker/release.Dockerfile` | The pinned builder: `git archive`, `go mod vendor`, the dashboard, then `package.sh` with `--network=none` |
| `scripts/release-build.sh`, `scripts/release-publish.sh` | Ceremony steps 2 and 4 (§5.4); `docker/release-verify.Dockerfile` is step 4's gate |
| `.github/workflows/release-check.yml`, `release-verify.yml` | Step 1's read-only rebuild (hashes only) and R-10 after publication |
| `scripts/release-test.sh`, `scripts/test/release-test.sh`, `docker/release-test.Dockerfile` | The pipeline's tests (48 checks) |
| `scripts/installer-test.sh`, `docker/installer-test.Dockerfile`, `e2e/installer/` | The real-systemd harness: image, entry point and guard, cases, test releases, fixtures |
| `.github/workflows/installer.yml` | Both harnesses in CI, one job per distribution |
| `cmd/lem-control/version.go` | `lem-control version` (imported `main.go`: ledger entry) |
| `docs/release/README.md` | The key ceremony, the release ceremony, what users run, lem.gg |

## H. `install.sh`

**H1. Two verifiers.** OpenSSL ≥ 3.0 is the default (§5.3): the pinned key is wrapped as DER
SubjectPublicKeyInfo (`302a300506032b6570032100 || key`) and converted with `openssl pkey`, the
manifest hashed with `openssl dgst -blake2b512 -binary`, both signatures checked with
`openssl pkeyutl -verify -pubin -rawin`. Without a usable OpenSSL 3 (older, LibreSSL, FIPS without
BLAKE2b) `minisign -V -P` is used when installed (Q9's manual path; `LEM_VERIFIER` forces one).
Either way the script itself checks the algorithm (`ED` only; `Ed` named as legacy) and the key ID
before any signature check, so "another key" and "legacy" are reported as such.

**H2. What it checks that the ADR leaves implicit.** The signature file is exactly four LF lines with
canonical-length base64 (100 and 88 characters); the manifest's `version` must match `--version` /
`LEM_VERSION` when given (a `latest` redirect cannot substitute another signed release for the one
asked for); the selected `file` line's hash is 64 lower-case hex and its size at most 128 MiB;
`lem` must be a regular file after extraction (`tar -x … lem`, the one member). The trusted comment
is not checked in the shell (ADR §5.2); its global signature is.

**H3. [amend] A user-manager precheck before any download.** `lem install`'s preflight refuses a
machine without `systemctl --user`, but only after `install.sh` has downloaded and staged a release,
which then stays in `~/.local/lib/lem/.staging-*` (no lock is taken before preflight, so
`lem install` cannot clean it there). `install.sh` therefore runs `systemctl --user
is-system-running` first and stops, writing nothing, on no answer, `offline` or `unknown`. It is a
hint, not a control: `lem install` checks again.

**H4. The directories it makes are recorded.** `install.sh` makes `~/.local`, `~/.local/lib` and the
library when missing and lists exactly those it made, one per line, in the staging marker
`.lem-staging` (still written first). `lem install`, when `--release-dir` is a marked staging
directory directly in the library, records as made by the installer only marker lines that are one
of those three paths (`adoptBootstrapDirs`); any other line is ignored. Without this, a first
install through `install.sh` left `~/.local/lib/lem` and `~/.local/lib` behind after uninstall,
since they existed before `lem install` ran (B3). As in B2, `~/.local` and `~/.local/lib` may be
symlinks the user made; only a symlinked library is refused.

**H5. Downloads.** curl with `--proto =https --proto-redir =https --tlsv1.2 --max-filesize`, or
wget with `--https-only`; every file's size is checked after the download (wget cannot bound it
while it downloads). `LEM_DOWNLOAD_URL` names a mirror directory and must be `https://`. Without it:
`releases/latest/download/`, or `releases/download/vX.Y.Z/` for `--version`.

**H6. Hand-over.** Without a terminal on stdin (`curl | sh`), `lem install` gets `</dev/null`, so
nothing it starts can read the rest of the piped script, and it runs non-interactively (§6.2). On its
failure the script exits with its status and says the verified release stays staged until the next
`lem install`; it never deletes after the hand-over.

**H7. The pinned key line** is exactly `<tab>release_key='<base64>'`, once (`InstallScriptKey`).
Empty before the key ceremony (the script then refuses to run); since 2026-11-29 it pins
`7203A5CFE7822481`. `TestInstallScriptPinsTheProductionKey` requires it to be the production key set's
one key, and `package.sh` refuses a build whose `install.sh` pins another key than the binary. Test
releases and test trees replace the pinned key with `scripts/release/pin-key.sh`, which replaces
whatever single key the line pins and refuses a file with no such line or more than one;
`package.sh` honours `LEM_TEST_INSTALL_KEY` only for a `lem_testkeys` build.

**H8. [amend] The last line is `{ main "$@"; }`, not `main "$@"`.** R-07's test also cuts the
script inside its last line, byte by byte, and found that `main "$@"` cut after `main` runs the whole
script without its arguments (with `--cp` lost, say). Every proper prefix of the brace group is an
unterminated compound command, which the shell refuses to run.

## I. The release pipeline

**I1. Where it runs.** `scripts/release/package.sh` refuses to run outside an image that writes
`/etc/lem-release-builder` and sets `LEM_RELEASE_CONTAINER=1`. The release builder is
`docker/release.Dockerfile`, exported with `--output type=local`: no image is kept. Its context is
only `repo.bundle` (`git bundle create … HEAD`, after `HEAD = SHA` is checked); `git archive` and
`go mod vendor` run inside, as §4.3 asks.

**I2. Built from the source asset.** `package.sh` writes `lem-V-src.tar.gz` first, extracts it afresh
and builds everything from the extraction with `-mod=vendor`, `GOPROXY=off` and `--network=none`, so
the published source is shown to build the published binaries.

**I3. Reproducibility details.** Files are listed explicitly in byte order with no directory entries
(GNU tar `--format=gnu`, so no PAX headers; long licence names use GNU long-name records, which Go's
reader folds into the header), modes normalised to 0644/0755, `--mtime=@EPOCH` with EPOCH the
commit's time, `--owner=0 --group=0 --numeric-owner`, `gzip -n -9`. The manifest's `date` is the
commit's date (UTC), not the build's. The test builds the same commit twice in different
directories and compares every asset (R-08). The real builder (`docker/release.Dockerfile`, with the
dashboard) was run once on this branch at `b36fc17` and produced all six assets.

**I4. Licences.** One file per Go module the binary links (`go list -deps` for both architectures),
named by `release.LicenseName`, frozen with the allowlist (review installer-core-1, A5): lower-case,
`/` to `_`, anything else outside `[a-z0-9._-]` to `-`, never shortened. Each holds every
licence-like file of the module root, concatenated with headers when there are several; `go` is the
toolchain's own. A module with no licence file fails the build.

**I5. The manifest lists** `install.sh`, the source tarball, both engine tarballs and the
control-plane tarball, sorted, with the format lines `lem version --formats` prints from the built
binary of the host architecture. Before writing it, the tool runs the installer's own
`OpenArchive` on each engine tarball (allowlist, ELF architecture) and compares its `units/` with the
source tree's templates byte for byte (R-13).

**I6. The gate (`lem-release verify`).** Before publication, and in R-10: the manifest signed by the
key (prehashed, both signatures, trusted comment `lem-release v2 V`; v1 before v0.1.4), every listed file with its
signed size and hash, both engine tarballs and the source tarball present, `install.sh.minisig` by the
same key with trusted comment `lem install.sh v1 V`, and `install.sh` pinning exactly that key.
`-pinned` uses the production key set and refuses in a test-key build; it refuses a release signed
by any other key (`ErrUnknownKey`, "does not trust") and an unsigned one, and in a tree pinning no
key (before the ceremony, or a fork) everything (`ErrNoKeys`).

**I7. The ceremony scripts' guards** (R-09, R-11): `release-build.sh` refuses a dirty checkout
(untracked files included), `HEAD ≠ SHA`, a short SHA, a tag missing on `origin` or naming another
commit (peeled, so annotated tags work), any `LEM_BUILD_TAGS` or `-tags` in `GOFLAGS`, and (without
`--ci`) a tree whose `install.sh` pins no key. `release-publish.sh` checks the remote tag before the
gate and again between the upload and the publish; the draft is never published if it moved.
`--not-latest` sets `make_latest=false`. `LEM_RELEASE_GUARDS_ONLY` and `LEM_RELEASE_VERIFY` exist
for the tests only (the first only makes the build do less; the second replaces the container gate
with the same tool built in the test image).

**I8. Control plane (Q7).** `lem-control_V_linux_amd64.tar.gz`: the binary, `share/dashboard/`
(vite build), `share/runtime/` (`internal/control/web` without its tests), the Go licences,
`LICENSE`, `THIRD_PARTY_NOTICES.md`, `SOURCE`, under one top directory. It is not under the engine
allowlist. Its hash is compared with CI's only informationally (§13).

## J. The real-systemd harness

**J1. Docker, not Podman.** The repository's harnesses are Docker-only. The container runs
systemd as PID 1 (`/sbin/init`) with `--cgroupns=private`, its own tmpfs `/run` and `/run/lock`, a
`noexec` tmpfs `/tmp` (R-07's last clause), `--network none`, and nothing else: no `--privileged`, no
added capability, no bind mount, no volume. **[amend]** §11.5 names Debian 12, Ubuntu 24.04 and
Fedora; this harness runs the floor instead (Debian 12, Ubuntu 22.04, AlmaLinux 9 as the RHEL 9
family), all pinned by digest. The lifecycle container also gets `--security-opt
writable-cgroups=true`: without `CAP_SYS_ADMIN` Docker mounts cgroup2 read-only, and systemd as
PID 1 then dies with "Failed to create /init.scope control group: Read-only file system" (the first
GitHub run, PR #116). The option mounts the container's own, private cgroup namespace read-write
and adds no capability. Before the lifecycle phase the launcher probes that mount and fails
closed, with Docker's version, cgroup driver and version, and the host's cgroup file system, if it
is not cgroup2 read-write or Docker refuses the option.

**J2. The guard** (`lem-installer-test-entry`, §11.1). It refuses unless it is root, the root-owned
mode-0644 marker `/etc/lem-installer-test` exists, PID 1 is systemd, `CAP_SYS_ADMIN` is not in the
bounding set (a privileged container or a host has it), and no component of the home it will
create is a mount point. Only then it creates the throwaway user `lemt<random>`. §11.1's CI-VM mode
(the marker with `boot_id` and `GITHUB_RUN_ID`) is not built: CI runs the same container, so the VM
mode is not needed. G-1 is run by `scripts/installer-test.sh` before the cases.

**J3. Sessions.** A systemd service holding `su -l <user> -c 'exec sleep infinity'` keeps one logind
session (pam_systemd) open, as a logged-in user's would, so the user manager runs between commands
and linger is not needed; every installer command then runs in its own `su -l` session, with stdin
`/dev/null`.

**J4. An enrolled machine without a control plane.** `lem-installer-fixture enroll` writes what
`lem enroll` leaves (a device key and a valid `enrollment.json`) naming
`https://cp.lem-installer-test.invalid`. The engine then retries forever and stays active, which is
what the health check of a machine that was not connected requires (§8.4). The `connected` half of
the health check (I-11's "never connects"), enrollment itself (I-06) and `--ca-file` (I-14) need the
control plane of `e2e/compose.yaml` and are not in this harness (§M).

**J5. Test releases** are made in the image's builder stage by the real `package.sh` as
`lem_testkeys` builds (test key A only, in the binary and in `install.sh`), signed by real minisign
with test key A: 0.1.0, 0.2.0, 0.3.0 (its engine unit changed: I-09), 0.4.0 whose `lem` is
`e2e/installer/fakelem` exiting 1 (I-11), and 0.5.0 declaring `format state 2` whose `lem` writes
`state.json` in schema 2 and exits 1 (I-10); and the hostile downloads of the bootstrap cases. They
are served by `lem-installer-fixture serve` over HTTPS on 127.0.0.1:8443 with a test CA trusted
system-wide.

**J6. What the cases cover** (`e2e/installer/cases.sh`): bootstrap (R-01, R-02, R-03, R-05, R-07,
preconditions, the wget and minisign paths), then on one machine in order: fresh install through
`install.sh` (units, links, engine healthy, NoNewPrivs, nothing outside HOME: I-01), re-install
(I-03, a user-edited unit kept), `--enable-linger` (I-05), `install.sh` over the older version
(D1), `lem update` with a changed unit (I-09), `--rollback`, a crash-looping release rolled back
(I-11), downgrade refused (I-08), format-change consent refused unattended and the floor refusing
the rollback after `--accept-format-change`, with the failed version current and its start limit
reached (I-10, S-05), a shell in Lem's tmux surviving everything (I-12), and uninstall: canaries
kept, nothing of Lem left, linger disabled as Lem had enabled it, nothing outside HOME changed over
the whole run (I-04, I-05, I-01).

## K. Owner decisions built in (2026-11-28)

Linux only; no auto-update (nothing fetches on its own: `lem update`, typed by the user, fetches
and verifies the release, §N); the `lem` name kept with the preflight warning; the
control-plane tarball shipped; `install.sh` and the key also served from lem.gg, with the deploy
design in `docs/release/README.md` §4 and what it protects in ADR-0005 §15 (Q3); defaults elsewhere.

## L. Controls and the tests that fail without them (this branch)

Every defect was planted inside a container (never in the worktree): Go controls in the go-test
image, then `go test -run <test>`; pipeline controls in the release-test image, then the whole
`scripts/test/release-test.sh`; `install.sh` controls in its test copy in the installer image, then
`cases.sh bootstrap` **without systemd** (a stub `systemctl` that answers `--user
is-system-running`, since systemd could not boot on this machine, §M 2). Each named test or check
failed; nothing was restored, because nothing outside the container changed.

| Control | Planted defect | Fails |
|---|---|---|
| install.sh's directories adopted (H4) | adoption off | `TestUninstallRemovesTheDirectoriesInstallShMade` (`~/.local/lib/lem` left) |
| ... only the library chain | any marker line adopted | the same (the user's `~/.config` removed) |
| Frozen licence names (I4) | no lower-casing | `TestLicenseNameIsFrozen` |
| Encode writes only what parses (I5) | the parse-back skipped | `TestManifestEncode` |
| Gate: signed hashes (I6) | hashes not compared | `TestVerifyRefusesWhatMustNotBePublished` |
| Gate: install.sh signed | its signature and comment unchecked | the same |
| Gate: install.sh pins the signing key | not compared | the same ("another key", "no key" accepted) |
| R-13 before signing | units not compared | `TestManifestChecksTheTarballs` |
| Archive check before signing | `OpenArchive` refusal ignored | the same (amd64 `lem` in the arm64 tarball) |
| install.sh = production key set (H7) | test key A in install.sh | `TestInstallScriptPinsTheProductionKey` |
| Detached signature: pinned key only | unknown key accepted | `TestVerifyDetached` |
| R-09 dirty checkout | check removed | release-test "R-09: a dirty checkout" |
| R-09 HEAD = SHA | removed | "R-09: HEAD is not SHA" |
| R-09 remote tag (build) | removed | "R-09: the remote tag names another commit" |
| R-11 no build tags | removed | "R-11: LEM_BUILD_TAGS=lem_testkeys" |
| No release from a tree pinning no key | removed | "the ceremony first: a tree pinning no key" |
| R-09 remote tag before publish | removed | "publish: R-09: the tag moved on origin since the build" |
| R-09 remote tag after upload | removed | "publish: R-09: the tag moved between upload and publish" |
| Publication gate | replaced by `ls` | "publish: signed by another key" |
| package.sh: one key in both | removed | "package.sh refuses install.sh pinning another key than the binary" |
| package.sh: no test key in a production build | the `lem_testkeys` check for `LEM_TEST_INSTALL_KEY` removed | "package.sh refuses LEM_TEST_INSTALL_KEY for a production build" (the one-key check above still refuses it: "install.sh pins key 2D44DC0FC8A4922B, the binary pins 7203A5CFE7822481") |
| pin-key.sh: exactly one pinned-key line | count check removed | "pin-key.sh refuses an install.sh with two pinned-key lines" and "... with no pinned-key line" (its result check still refuses) |
| pin-key.sh: exactly one key set | count check removed | "pin-key.sh refuses a keys_production.go with two key sets" |
| `-pinned`: the production key only | `-pinned` trusts the key the release's own `install.sh` pins | "gate: -pinned (the production key 7203A5CFE7822481) refuses a release signed by a throwaway key"; `TestVerifyRefusesWhatMustNotBePublished` |
| The binary pins `lem-release.pub`'s key | `lem-release.pub` holds test key A | `TestProductionBuildPinsNoTestKey` |
| R-08 comparison | always equal | "R-08: the comparison catches a changed input" |
| R-08 fixed tar mtime | `--mtime` dropped | "R-08: A and B are identical, asset for asset" |
| package.sh only in the builder image | guard removed | "package.sh refuses to run without the builder image's marker" |
| install.sh: tarball SHA-256 (R-01) | not compared | "install.sh: a tarball with one byte changed (R-01)" |
| install.sh: pinned key ID (R-02) | not compared | "... a manifest signed by another key (R-02)" |
| install.sh: manifest signature (R-03) | pkeyutl result ignored | "... a truncated manifest (R-03)" |
| install.sh: legacy `Ed` refused (R-02) | accepted | "... a legacy Ed signature (R-02)" |
| install.sh: global signature | result ignored | "... a trusted comment changed (global signature)" |
| install.sh: exact tarball selection (R-05) | any `lem_` line | "... no tarball for this architecture (R-05)" |
| install.sh: the version asked for | not compared | "... another version than asked for" |
| install.sh: https only | any scheme | "... an http:// mirror" |
| install.sh: cleanup on failure | cleanup a no-op | every hostile case ("nothing left in HOME") |
| install.sh: body of main (R-07) | `main() {` removed | "install.sh truncated at each of its … line boundaries …" |
| install.sh: brace-group call (H8) | bare `main "$@"` | the same (a prefix of the last line ran) |
| install.sh: not as root | removed | "install.sh: as root: refused" |
| install.sh: OpenSSL ≥ 3.0 | any version | "... no OpenSSL 3 and no minisign" |
| install.sh: BLAKE2b (FIPS) | not probed | "... OpenSSL in FIPS mode (no BLAKE2b)" |

**Not yet planted** (they need systemd to boot): the guard (G-1), staging under HOME with `/tmp`
noexec (R-07's last clause), and every lifecycle case of §J6. Their logic in the installer is the
installer core's and was planted over fakes on that branch (§G).

## M. What remains before v0.1.0

1. ~~**The key ceremony**~~ **Done on 2026-11-29** (`docs/release/README.md` §1): `K`, key ID
   `7203A5CFE7822481`, generated with a password, the public key committed in `lem-release.pub`,
   `keys_production.go`, `install.sh` and the README in one change (branch `release/key-ceremony`).
   The same `lem-release.pub` in the homepage repository is a separate change (runbook §1 step 4).
2. **The lifecycle half of the real-systemd harness green on all three distributions**, locally or
   in `installer.yml`, and its planted-defect runs (G-1 in lifecycle mode, staging with `/tmp`
   noexec, every case of §J6). On this branch's machine systemd cannot boot: "Failed to create
   control group inotify object: Too many open files", because the host's
   `fs.inotify.max_user_instances` (128, for root) is exhausted by unrelated workloads; it was still
   128 when review 1's fixes were made. The bootstrap half runs everywhere (§N, M-2) and is green.
3. **The cases this harness does not reach**: I-02 (killed after each step: needs a test-build
   hook), I-06 and I-14 and the `connected` half of I-11 (need the `e2e/compose.yaml` control plane
   and fake issuer), I-13 (inside a Lem terminal), I-15 (a v0.1.0 test-key build updating to a later
   "next" release), I-05's denying polkit policy, S-01 (a tmux path with a space), S-02, S-03, S-04's
   setuid half, S-06, S-07 (boot ordering, linger across a container restart, `terminate-user`).
4. **`protocol/release-v1-vectors.json`**, shared by Go, `aead.dev/minisign` and `install.sh` (§11.2).
5. **R-10's immutability check** (re-uploading an asset is refused); `release-verify.yml` now runs
   the shipped `install.sh` (§N, S-8), but has never run (no release exists).
6. **Licences of the dashboard's npm dependencies** in the control-plane tarball (Q13 keeps only the
   lockfile in the source asset).
7. **GitHub settings**, by the owner: immutable releases, the `v*` tag ruleset, the branch ruleset.
8. **The homepage deploy** of `docs/release/README.md` §4, and the owner's decision whether it and
   its key copy are out of the GitHub account's reach (ADR-0005 §15, Q3: open).
9. **One local VM run** (a real reboot and SSH login, §11.5), and the README's install section.
10. Smaller: `lem engine run` reporting a `current` other than its own executable (§6.7); failed
    versions never cleaned up (D8a); ADR-0002 §6's `lem-agent enroll` wording (§12); a run of
    `lem update` against the real GitHub release URLs (the fetcher is tested against a local TLS
    server only).

## N. Review installer-release-1: what changed

Merged trunk `afd1c82` first (the sign-up allowlist; no conflict, both ledger sections kept).

- **M-2, a bootstrap-only mode.** `scripts/installer-test.sh --bootstrap-only` runs `cases.sh
  bootstrap` with PID 1 the image's `lem-installer-test-init`, not systemd. The entry point
  (`--bootstrap-only`) keeps the marker, `CAP_SYS_ADMIN` and mount checks and requires exactly that
  init as PID 1, which no host runs; only then it puts a stub `systemctl` (answering
  `--user is-system-running` and nothing else) first on PATH and starts the release server. G-1
  runs in both modes, each refusing the other mode's PID 1. `installer.yml` runs it as a step of its
  own before the lifecycle step.
- **S-1.** Every download goes through `head -c MAX+1` while it runs, then the size check. Tested
  with an endless body of unannounced size (no Content-Length) for curl and wget; the fixture
  server logs how much it sent, and the case requires the client to have stopped early (about 2 MB
  and 0.3 MB of the 256 MiB on offer).
- **S-2.** wget's own log is searched for a `Location: http:` it followed, and the download is
  refused; curl refuses such a redirect itself (`--proto-redir`). Tested with a redirect to the
  same file over plain HTTP, curl and wget.
- **S-3.** The `pkeyutl` verdict needs status 0 and exactly `Signature Verified Successfully`.
  Tested with an `openssl` stub whose `pkeyutl` exits 0 silently; recorded in ADR-0005 §6.2.
- **S-4.** `LEM_RELEASE_VERIFY` is honoured only with the release-test image's marker
  `/etc/lem-release-test` and `LEM_RELEASE_TEST_CONTAINER=1`; anywhere else its presence refuses.
- **S-5.** `release-publish.sh` refuses when a release of the tag exists, naming the command that
  removes a leftover draft; a failure after its own draft exists removes the draft again (while it
  is still a draft); it copies the files once into a private directory, checks each against
  `SHA256SUMS`, runs the gate on that copy, and uploads that copy.
- **S-6.** `lem-release verify` opens each engine tarball (every architecture) with the installer's
  archive check and requires its `lem` to hold each verifying key's literal and not test key A's.
  Release-test signs a real `lem_testkeys` release with test key A and the gate refuses it; it also
  builds a "ceremony" tree (the throwaway key in `keys_production.go` and `install.sh`) for the
  good path. R-10 inherits the check through `verify -pinned`.
- **S-7.** `release_compare` takes the two directories (SHA256SUMS and the manifest): the
  control-plane tarball, and then the manifest's `lem-control` line only, may differ (reported);
  anything else in the manifest is strict. `release-build.sh` requires `--ci-hashes DIR` without
  `--ci` and records `R-08-COMPARED`; `release-publish.sh` refuses without a record matching
  `SHA256SUMS`. What R-08 proves is stated in `release-build.sh` and the runbook.
- **S-8.** `persist-credentials: false` in `installer.yml`. `scripts/installer-test.sh --shipped
  DIR` runs a downloaded release's own `install.sh` in bootstrap mode, through verification and
  hand-over, and checks the staged `lem` is no test build and pins the key `install.sh` pinned;
  `release-verify.yml` runs it. Exercised with a test release: everything passes except, as it
  must, "no test build".
- **lem update fetches** (`internal/install/fetch.go`, §8.1), because the v0.1.0 binary performs
  every later update. Without `--from` it downloads the manifest and signature (each bounded while
  it downloads), verifies them with its pinned keys, and only then the one tarball the manifest
  names for this architecture, bounded by its signed size, into a fresh marked staging directory
  in the library; the update then runs from there as with `--from` (verified again, copied while
  hashed), and the directory is removed by its fixed names whatever happens. https only, redirects
  too (at most five), TLS required on every response. `--check` fetches the manifest and signature
  only. `--version vX.Y.Z` fetches that release; `LEM_DOWNLOAD_URL` names an https mirror, as for
  `install.sh`. The HTTP client is built in `cmd/lem` (system roots, the environment's proxy,
  timeouts). `--restart-terminals` typed inside Lem re-runs in the transient unit without a
  download of its own, which fetches again.

Planted defects for these, each caught by its named test (in containers; nothing restored, since
nothing outside the container changed):

| Control | Planted defect | Fails |
|---|---|---|
| install.sh: download bound (S-1) | `head -c` replaced by `cat` | bootstrap "an endless manifest … (curl, S-1)" (the client read the whole 256 MiB) |
| install.sh: wget redirect (S-2) | the `Location: http:` check removed | "a redirect to http:// (wget, S-2)" |
| install.sh: pkeyutl verdict (S-3) | the success line not required | "an openssl pkeyutl that exits 0 without saying so (S-3)" |
| the 14 install.sh controls of §L | as in §L | the same named cases, now through `--bootstrap-only` (17 of 17 caught) |
| LEM_RELEASE_VERIFY only in the test image (S-4) | the refusal removed | release-test "LEM_RELEASE_VERIFY outside the release-test image (S-4)" |
| no existing release (S-5) | not checked | "a draft of this tag exists already (S-5)" |
| draft removed on failure (S-5) | not removed | "the upload failed (S-5)" |
| upload the verified copy (S-5) | upload from the original directory | "a verified release: draft, upload exactly the verified copy" |
| copy matches SHA256SUMS | not checked | "a file altered after the R-08 comparison" |
| R-08 record required (S-7) | not checked | "no R-08 record (S-7)" |
| `--ci-hashes` required (S-7) | optional | "R-08: a release build without CI's hashes (S-7)" |
| manifest strict beyond lem-control (S-7) | any manifest difference passes | "a manifest differing beyond the lem-control line is a mismatch" |
| gate: what lem pins (S-6) | not checked; test key allowed; arm64 not checked | `TestVerifyRefusesWhatMustNotBePublished` (each) |
| fetch: https base | any scheme | `TestFetchHTTPSOnly` |
| fetch: https redirects | http followed | `TestFetchRefusals/a_redirect_to_http://` |
| fetch: bounded | no `LimitReader` | `TestFetchRefusals/an_endless_manifest…` |
| fetch: verify before the tarball | tarball fetched first | `TestFetchRefusals/signed_by_another_key` (and two more) |
| fetch: cleanup | none on failure | `TestFetchRefusals` (staging left) |
| fetch: the version asked for | not compared | `TestFetchRefusals/another_version_than_asked_for` |
| `--check` fetches no tarball | the tarball fetched | `TestUpdateCheckFetchesTheManifestOnly` |

## O. Review installer-release-2

- **F-1.** A fetched `lem update` runs preflight and takes the lock first, then fetches inside the
  session: root, a network home or a run already holding the lock is refused before any request,
  and no other run's `cleanStaging` can remove a staging directory that is still downloading.
  `TestFetchAfterPreflightAndTheLock` (lock held, root, HOME on NFS: refused, no request, nothing
  left).
- **F-2.** `--version` is parsed with `release.ParseVersion` before it goes into a URL;
  `TestFetchVersionIsParsed` (`../../x`, `v0.2.0/../../x`, `0.2`, a query, a leading zero: refused
  with no request, with and without a mirror).
- **F-3.** install.sh uses wget only if `wget --version` says GNU Wget 1.x, whose log the S-2
  redirect check reads; any other wget (wget2 is `/usr/bin/wget` on current Fedora; busybox) is
  refused, naming curl. Bootstrap case "a wget that is not GNU Wget 1.x (wget2, F-3)", with a stub
  `wget` that reports wget2 and otherwise runs the real one.

| Control | Planted defect | Fails |
|---|---|---|
| fetch after preflight and the lock (F-1) | the fetch moved before preflight again | `TestFetchAfterPreflightAndTheLock` (each case) |
| version parsed (F-2) | the version put into the URL unparsed | `TestFetchVersionIsParsed` |
| GNU Wget 1.x only (F-3) | the version check removed | bootstrap "a wget that is not GNU Wget 1.x (wget2, F-3)" |

### The key-rotation gap (not built; the pipeline is not shipped)

ADR §5.5 and R-12 need a release signed by `K` whose binary trusts `K'`. The pipeline cannot
publish one today:

- `package.sh` requires `install.sh`'s one key to equal the binary's whole pinned set;
- `verify -pinned` checks the manifest with the tree's set (the new one), but the manifest of that
  release is signed by the old key;
- `checkPins` requires every key of the verifying set in the binary, and `install.sh` pins one key.

The likely shape is two releases, and the changes they need:

1. **Release N**, signed by `K`: the binary pins `{K, K'}` (both literals in
   `keys_production.go`), `install.sh` still pins `K`. Needed: `package.sh` accepts a binary set
   that *contains* `install.sh`'s key (not only equals it), when the release's signing key is
   declared; `release-publish.sh` / `verify` take the signing key explicitly (`-pinned` would
   verify with `{K, K'}` and accept a manifest signed by either, so the gate must also require
   the signature to be `K`'s for release N); `checkPins` requires `K` and `K'`. Installed engines
   on `{K}` update to N (signed by `K`), after which they trust both.
2. **Release N+1**, signed by `K'`: the binary pins `{K'}` (or still `{K, K'}` for a transition),
   `install.sh` pins `K'`, `lem-release.pub` and the README name `K'`, and the homepage's copy
   changes by its own reviewed commit. Engines that skipped N cannot update to N+1 and need N first
   (the release notes must say so), or reinstall with a new `install.sh` checked out of band.

Before a rotation is ever needed: write that procedure into `docs/release/README.md`, make the
three pipeline changes above, and add R-12 as a release-test case (a binary on `{K1}` accepting a
`K1`-signed release pinning `{K1, K3}`, then a `K3`-signed one).

## P. The lifecycle harness on GitHub's runners: what the first runs found

The lifecycle phase boots only on GitHub's hosted runners (this machine's root inotify limit is
128), so each finding below came from a run there (PR #116).

| Run | Finding | Harness or product | Fix |
|---|---|---|---|
| 46255138104 | systemd as PID 1: "Failed to create /init.scope control group: Read-only file system" | harness | `--security-opt writable-cgroups=true` for the lifecycle container (§J1); a probe fails closed with diagnostics otherwise |
| 46256782392 | Debian: the harness could not read the engine's `/proc/PID/exe` (root without `CAP_SYS_PTRACE`) | harness | read as the user (`runuser`) |
| 46256782392 | AlmaLinux: no logind session: `pam_systemd.so` missing | harness (minimal image) | install `systemd-pam` |
| 46257857425 | AlmaLinux: still no session: the `almalinux:9` image masks `systemd-logind.service` | harness (container image) | unmask it in the image |
| 46257857425 | **Ubuntu 22.04: after `lem install`'s `systemd-analyze --user verify`, every `systemctl --user` fails "Failed to connect to bus"** | **product** | below |
| 46257857425 | Debian: S-05 expected `Result=start-limit-hit`; systemd 252 reports an automatic restart that hits the limit as `Result=exit-code` ("Start request repeated too quickly") | harness (the expectation) | check the outcome: failed, and no further restart for 6 s. **[amend]** S-05's "`Result=start-limit-hit`" |
| 46257857425 | the first failure's diagnostics: `diag` was called before it was defined | harness | defined before the cases |
| 46260845884 (plants) | `health-always` caught, but under the case's other name ("an update to a release that exits at once fails"), not the one the plant names | harness (case naming) | one case name for both ways the crash case fails |
| 46260845884 (plants) | **`reset-failed` not caught: the suite passed with it removed.** The health check waited out its 60 s timeout on a unit already `failed` at its start limit, so the rollback's start came after `StartLimitIntervalSec=60` had expired and systemd let it through | **product** (the health check) | below; and `installer-plant.sh` no longer exits silently when a run has no FAIL line |

**The health check now fails at once on a failed unit.** With `Restart=on-failure`, a crashing
engine is `activating (auto-restart)` between attempts and `failed` only when no restart is coming
(its start limit, or an exit status in `RestartPreventExitStatus`). Waiting out 60 s then gained
nothing, delayed every rollback by a minute, and let the rollback's start escape the start limit by
accident, which hid whether `reset-failed` works. `health` now returns `ErrUnhealthy` as soon as
`ActiveState=failed`; a crash-looping release is rolled back after about 10 s, inside the window.
`TestHealthFailsAtOnceWhenTheEngineFailed` (planted: without the case the update takes the full
60 s); the lifecycle case also checks that the crash rollback finishes in under 50 s.

**`reset-failed` on real systemd: where it matters, and where it does not** (plant run
46263101947: with the rollback's `reset-failed` removed the suite still passed, 65/0, on all three).
A `daemon-reload` rebuilds every unit: `manager_reload` serializes, clears all units, enumerates
them from disk and deserializes (`src/core/manager.c`), and the unit serialization does not carry
the start rate limit (`src/core/unit-serialize.c`, v252.39; the same in v249). The reload keeps a
unit `failed` but gives it fresh start-limit counters. And `systemctl --user enable` always
reloads the manager unless `--no-reload` (`src/systemctl/systemctl-enable.c`, v249.11). So:

| Call | Preceded by a reload | On systemd 249/252 |
|---|---|---|
| the update's restart (S-2) | yes, the update's `daemon-reload` | redundant |
| the rollback's start (I-11) | yes, the rollback's `daemon-reload` | redundant |
| `lem install`'s start of a stopped engine | yes, `enable --now` reloads | redundant |
| **the start after a refused floor (§8.3, I-10)** | **no** (stop, floor, start) | **needed**: the failed version hit its limit seconds earlier |

The three redundant calls stay, as defence in depth: they cost nothing, clear the `failed` state
explicitly, and do not rely on a reload's side effect that a later systemd could change (by
serializing the limit). They are covered by the unit tests over the fake, which models start limits
without reloads (`TestUpdateResetsAFailedEngine`, `TestRollbackOnCrash`), and not by the lifecycle
suite, which cannot show them on these systemd versions. The lifecycle plant `reset-failed` now
removes the floor path's call; the case "the failed 0.5.0 was started again after the refusal
(reset-failed, I-10)" requires the update's output not to say "starting it again failed". The
lifecycle suite also gained S-2's scenario for `lem install` (an engine crash-looped into its limit
before the user re-runs `lem install` recovers); it tests the recovery, not `reset-failed`, for
the reason above.

**The product bug, systemd 249.** systemd 249's `systemd-analyze --user verify` runs a test
manager that sets up its private bus unconditionally (`bus_init_private`, `src/core/dbus.c` at
v249.11): it unlinks and rebinds `$XDG_RUNTIME_DIR/systemd/private`, then exits. Run against the
real runtime directory, as the installer's render-then-verify step (§8.6) did, it replaces the
running user manager's private socket with a dead one; `systemctl --user` then falls back to the
session bus, absent without `dbus-user-session`, and fails. On a real Ubuntu 22.04 host that is
every `lem install` and `lem update`, and the user's own `systemctl --user` until the next login.
Shown in the installer images without booting systemd (Ubuntu 22.04: the socket replaced; Debian
12: left alone; AlmaLinux 9's 252 binds one in an empty directory but left an existing one alone).
**Fix:** `Systemd.Verify` takes a runtime directory; the installer creates `render/runtime/`
(0700) in its staging directory and runs `env XDG_RUNTIME_DIR=<that> systemd-analyze --user
verify …`, then removes by name what the verifier leaves there (`systemd/private` if a socket,
`systemd/`, the directory), as staging cleanup also does for a run killed mid-verify.
`TestVerifyNeverTouchesTheUserManagersSocket` (the fake verifier does what 249 does; the user
manager's socket inode must be unchanged after an install and an update) and
`TestVerifyRuntimeLeftoverIsRemoved`.

## Q. The hosted service as the default control plane (owner decision, 2026-11-29)

Q6 is revised (ADR-0005 §15): without `--cp`, an unenrolled machine is enrolled to the hosted
service.

- **One constant**, `DefaultCPOrigin = "https://app.lem.gg"` in `internal/engine/enroll/enroll.go`.
  `lem enroll` uses it when `--cp` is absent; `cmd/lem` passes it to the installer as
  `Installer.DefaultCP`. A fork whose default is its own control plane changes that constant.
- **What an empty `--cp` meant before:** `lem install` installed everything up to step 6, then,
  from a terminal, asked "Control plane to enrol this machine to"; without a terminal (every
  `curl … | sh`) it stopped with `ErrEnrollPending`, "installed, but not enrolled", exit 1, and the
  resume command. `lem enroll` without `--cp` was a usage error (exit 2).
- **Now:** already enrolled, the enrollment wins and nothing is re-pointed (a different explicit
  `--cp` is refused by the preflight, as before). Not enrolled: `--cp`, else the default, named on
  one line first ("enrolling this machine to https://app.lem.gg, the hosted service (the default:
  for your own control plane, stop and pass --cp …)"); `lem enroll` prints the same. No prompt
  while a default exists (the installer still prompts when `DefaultCP` is empty). Unattended
  consent is unchanged: `curl … | sh` has no terminal, so without `--expect-issuer` and
  `--expect-account` it still stops at step 6 (ADR-0005 §6.2), now with a resume command that needs
  no `--cp`.
- **`--no-enroll`** asks for the old non-interactive outcome explicitly: installed, not enrolled,
  engine not started, `ErrEnrollPending` (exit 1), staging kept for the resume. It refuses `--cp` and
  the `--expect-*` flags. No test lane relied on the empty value: the installer harness enrols its
  machine with the fixture first, and the shipped lane stops at the preflight.
- **`--ca-file` needs an explicit `--cp`**: a private CA is for a self-hosted control plane, never
  the hosted service. An explicit `--cp` must be an https origin (one trailing slash dropped),
  checked before anything runs.
- **Tests** (no test contacts app.lem.gg): `TestDefaultControlPlane` (the installer over the fake
  enroller: default used and named, `--cp` overrides, an existing enrollment wins, unattended
  resume, `--no-enroll`), `TestInstallControlPlaneFlags` (the binary's wiring and the flag
  refusals), `TestEnrollOrigin`, and `lem enroll` without flags, which stops at the consent check
  before any key or request.

## R. One command at a terminal (v0.1.1, after the owner's first install)

The owner's first real install took three commands: `curl … | sh` stopped at enrollment ("not run
from a terminal"), `lem` was not on the shell's `PATH`, `lem enroll` then said "run lem install
again", and `lem install` alone answered "needs --from DIR".

- **Where the terminal is opened: in the Go prompt code, not in `install.sh`.** `openConsole`
  (`cmd/lem/consent_terminal.go`) serves `lem install` and `lem enroll`, so it holds however they are
  started: through `install.sh`, by hand, by a script. Stdin is used only when stdin and stdout are
  both terminals; otherwise `/dev/tty` is opened read-write and used for the questions and the
  answers only if `isatty` holds on it; otherwise nothing is read at all (an EOF reader, so not
  even stdin). `install.sh` still hands `lem install` `/dev/null` under a pipe, so the script's
  own text can never reach a question. Doing it in `install.sh` (`lem install … </dev/tty`) would
  have left `printf yes | lem enroll` and every other caller to the old rule, made the answer
  source depend on a shell redirection, and given the Go side a stdin it could not tell from a
  person. The cases: no controlling terminal (CI, a service, `ssh host cmd` without `-t`,
  `setsid`) → `open` fails (ENXIO) → not interactive; `/dev/tty` not readable and writable → not
  interactive; something that is not a terminal in its place → refused and closed; `curl | sudo -u
  x sh` → the terminal is still the person's (sudo's own pty or the original one), which is the
  intent; a process in the background is stopped by the kernel before it reads (SIGTTOU, from the
  tcflush that precedes every question), not answered.
- **Without a terminal**, `lem install` exits **3** (`exitEnrollPending`) with "Lem is installed.
  One step is left: …" and the one command that finishes it, on a line of its own:
  `<lib>/current/lem install --from <the same release directory> [--cp …] [--enable-linger]`.
  Absolute paths (it works pasted into the same shell); install.sh's staging directory stays until
  that run, which removes it. `install.sh` reports status 3 as "Lem is installed; one step is left,
  the command printed above", not as a failure. Each line is sanitised separately (an enrollment
  error may carry control-plane text), so the command keeps its own line.
- **PATH:** the note moved to the end of a completed install and names the exact
  `export PATH="…/.local/bin:$PATH"` line (Ubuntu's `~/.profile` adds `~/.local/bin` only at a
  login after it exists).
- **`lem enroll`'s last line** works verbatim: on a machine `lem install` set up (its engine unit
  is present) `systemctl --user enable --now lem-engine.service`; otherwise the `install.sh` line.
- **Tests.** Go: `TestConsoleSource` (real pseudo-terminals: stdin+stdout terminals, piped stdin
  with a controlling terminal, none, a regular file as `/dev/tty`, stdout redirected);
  `TestConsentIsNeverReadFromPipedStdin` (SECURE: "yes" piped, "no" typed on the terminal →
  rejected; "yes" typed → enrolled, the approver shown on that terminal);
  `TestConsentNeedsATerminalOrTheExpectFlags` (SECURE: no terminal, or a file as `/dev/tty`, "yes"
  on stdin → no key, no request); `TestInstallPendingEnrollment` (exit 3, the command on its own
  line, then run as printed: installed and running); `TestDefaultControlPlane` (the printed
  command finishes it); `TestAfterEnrollHint`. Lifecycle (`case_onecommand`, against the fixture
  server acting as control plane, which approves at once and logs the device's decision): (b)
  `curl | sh` under `setsid` → exit 3, the engine not started, the absolute command printed;
  SECURE: no terminal and `yes` piped into `lem enroll` → refused before any request; SECURE: a
  terminal, `yes` piped, `no` typed → rejected; (c) the printed command pasted at a terminal →
  enrolled, running, staging gone; (a) `curl | sh` on a terminal (`script`) → installed, code and
  approver shown, accepted, running, in one run.
- **Planted (Go, restored after each):** answers read from stdin although a terminal was opened
  → `TestConsentIsNeverReadFromPipedStdin` fails ("SECURE: piped yes answered the consent: exit 0,
  decisions [accept]"), and `TestConsoleSource`; interactive without a terminal, answers from
  stdin → `TestConsentNeedsATerminalOrTheExpectFlags` fails ("SECURE: enrollment started without a
  terminal: exit 0, 1 starts"), with `TestConsoleSource` and
  `TestEnrollRefusesUnattendedWithoutBothFlags`. The lifecycle rows need systemd and run on GitHub
  only (`installer.yml`).

**Review one-command-install-1 (fix first): what changed.**

- **B1.** The first GitHub run (46346828996) was red on all three distributions: rows (c) and (a)
  hung on a second question after `yes`, linger, which the harness never answered. `on_tty` now
  takes PROMPT ANSWER pairs and answers each when it appears: (c) answers linger `n` and checks
  "Linger left off"; (a) passes `--enable-linger`, checks that no linger question came and linger
  is on. The docs say a one-command install may ask about linger after `yes`.
- **S1.** Every installer question (`termPrompter.Ask`: linger, downgrade, format change) discards
  typed-ahead input on the terminal first (tcflush, and what `bufio` holds).
  `TestQuestionsDiscardTypeAhead` (SECURE, a real pty): `y` typed ahead, then `n` at the question →
  no.
- **S2.** Exit 3 only for `--no-enroll`, no control plane, and no terminal to confirm on. The
  approver not accepted here (`enroll.ErrDeclined`, an `ErrDenied`; the installer's
  `ErrEnrollmentDeclined`) is `ErrEnrollFailed`, exit 1: "Nothing was enrolled: the account that
  approved this machine's code was not accepted here. If you did not approve the code yourself,
  someone else saw it: do not try again until you know who." Every other error is
  `ErrEnrollFailed` with its reason. `TestEnrollmentOutcomes`, `TestInstallDeclinedEnrollment`.
- **N3.** Stdin and stdout are used directly only when they are the same terminal device
  (`fstat`, character device, same `st_rdev`); otherwise `/dev/tty`. `TestConsoleSource` case 6.
- **N4.** The consent question names the origin: "Type yes to give this account control of this
  machine through https://…: ".
- **N5.** Ctrl-C (or SIGTERM) while a question waits ends the process with status 130 at once
  (`console.interruptOn`; the terminal's modes were never changed). `TestInterruptAtAQuestion`.
- **N6.** SIGTTOU, above.
- **N7.** Decided: `lem update` and `lem uninstall` keep the old rule and never open `/dev/tty`
  (`ttyOpenerFor`), so a script's `</dev/null` still means no; neither is run through `curl | sh`,
  and both have flags for the unattended case (`--yes`, `--allow-downgrade` only with an
  interactive yes). `TestConsoleSource` case 7.
- **N1.** When the printed command's staging directory is gone, `lem install` says so and gives
  the install line again (`stagingGone`). `TestResumeWithTheStagingDirectoryGone`.
- **Planted (restored after each):** S1's flush removed from `termPrompter.Ask` →
  `TestQuestionsDiscardTypeAhead` ("SECURE: typed ahead y, then "n" at the question: answered
  true"); S2's decline mapped to `ErrEnrollPending` → `TestEnrollmentOutcomes` and
  `TestInstallDeclinedEnrollment` ("exit 3"); N3's `sameTerminal` check removed →
  `TestConsoleSource` ("two different terminals on stdin and stdout counted as one console").

## S. The linger question defaults to yes (owner decision, 2026-11-30)

The usual install is over SSH on a server or VM: install, log out. With the old question ("Enable
linger, so Lem keeps running after you log out (loginctl enable-linger)? [y/N]") Enter meant no,
and the machine went offline at the first logout. The question is now:

    Keep Lem running when you're not logged in? Recommended for servers (runs loginctl enable-linger) [Y/n]

- **Answers** (`termPrompter.ConfirmDefaultYes`, `cmd/lem/install.go`): Enter, `y` or `yes` →
  yes; `n` or `no` → no; anything else asks once more ("Please answer y or n. …") and is no the
  second time; the input ending before an answer (Ctrl-D) is no. `TestConfirmDefaultYes`.
- **Unchanged:** without a terminal the answer is no, never the default (I-05: consent is given
  by a person; `--enable-linger` is the unattended way). Typed-ahead input is discarded before
  the question (`TestQuestionsDiscardTypeAhead`: an `n` or an Enter typed ahead does not answer
  it). Every other question keeps `Confirm`'s default of no (`[y/N]`), "Replace unit files you
  changed…" among them. macOS asks nothing and prints the §6.3 text (ADR-0008).
- **On no:** "Linger left off: Lem stops when you log out. To keep it running later: loginctl
  enable-linger (or lem install --enable-linger)".
- **Tests:** `TestLingerConsent` (Enter enables it and is recorded as Lem's; no terminal leaves it
  off; `--enable-linger` at a terminal asks nothing). The lifecycle harness (`case_onecommand`):
  (c) answers `n` and checks "Linger left off"; (a), `curl | sh` at a terminal, now answers the
  question with Enter alone and checks linger is on and recorded as Lem's, in place of passing
  `--enable-linger` (the flag stays covered by the reinstall row, I-05).

## T. The engine's version in the dashboard (2026-12-03)

The dashboard shows which version each machine's engine runs and when a newer release exists.
Display only: updating stays manual, the owner's `lem update` on the machine (§8.5: no timer, no
background download, no CP-triggered update). Nothing here adds a way for the control plane or
the dashboard to start one.

- **Stored:** the `engine_version` of each machine's most recent `hello` (already checked on
  intake: `printable64`), in `machines.engine_version` (CP store migration 10, as
  `agent_version`; migration 12 renamed it), written with `last_seen_at` when the hello is
  answered (`store.RecordHello`). Kept across restarts, so an offline machine shows it; empty
  before the machine's first hello after the migration, and cleared by a re-key until the new
  key's engine says hello. Untrusted display text: rendered as text, never parsed by the CP.
- **Listed:** `machine.list.response`'s optional `engine_version`, in the owner's tenant-scoped
  list only.
- **"Latest":** `me.response`'s optional `latest_engine_version` is `v` and the control plane's
  own `-X main.version` when that is a release (`X.Y.Z`; `server.LatestEngineVersion`), absent for
  `dev`, untagged and `-rc.N` builds. A release ships `lem` and `lem-control` at one version, so
  that engine is published by construction, and `lem update` (which takes `releases/latest`) gets
  it or newer. No fetch, no configuration, no background job. Once the hosted control plane runs
  a release, its engines are compared with it; a control plane built from source says nothing.
- **Compared** in the dashboard (`lib/engine-version.ts`): `lem-X.Y.Z`, `vX.Y.Z`, `X.Y.Z`, each
  optionally `-rc.N` (SemVer order: a pre-release is older than its release). Anything else
  (`lem-dev`, a commit, empty) is unknown, never behind. "Update available" only when both parse
  and the engine's is strictly lower.
- **Features by version** (`lib/engine-features.ts`): touch scrollback at the prompt (the terminal
  stream's tag 5) needs v0.1.4, hinted in a terminal's dialog on an engine known to be older. By
  number, so it is right once v0.1.4 is out. The hello's `capabilities[].has` is a closed list
  per provider (`terminal.persistent`, `host.linger`, …) that the CP neither keeps nor relays, and
  a new value would be refused by every control plane that predates it (the schema is closed), so
  a version map is the cheaper mechanism for now.

## U. What a release reads: `format <kind>reads` (2026-12-05, ADR-0010 §16 item 10)

An engine that shares writes `state.json` schema 2 only once it holds a share or a tombstone, and
its manifest keeps `format state 1`, so that `lem update` to it asks no format-change consent of
people who share nothing (and `curl | sh` and every non-interactive update still go through). The
floor compared the schema on disk with the target's `format state`: once a share was written, a
rollback from any later release onto a sharing release was refused, the automatic one (I-11)
included, leaving the machine on the release that failed.

- **The line.** A release also declares `format statereads 2` (`lem version --formats`,
  `release.ReadsSuffix`): the newest `state.json` schema it reads. `format state` stays what every
  engine of it writes on a machine that shares nothing, the line the consent compares.
- **The floor** (and an explicit `--allow-downgrade`, which it now also checks before anything
  changes) compares the schema on disk with `Manifest.Reads(kind)`: the larger of the `<kind>` and
  `<kind>reads` lines. A rollback from one sharing release to another reads a shared state; one onto
  a release from before sharing (no `statereads` line) is refused once a share is on disk.
- **Why a format kind, not a new line type.** §5.2 freezes the line types of grammar v2: an
  updater refuses any other (`unknown or malformed line`), so a new line type would stop every
  released updater (v0.1.4 to v0.1.6) from updating forward, and a grammar v3 would make each of
  them refuse the release (`ErrManifestVersion`). `format <kind> <n>` is the open set §5.2 and
  §8.1 keep for this: kinds are any `[a-z]{1,32}`, and a binary applies the floor and the consent
  only to kinds it knows (`stateKinds` and `install`), so `statereads` is ignored by every released
  updater. It is a format line, so the signature covers it as it covers every line; nothing about
  what is signed or how changes.
- **Released updaters, checked on their own code** (2026-12-05): `internal/release/manifest.go`,
  `internal/install` and `install.sh` are byte-identical from v0.1.4 to v0.1.6 (`git diff --stat
  v0.1.4 v0.1.6` over them is empty). `install.sh` reads only the manifest's `version`, `date` and
  its one `file` line (`awk '$1 == "file"'`). An ad-hoc test run in the go-test container on each
  tag's own tree (`git archive vX` as a tar stream; not committed) found, for v0.1.4, v0.1.5 and
  v0.1.6: a non-interactive update to a release whose signed manifest carries `format statereads
  2` goes through and asks no consent; with schema 2 then on disk, that updater's `--rollback` onto
  itself is refused by the floor; its automatic rollback after a crash goes through with schema 1
  and is refused once the failed release wrote schema 2. A released updater only ever rolls back
  onto itself (automatic) or onto `previous` (`--rollback`, run by the current binary), so it
  never needs the new line; the first sharing release carries the new floor, and every rollback
  between sharing releases runs one of them.
- **One stricter case left:** a machine downgraded by hand from a sharing release to v0.1.6 or
  older keeps its schema 2 file (the older engine runs degraded and never rewrites it, T29); that
  older binary's `--rollback` onto the sharing release is refused, as it does not know
  `statereads`. Updating forward (`lem update`) is unaffected. Refusing is the safe side.
- **Tests:** `TestManifestReads`; `TestRollbackFloorReadsASharedState` (a rollback to a sharing
  release with schema 2 goes through; to a release from before sharing it is refused, SECURE; with
  schema 1 as before); `TestCrashRollbackReadsASharedState` (I-11, the same rule);
  `TestDowngradeReadsTheDisk`; `TestVersion`. The installer harness's `v0.5.0-format` declares the
  state schema after the newest the tree's releases read, so the floor still refuses its rollback.
  Each was watched failing with the floor back on `format state` alone, and with no state floor.
