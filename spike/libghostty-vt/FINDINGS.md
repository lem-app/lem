# Spike: libghostty-vt inside the engine

Throwaway spike, 2026-12-09, branch `spike/libghostty-vt` (never merged, no PR). Everything was
built and run in containers (`spike/libghostty-vt/Dockerfile`, `xterm/Dockerfile`, label
`org.lem.harness=spike`); compiling and measuring ran with `--network none`. Host: arm64 Linux,
128 cores; every benchmark is single-threaded. Raw logs: `results/`.

Marks: **[verified]** I ran it, or read it in upstream source at the named commit.
**[source]** an upstream document says so; not tested. **[secondary]** a third-party page; not
checked. **[unverified]** my inference.

## Short answer

- libghostty-vt 1.0.x is real and fits: MIT, stable C ABI, an official wasm32 build, and a
  **formatter that emits the screen + scrollback as VT text**, plus a lossless binary snapshot.
- **The snapshot is faithful.** 5,086 rows (5,046 scrollback) at 120x40, three cases (shell; vim on
  the alternate screen; a probe of modes): restored into a fresh libghostty-vt, **0 differing cells,
  modes, cursor or wrap flags** out of 290,419 cells. Replayed into **xterm.js 6.0.0 headless**:
  colours, attributes, soft wraps, cursor, alternate screen, scroll region and all modes match;
  only **emoji widths** differ (307 cells with xterm's default Unicode 6 tables, 2 cells with the
  Unicode 11 addon), hyperlinked cells read back as underlined, and the **title** is not carried.
- **Route: wasm in pure Go, not cgo.** cgo builds static and reproducible for linux amd64/arm64,
  but **cannot cross-compile darwin/arm64** from Linux (needs Apple's SDK: CoreFoundation,
  Security, libresolv) and adds 14 MB. The wasm module runs under wazero (or translated to Go
  with wasm2go) with `CGO_ENABLED=0`, byte-identical rebuilds on all three targets, +1.5-2.4 MB.
- **The cost is CPU.** Parsing typical output: cgo 111 MB/s, wasm 32-36 MB/s; worst case (`yes`):
  cgo 30 MB/s, wazero 7 MB/s, wasm2go 15 MB/s. Copying bytes: about 11,000 MB/s.
  Memory: about **11-13 MB per terminal** with 10,000 styled lines at 120 columns (1.9 MB after
  the library's history compression, measured with cgo only).
- Recommendation: **go with conditions** (section 6): an ADR for an engine-owned PTY holder,
  wasm route, tmux kept as fallback. "Beside tmux" first buys little (section 5).

## 1. What exists today

Sources read: the Ghostty repository at tag `vt-1.0.2` (commit `573c4a21e02311ae87844af26b6a7a179f82858e`, 2026-11-24): `PACKAGING-LIBGHOSTTY.md`, `include/ghostty/vt/*.h`, `dist/doxygen/pages/stability.md`, `release-notes.md`, `example/`; the release directory https://release.files.ghostty.org/libghostty-vt/1.0.2/ (SHA256SUMS signed with minisign, checked in the image build); https://github.com/mitchellh/go-libghostty; https://github.com/seruman/hauntty; https://github.com/ncruces/wasm2go.

| Question | Answer | Status |
|---|---|---|
| Release used | libghostty-vt **1.0.2** (tag `vt-1.0.2`, released 2026-11-24), the signed source + dependency tarballs. 1.0.0 was tagged in early November 2026; tags `vt-1.0.0`, `vt-1.0.1`, `vt-1.0.2` exist upstream. libghostty-vt is versioned separately from the Ghostty app (app is at v1.4.0). | [verified] `git ls-remote`, minisign check |
| Licence | MIT (Ghostty's `LICENSE`). Linked third-party code: simdutf, Highway (Apache-2.0 OR BSD-3-Clause), uucode; listed in `deps/libghostty-vt-third-party.json`. | [verified] |
| C API | Full C API: terminal (create, `vt_write`, resize, ~48 options, ~42 data queries incl. modes, cursor, scrollback rows, memory usage), screen/grid access (cells, rows, styles, graphemes), **formatter** (plain / VT / HTML output of the screen with "extras" that restore palette, modes, scroll region, tab stops, pwd, keyboard modes, cursor, style, hyperlink, protection, kitty keyboard, charsets), **binary snapshot** encode/decode (`snapshot.h`), render state, selection, search, key/mouse/focus/paste encoders, kitty graphics, OSC parser, scrollback compression, effects callbacks (write-to-pty, bell, title, OSC 52 clipboard write/read, notifications). | [verified] headers |
| Stability | `stability.md`: "The C ABI is stable. A program built against one 1.x release keeps working with every later 1.x release"; minor releases only add; CI checks ABI against goldens for Linux, macOS and wasm. **The binary snapshot byte format is explicitly not covered** ("may change in any release"). Semver, SONAME `libghostty-vt.so.1`. | [verified] source docs |
| Zig API | Yes: the `ghostty-vt` Zig module (`example/zig-vt`, `zig-vt-stream`, `zig-formatter`), the native API the C one wraps. Not useful from Go except through C or wasm. | [verified] examples |
| wasm target | `wasm32-freestanding` is **Tier 1** (built and tested in CI); `wasm32-wasi` is Tier 3. Prebuilt modules are published with every release (`ghostty-vt-1.0.2.wasm` ReleaseFast, `-small.wasm` ReleaseSmall), signed. simd128 on by default. `-Dvt-features` can compile features out. Extra exports `ghostty_wasm_alloc/free/alloc_opaque/take_opaque` exist to drive the C ABI from a host. | [verified] docs; module measured below |
| Build tool | Zig **0.17.x** exactly (major.minor must match). Offline build with `--system <deps dir>` works (I built everything with `--network none`). | [verified] |
| Go bindings: go.mitchellh.com/libghostty | Repo github.com/mitchellh/go-libghostty (mirror; source of truth on tangled.org). **MIT. Uses cgo**, links libghostty-vt statically through pkg-config by default (`-tags dynamic` for shared). README: "I'm not promising any API stability yet." No tags/releases: it tracks Ghostty `main` by pinned commit (today's pin is 222 commits past `vt-1.0.2`). I used commit `5bbe1d0d0990` (2026-11-23), whose pin is 40 commits before `vt-1.0.2`, so it builds against 1.0.2 (the C ABI only grows). Cross-compiling is documented with `zig cc`. | [verified] repo, built it |
| Go bindings: code.selman.me/hauntty/libghostty | Part of hauntty, "terminal session persistence using Ghostty's VT parser compiled to WASM, screen(1) in Go". MIT, **no cgo**: the wasm module translated to Go source with **wasm2go** (`ncruces/wasm2go`, MIT), mirroring a subset of go-libghostty's API. Built from a pre-1.0 tip wasm (2026-08). Small hobby project (README says so), 9 stars. Prior art for exactly Lem's shape. | [verified] repo read, not run |
| Other bindings | Rust (`libghostty-vt-sys` / `libghostty-vt` crates), Dart, .NET, Node-API, Python, Odin, Elixir: listed on awesome-libghostty. | [secondary] |
| Adoption claims | Secondary sites report 1.0 on 2026-11-06 with a stable C ABI and adoption in other products. | [secondary], not checked |

## 2. Building it two (three) ways

How Lem builds the engine today (`scripts/release/package.sh`, `docker/release.Dockerfile`):
`CGO_ENABLED=0`, `-trimpath -buildvcs=false`, cross-compiled on Linux in a pinned golang image
for linux/amd64, linux/arm64 and darwin/arm64, built twice (maintainer and CI) and compared byte
for byte (R-08).

Library builds (Zig 0.17.1, `--system` deps tarball, offline), about 5 minutes per target:

| Artifact | Built | Size | Reproducible |
|---|---|---|---|
| `libghostty-vt.a`, aarch64-linux-musl (ReleaseFast) | yes | 22.2 MB (with debug info) | **no** when rebuilt from a copy of the tree at another path (cause not investigated; debug-info paths are the likely one); a same-path rebuild of the archive was not tested |
| `libghostty-vt.a`, x86_64-linux-musl | yes | 22.4 MB | not tested |
| `libghostty-vt.a` / `.dylib`, aarch64-macos | yes (the library alone cross-compiles) | 12.5 MB / 2.2 MB | not tested |
| `ghostty-vt.wasm`, wasm32-freestanding ReleaseSmall | yes | 911 KB | **yes**, identical from another path; but not identical to the published `-small.wasm` (flags not investigated) |
| `ghostty-vt.wasm` ReleaseFast | yes | 5.3 MB (DWARF; upstream says ~1.1 MB after `wasm-opt --strip-dwarf`) | not tested |
| `ghostty-vt.wasm` ReleaseSmall `-Dcpu=generic` (no simd128, for wasm2go) | yes | 906 KB | not tested |

The wasm module has **0 imports** and 214 exports [verified]: nothing to stub, no WASI.

Go programs (all [verified], `results/go-full-run.log`). The baseline `vtnone` has the same imports
(net/http, encoding/json, the dump package) and no terminal library.

| Route | linux/arm64 | linux/amd64 | darwin/arm64 | Added size (linux/arm64) | Static | Rebuild identical |
|---|---|---|---|---|---|---|
| baseline, CGO_ENABLED=0 | 4.19 MB | 4.46 MB | 4.25 MB | - | yes | yes (all 3) |
| **(a) cgo**: go-libghostty + static musl lib, `zig cc` as CC, `-linkmode external -extldflags -static` | 18.38 MB | 19.84 MB | **fails**: `unable to find system framework "CoreFoundation"`, `"Security"`, `dynamic system library "resolv"` | **+14.2 MB** (not investigated) | yes (`ldd`: not a dynamic executable) | yes, linux arm64 and amd64, after `go clean -cache` and an empty zig cache |
| **(b) wazero** v1.12.0 (pure Go), module read from a file | 5.70 MB | 6.07 MB | 5.81 MB | +1.51 MB runtime, +0.91 MB module if embedded = **~2.4 MB** | yes | yes (all 3) |
| **(c) wasm2go** v0.4.25: the module translated to 4.8 MB of Go source (10 s), compiled in 9-12 s | 5.96 MB | 6.25 MB | 5.99 MB | **+1.77 MB** (module included) | yes | not tested |

Notes:
- cgo and darwin: cross-compiling to darwin needs the macOS SDK in the release container
  (Apple's licence does not allow redistributing it) or a macOS build machine. Either breaks
  today's "two Linux containers produce the same bytes for every target" property for darwin.
  The failure is from the Go runtime's own framework links (net, crypto), which the engine has
  too. [verified for this program]
- cgo also means: Zig 0.17 (exact minor) and the library build in the pinned release image,
  `zig cc` as Go's C compiler, musl rather than glibc for a static binary, and a C toolchain for
  `go test`/`go vet` of the engine. Those are release-pipeline changes.
- wasm2go has no SIMD (`unsupported opcode (SIMD): 0xFD 0x00`); the module must be built with
  `-Dcpu=generic`. hauntty does the same (prior art, section 1).
- wazero compiles the module once per process: 0.48 s (small) / 0.79 s (fast); instantiating
  is 0.5 ms. (wazero has a compilation cache; not tested.)

## 3. The core experiment: snapshot as VT, replay, compare cell by cell

Recording (`record.sh`, under `script` in the container, TERM=xterm-256color, 120x40): coloured
`ls -la /usr/bin` and `ls /etc`; 5,000 lines mixing 16-colour, 256-colour and truecolour SGR,
bold, underline, inverse, and every 50th line CJK, Korean, emoji, a skin-tone emoji and a
combining accent; a 300-character soft-wrapped line; a ZWJ family, a VS16 heart, a flag; htop
entering and leaving the alternate screen; vim entering and leaving it; a prompt with bracketed
paste on. Three cases:

| Case | State at snapshot |
|---|---|
| a | shell prompt after all of that (primary screen, 5,046 scrollback rows, bracketed paste on) |
| b | a, then vim drawn and sleeping (**alternate screen active**, DECCKM on), cut using `script`'s timing file |
| c | a, then a probe: scroll region 5;30, DECCKM, mouse 1002 + SGR 1006, title, OSC 8 hyperlink, hidden cursor, tab stops at 10 and 25 only, palette colour 1 changed, DEC line-drawing charset active, cursor 12;34 |

### What the library offers

- **Formatter with VT output** (`ghostty_formatter_*`, `GHOSTTY_FORMATTER_FORMAT_VT`): writes the
  active screen **including its scrollback** as VT text. "Extras" add state: palette (OSC 4),
  modes (CSI h/l), scroll region (DECSTBM/DECSLRM), tab stops, pwd (OSC 7), keyboard modes,
  cursor position, cursor style, hyperlink, protection, kitty keyboard flags, charsets. `UNWRAP`
  writes a soft-wrapped line as one line so it re-wraps (wrap flags matched). No hand-written
  serialiser was needed. [verified]
- **Binary snapshot** (`ghostty_snapshot_encode` / decoder): the whole terminal, both screens.
  Lossless in this test. Its byte format is **not** covered by the ABI promise. [verified / source]

### Results

Sizes and times (cgo; wazero's VT output was **byte-identical** to cgo's for a and c, and
wasm2go's identical to wazero's for all three):

| Case | Input | VT snapshot | Format time cgo / wazero | Binary snapshot |
|---|---|---|---|---|
| a | 653 KB | 797 KB (158 B/row) | 6 ms / 50-58 ms | 2.29 MB, 6 ms |
| b | 655 KB | 805 KB (composed, see below) | 46 ms (includes a binary-snapshot clone) | 2.29 MB |
| c | 653 KB | 797 KB | 6 ms / 56 ms | 2.29 MB |

Cell-by-cell comparison of text, width, fg, bg, bold/faint/italic/underline/blink/inverse/
invisible/strike, the soft-wrap flag, cursor, cursor visibility and 12 modes (`go/dump`,
`xterm/dump.mjs`; `results/go-quick-run.log`, `results/xterm-compare.txt`):

| Replay | a | b (both screens) | c |
|---|---|---|---|
| fresh libghostty-vt fed the VT snapshot | **0 diffs** in 290,419 cells | **0** (40-row alternate + 5,086-row primary) | **0** |
| fresh libghostty-vt from the binary snapshot | 0 | 0 | 0 |
| format the restored terminal again | byte-identical to the snapshot | identical | identical |
| xterm.js 6.0.0 headless, default (Unicode 6) widths | 307 cells: every emoji 1 wide instead of 2, and the cells after it | the same 307, in the primary screen; alternate 0 | 307, plus 4 (the hyperlink "LINK" reads back as underlined) |
| xterm.js 6.0.0 + unicode11 addon | **2 cells**: a flag's two regional indicators (2 wide each in ghostty, 1 in xterm) | 2 | 2 + 4 |

In xterm.js the modes (DECCKM, wraparound, mouse 1002, SGR 1006, bracketed paste, hidden
cursor), cursor position, active buffer and the scroll region (5;30, read from `_core`) all
matched. Colours and attributes matched everywhere.

### What is lost or needs care

1. **The alternate screen hides the scrollback from the formatter.** The formatter formats only
   the *active* screen: with vim open its output was 7.8 KB, with no primary screen and no
   scrollback. I composed the snapshot myself: clone through the binary snapshot, switch the
   clone to the primary screen (`CSI ? 1047 l`), format it, then `CSI ? 1049 h`, then the
   alternate screen with all extras. Both screens restored with 0 diffs, but this is my
   construction, not an upstream API, and the cursor xterm.js restores when vim exits was not
   checked. [verified; exit unverified]
2. **The default scrollback limit is 10,000 bytes**, about one page (~370 rows here), not 10,000
   lines. `SCROLLBACK_MAX_BYTES` must be lifted; my first run lost 4,700 lines to it. [verified]
3. **The palette overrides the frame's theme.** The default extras write all 256 palette entries
   (OSC 4); libghostty's defaults would replace Lem's xterm.js theme. Send only entries a program
   changed, or drop that extra. [verified in the output]
4. **The title** (OSC 0/2) is not in the formatter output; it is readable
   (`GHOSTTY_TERMINAL_DATA_TITLE`) and must be sent separately. [verified]
5. **Character widths must agree** between engine and browser. Lem's frame loads no unicode11
   addon, so emoji are 1 wide in the browser and 2 in libghostty; on such rows the browser's
   cursor drifts after a snapshot. (tmux has the same class of problem today.) [verified]
6. **Not carried:** the saved cursor (DECSC), the selection, kitty images (not tested), the
   parser's mid-sequence state. The snapshot must be cut where the live stream is in ground
   state: libghostty has `vt_write_until(GROUND)` and a continuation API for that, and Lem already
   tracks ground state for program copies (`attach/vt.go`). [source]
7. **Size:** 797 KB of VT for 5,000 lines (2.3 MB binary). Fine direct; worth compressing on
   the relay. xterm.js headless parsed it in 106 ms. [verified]

## 4. Cost

Throughput: 32 KiB writes into one 120x40 terminal with a 10,000-line limit (byte limit lifted),
one core, arm64, MB/s of input. [verified, `results/go-full-run.log`]

| Input | copy baseline | cgo | wazero (small) | wazero (fast) | wasm2go (generic) |
|---|---|---|---|---|---|
| typical: the recorded session (ls, colour lines, htop, vim) x40 | ~11,400 | **111** | 32 | 33 | 36 |
| `cat` of Go sources (64 MB of plain text) | ~13,700 | **162** | 48 | 54 | 63 |
| SGR-heavy coloured lines (41 MB) | ~12,500 | **114** | 35 | 36 | 41 |
| worst case: `yes` (64 MB of `y\n`) | ~13,000 | **30** | **6.7** | 7.2 | 15 |

The wasm routes are 3-4x slower than native, 2-4.5x on `yes` (a scroll every two bytes).
wazero with the no-SIMD module: 31 MB/s typical, so simd128 buys little under wazero. A terminal
printing `yes` keeps one core busy and is throttled to 7-15 MB/s with wasm (the program then
blocks on the PTY); today's path copies at memory speed.

Memory, 120x40, filled to 10,000 scrollback rows of the recorded session (styled lines):

| Route | Per terminal |
|---|---|
| cgo, the library's own figure (`MEMORY_USAGE`, resident) | **11.4 MB** (30 pages); RSS grew 11.2 MB per terminal over 20 |
| cgo, after `Compress(Full)` (history compression) | **1.9 MB** (6x less); supported natively |
| wazero, one instance per terminal | linear memory **13.3 MB**; RSS grew **27.6 MB** (wazero's growth copies or reservations; not investigated) |
| wazero, 20 terminals in one instance | linear memory 11.0 MB/terminal; RSS 31.8 MB/terminal |
| wasm2go, one module per terminal | linear memory 13.3 MB (its RSS figure in the log is invalid: the test let earlier modules be collected) |
| tmux today (`history-limit 10000`) | not measured |

So 40 terminals with full 10,000-line histories need about 450-530 MB of linear memory, or
about 80 MB if compression works in the chosen route (**not tested in wasm**; it may rely on
memory behaviour a freestanding module does not have). Terminals with short histories cost
much less (pages are allocated as used).
## 5. What tmux gives today, and what would replace it

From reading `internal/engine/resources/` (manager.go, views.go, copies.go, shares.go), `internal/engine/resources/internal/tmux/` (provider.go, copies.go, units.go, units/tmux.conf), `internal/engine/resources/internal/attach/` and `internal/engine/host/history.go`.

| What tmux provides now | Where | Replacing it with engine-held state | Effort (estimate) |
|---|---|---|---|
| **PTY ownership and persistence across engine restarts and upgrades.** Shells are children of a separate `lem-tmux.service` (systemd user unit, private socket); the engine is only a client (`-N`, never starts a server), so restarting or upgrading the engine leaves every shell running. | tmux/units.go, units/lem-tmux.service, provider.go | Needs its own long-lived PTY holder that outlives the engine: a small per-user "lem-pty" daemon (holds PTY masters, children, the libghostty state, serves snapshots over a socket), or PTY fds parked in systemd's fd store across engine restarts (Linux only; nothing equivalent in launchd for darwin). The holder becomes a new security-relevant process with its own protocol, upgrade story and crash story. The binary snapshot API could persist state to disk for a holder restart, but the shells themselves die with the holder. | **Large.** This is the core of the change. |
| **Session lifecycle rules**: running / exited (exit code, `remain-on-exit`) / lost (boot ID), Observe and Classify. | provider.go Observe/Classify | The holder does `waitpid`, keeps the exit code, records boot ID. Straightforward once a holder exists. | Medium |
| **Multi-viewer sizing.** tmux picks the window size from attached clients; viewers attach `ignore-size`; the code works around tmux's "ignore-size only counts while a non-ignore-size client is attached" rule. | provider.go (attach argv, resize.c notes), views.go size follower | The engine decides the PTY size (e.g. the latest typist's frame) and every viewer renders at that size (scale or letterbox in the frame). Simpler rules, but the frame must cope with a PTY size different from its own; reflow on resize happens in two emulators (engine and browser) that may wrap differently. | Medium |
| **View-only safety.** Viewers are tmux `read-only` clients; because tmux still runs some key bindings for read-only clients, Lem rebinds keys (viewerKeys, viewerCopyKeys) and a view guard re-checks `list-keys` every 3 s and ends all views if a binding could let a viewer act. | provider.go 421-1012, views.go | With the engine owning the PTY, a viewer's input is simply never written to the PTY: no key-binding surface at all. This gets **simpler and stronger**; most of views.go and the binding audit go away. Must still drop viewer-originated replies (DA/DSR answers, focus, mouse reports). | Small (a net deletion) |
| **Program copy (OSC 52).** tmux keeps `set-clipboard off`; the engine watches the pane with `pipe-pane -O` into a FIFO, checks the copy came from the visible pane, rate-limits, pauses while a guest typist is attached, and opens read windows only around input. | copies.go, tmux/copies.go, internal/osc52 | libghostty-vt reports OSC 52 as an effect (`GHOSTTY_TERMINAL_OPT_CLIPBOARD_WRITE` callback) from the same parse that keeps the state, so the FIFO, the pipe-pane watch and the "which pane" check go away; the rate limit, the input-window rule and the guest pause stay as policy. | Small to medium |
| **History / scroll.** Scroll goes to tmux copy-mode (`SetScroll`); the frame's history view (wire tag 6) is a `capture-pane -p -e -J -S -` snapshot with its own budgets. | attach.go SetScroll/SetHistory, host/history.go, provider.go 1187+ | Replaced by native xterm.js scrollback filled from the snapshot on attach and kept live afterwards. Tag 6 and its budgets could be retired. Frame changes: drop the history view, enable xterm scrollback (bounded). | Small engine side, medium frame side |
| **Answering terminal queries** (DA, DSR, XTVERSION, OSC colour queries). Today tmux answers the program; the frame answers tmux. | tmux; term.js notes on XTVERSION etc. | Programs would talk (through the engine) to xterm.js in each frame: with 0 or 3 viewers, who answers? The engine should answer from libghostty-vt (`GHOSTTY_TERMINAL_OPT_WRITE_PTY` and the DA/XTVERSION/size options) and drop the frames' answers. Getting this wrong gives doubled or missing replies. | Medium (subtle) |
| **Slow viewers / backpressure.** tmux decouples each client from the program and redraws a client that fell behind. | tmux | With engine state, a viewer that falls behind can be resynced with a fresh snapshot instead of an unbounded byte backlog: an improvement, but it has to be built (per-viewer queues, a "too far behind: resnapshot" rule). | Medium |
| **tmux windows and panes inside one Lem terminal**, `switch-client`, the "current window" checks in copies. | provider.go, copies.go | One PTY per terminal; no splits. If any user relies on tmux windows inside a Lem terminal, that is a feature loss. | Small (to drop) / unknown (user impact) |
| **Escape-sequence sanitising between program and browser.** tmux re-encodes everything a program writes; the browser never sees the program's raw bytes. | (implicit) | The browser would parse the program's raw output. xterm.js is built for that, but tmux was an extra filter (e.g. for sequences xterm.js handles badly). The snapshot path itself is safe: it is generated by libghostty-vt, not copied. | Small, needs a security review |
| **darwin** | tmux/platform_darwin.go | The holder needs a launchd agent on darwin; no fd store. | Medium |

### Beside tmux first?

The idea: keep tmux exactly as it is, and have the engine also feed a libghostty-vt instance per terminal, only to serve "snapshot + scrollback" on attach.

What it would have to parse: **not** the attach client's byte stream. That stream is tmux's redraw for one client at that client's size: the attach client runs with `TERM=xterm-256color` (provider.go AttachEnv), so tmux puts the outer terminal on the alternate screen (smcup) [unverified: from tmux's behaviour, not tested here], redraws on attach, and uses scroll regions; lines a program scrolls away never reach the outer terminal's scrollback. A parser on that stream learns only what xterm.js already has. The parser would have to read the pane's raw output, via `pipe-pane -O` (which Lem already uses for program copies), at the pane's size.

What it would fix:
- A faithful, coloured, wide-char-correct history on attach, generated by a real emulator instead of `capture-pane -e -J` (which, [unverified], drops at least hyperlinks and some attributes).
- A cheap way to measure the parser in production (throughput, memory per terminal) before betting the PTY on it.
- It is incremental and reversible: tmux stays the authority.

What it would not fix:
- No native scrollback while attached: the live stream is still tmux's redraw on the alternate screen, so selection and search across history still fight tmux; reattach still redraws.
- Two sources of truth: tmux's screen and the engine's parse can disagree (tmux's own emulator, terminal features, resize reflow), and splicing "engine snapshot" + "tmux live stream" needs a seam (the snapshot as history above the live screen, then tmux's redraw). That seam is new complexity that a later full switch would throw away.
- A pipe-pane watch running at all times for every terminal, not only around input as today, so the copy watch's careful "read only around input" rule would change.
- Persistence, sizing and view-only are untouched (still tmux).

So "beside tmux" is a real but small step: it is mostly a better history view and a production measurement harness. It does not deliver the roadmap's promise (native scrollback, no redraw, no selection fight); only owning the PTY does.

## 6. Recommendation

**Go with conditions.** The terminal-state half is solved upstream and measured: a stable,
MIT, fuzzed library whose VT formatter reproduces screen, scrollback, colours, wraps, cursor and
modes exactly, and which xterm.js 6 replays faithfully once widths agree. The hard half is not
the emulator; it is **owning the PTY outside tmux** (persistence across engine restarts).

Route: **wasm in pure Go** (wazero or wasm2go), not cgo. cgo breaks the darwin cross-build and
the "same bytes from two Linux containers" release property, and adds Zig to the release image
and 14 MB to the engine; it is 3-4x faster, which matters only for floods. Between the wasm
runners: wazero is a maintained runtime (+2.4 MB, 0.5 s compile at start, higher RSS); wasm2go
generates plain Go (+1.8 MB, a bit faster here, no runtime, but no SIMD and a 4.8 MB generated
file per library update, from a smaller project). Decide by a longer benchmark; both work.

Conditions:
1. An ADR on the **PTY holder**: a separate long-lived process (systemd user unit / launchd
   agent) that owns PTYs and terminal state, so engine restarts and upgrades keep shells; its
   socket protocol, privilege, crash and upgrade behaviour; tmux stays the fallback until it is
   proven, as the roadmap says.
2. **Throughput budget and backpressure**: 7-15 MB/s worst case per terminal under wasm. Bound
   parse CPU per terminal, and decide what happens in a flood (throttle the PTY read, which
   blocks the program, as tmux would; never drop bytes from the state).
3. **Memory budget**: ~11-13 MB per 10,000 full-width lines; per-terminal scrollback limits by
   bytes, and test history compression under wasm before relying on it.
4. **Width agreement**: load the unicode11 addon (or Stage 1's grapheme widths) in the frame and
   configure libghostty to match; test with emoji, ZWJ, VS16, flags.
5. **Snapshot rules**: cut at ground state; compose primary + alternate when a full-screen
   program runs (or ask upstream for a "format this screen" option); no palette extra (or only
   changed entries); send title separately; compress on the relay.
6. **Query answering**: the engine answers DA/DSR/XTVERSION/colour queries from libghostty and
   drops the frames' answers; viewers' input is never written.
7. A security review: the browser would parse the program's raw output (no tmux filter); the
   snapshot itself is generated, not copied.

Biggest risks:
- The PTY holder is a new privileged-adjacent daemon with a protocol, on two OSes: that, not the
  emulator, is the schedule risk.
- wasm throughput in floods (`yes`, `find /`, a large build log) costing a core per terminal.
- Two emulators (engine and browser) disagreeing on widths or edge cases leaves misdrawn rows
  until the next redraw, with no tmux redraw to paper over it.
- go-libghostty and hauntty are unstable or small; Lem would own its binding layer (the C ABI it
  calls is stable; ~30 functions are enough).
- The binary snapshot format may change in any release: persisting it across an upgrade needs a
  fallback (e.g. drop history, keep the shell).

What the ADR has to decide:
- PTY ownership: separate holder process vs engine-owned (terminals die with the engine) vs fd
  store tricks (Linux only); and what happens to existing tmux-backed terminals (migration or
  side by side).
- Binding: wazero vs wasm2go vs cgo; how the module is pinned, verified (minisign + SHA256SUMS),
  and reproduced in the release build (build it in the release image, or vendor the signed
  published module and check its hash).
- Sizing policy for several viewers, and how a frame renders a PTY of a different size.
- Wire: a snapshot message (VT text, compressed) on attach, then raw bytes; resync by snapshot
  for a viewer that falls behind; what replaces the history view (tag 6) and tmux scroll.
- Program copy from libghostty's OSC 52 effect, keeping today's policy (rate, input windows,
  guest pause).
- Limits: scrollback bytes per terminal, total memory, parse CPU per terminal.
- Width tables in engine and frame.

## Reproduce

```
docker build --label org.lem.harness=spike -t lem-spike-ghostty:dev -f spike/libghostty-vt/Dockerfile spike/libghostty-vt
docker run --rm -i --network none lem-spike-ghostty:dev bash /spike/run.sh libs > libs.tar      # ~30 min
docker run --rm -i --network none lem-spike-ghostty:dev bash /spike/run.sh go < libs.tar > res.tar  # ~10 min (QUICK=1: snapshots only)
docker build --label org.lem.harness=spike -t lem-spike-xterm:dev spike/libghostty-vt/xterm
# then node dump.mjs on res/*.snap.vt in lem-spike-xterm, and vtnone cmp on the JSON (see results/)
```
(The no-SIMD wasm for wasm2go is built by `run.sh go` when `libs.tar` lacks it.)
