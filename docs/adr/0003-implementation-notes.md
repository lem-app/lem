# ADR-0003 implementation notes: the browser side

- **Status:** implementation record for branch `feat/browser-runtime`; for review.
- **Date:** 2026-11-28
- **Code:** `internal/control/web/` (resource frames, worker, shims), `web/dashboard/` (D),
  `internal/protocol/origin.go` and `protocol/vectors/origin-v1.json` (labels),
  `web/tests-runtime/` (Playwright against fakes).

Where ADR-0003 is silent, or disagrees with the wire contract, the wire contract wins for message
shapes. Each such place is listed here. Items marked **contract change** edit
`internal/protocol/wire/schema.json` on this branch and need the CP and engine workstreams' agreement.

## A. Gaps between ADR-0003 and the wire contract

1. **Who verifies HP.** The task brief asked the frame to "receive the permit … and verify the host
   proof". ADR-0002 §3, ADR-0003 §4 (the frame "never holds the permit or host key") and the frame
   channel's `offer` (no `permit`, no `hp`) all say D verifies. Implemented as the contract says: D
   runs `verifyOffer` (lem-protocol.js) before it posts `offer`, so before the frame's
   `setRemoteDescription`; the frame re-applies the strict fingerprint grammar to the SDP it applies.
2. **The selected path (direct/relay).** The frame channel had no member for it. **Contract change:**
   `state` gains optional `path: "direct"|"relay"`, sent with `open`; display only.
3. **Who the dashboard is.** D needs the viewing user's ID (the label input of §3), the tenant an
   approval names, and whether step-up is needed. **Contract change:** `me.response`
   (`GET /v1/me`), aligned with the control plane's own `/v1/me` on trunk
   (`{user{id,issuer,email?,name}, tenant{id,name}, step_up_fresh, cp_origin}`); `email` is absent
   when the account has none, and the dashboard says so ("No email on this account"). D refuses a
   `/v1/me` whose `cp_origin` is not its own origin. Also added: the `internal` (500) problem code,
   and `alias` optional in `enrollment.approve.request` (a replacement keeps the alias). These mirror
   what `feat/control-live` is adding; at integration that branch's text wins.
4. **Configuration delivery.** §8.4 says values are "spliced into the served runtime, as upstream
   stamps BUILD". Placeholders: `__BB_BUILD__`, `__LEM_PUBLIC_ORIGIN__`, `__LEM_ORIGIN_SUFFIX__`,
   `__LEM_ORIGIN_PORT__` (empty for the default port), in `lem-config.js`, `label-sw.js`,
   `label-start.html`/`term.html` (build comment) and the dashboard's `index.html` (three `<meta>`
   tags). The CP must replace **every** occurrence (upstream's `buildStamp` replaces one). An
   unspliced file fails closed: the placeholders fail validation and the frame stays inert.
5. **Stream 0 after the data channel opens.** ADR-0002 §9 names only `session.hello {cid}`. The
   frame expects, and the engine must send: host → `{type:"session.hello",cid}` as the first stream-0
   frame (SYN flag), browser → `{type:"connect",version:4}`, host → `{type:"ready",negotiated_version}`
   (2–4), then SWSP v4 `window_update`/`stream_reset`. Anything else first closes the connection.
6. **SYN payloads** (ADR-0004 §6.3): `http` `{type,resource,method,pathname,headers[,contentLength]}`
   (`contentLength` kept from the fork for bodies); `websocket` `{type,resource,pathname,headers}` with
   `headers.cookie` (the jar), `origin` (the page's real origin, §E0), `sec-websocket-protocol`; the host's SYN reply payload `{protocol}` carries the
   selected subprotocol (must be one requested). `terminal`
   `{type,resource,mode:"control",cols,rows}`, DAT tags as the fork's shell (0 stdin, 4 resize
   `u16le cols,rows`; 1 stdout, 2 stderr).
7. **Signaling path and sign-in URLs.** The contract says "WSS on cp_origin". D dials
   `wss://<cp>/v1/signaling`; sign-in is `GET /auth/login?return_to=`, step-up
   `GET /auth/step-up?return_to=` (trunk's routes).
8. **COOP+COEP apps.** §10: "the worker detects it and D explains". No frame message exists to tell D;
   the worker logs only. Needs a `state` reason or a new message (LATER).
9. **Vector file location.** §3 names `protocol/origin-v1-vectors.json`; the brief asked for
   `protocol/vectors/`; the file is `protocol/vectors/origin-v1.json`.
10. **Development origin.** §8.4 says `http://lem.localhost`; `validateOrigin` refuses http (ADR-0002
    D2), so the frames would stay inert. The correction being made upstream (`https://lem.localhost`
    with a local CA) is what this code needs.
11. **Hashed, immutable assets** (§9.3). There is no build step for the runtime, so its files are
    served by name, `no-cache`, under `/__bitbang__/` on both kinds of label host. The dashboard's
    Vite assets are hashed and immutable.

## B. Readings taken where ADR-0003 is silent

- **Frames act only as direct children of the top** (`parent === top`), at their entry path
  (`/__bb/start` for apps, `/__bb/term` for terminals), on `https:`, at the configured port.
- **`prepare` ends any connection the frame still has** and makes a fresh certificate; an `offer` is
  taken only for the certificate just reported, once.
- **Relay-only in the frame**: `iceTransportPolicy: "relay"` and a filter dropping any non-relay
  local candidate.
- **D's reconnect cap** counts reconnects only (the first connection is free); a click and a
  CP-relayed `connection.closed` other than `revoked` are reconnects; `revoked` never reconnects.
- **Unattributed responses keep no cookies.** §6.2 says unattributed requests carry none; their
  `Set-Cookie` is dropped too, so another origin cannot plant cookies in an app's jar.
- **Shim admission.** In each policy restricting scripts, the effective directive gets the app's own
  nonce on our tags if it has one, else the preamble's hash (unless the directive allows inline
  script without hashes/nonces: a hash would switch `'unsafe-inline'` off) and the two exact shim
  URLs. A `'strict-dynamic'` policy without a nonce ignores host sources, so the shim does not load
  there: a B-12 case, recorded.
- **Same-origin new-tab links and popups** open in the content frame (a top-level load would get the
  refusal page); cross-origin links get `target=_blank rel="noopener noreferrer"`.
- **`/v1/me` origin check** (A3) and the tenant come only from `/v1/me`, never from storage.

## C. Findings

- **xterm 5.5.0 does not strip ESC from pasted text** in bracketed-paste mode (`lib/xterm.js`:
  `bracketTextForPaste` only wraps). App. B said it does. `term.js` takes the paste event first and
  removes ESC and every C1 control (U+0080 to U+009F; the 8-bit CSI until step 1a) before
  `term.paste`.
- **xterm 5.5.0 turns Ctrl+V into `^V` and cancels the keydown**, so on Linux and Windows the
  browser never pasted (Ctrl+Shift+V, Shift+Insert, Cmd+V and the context menu did). `term.js`
  leaves Ctrl+V to the browser off a Mac (`attachCustomKeyEventHandler`), and Ctrl+C while text is
  selected, which copies and clears the selection (Windows Terminal's rule). `terminal.spec.ts`
  presses each key against the real clipboard on Chromium.
- **xterm 5.5.0 sends a bare CR for Enter, Shift+Enter and Ctrl+Enter** (`lib/xterm.js`,
  `evaluateKeyboardEvent` case 13: `altKey ? ESC CR : CR`), so Shift+Enter submitted in Claude Code
  instead of adding a line. `term.js` sends ESC CR for Shift+Enter (not during an IME composition),
  the sequence Claude Code's `/terminal-setup` binds in VS Code. Checked against tmux 3.3a with Lem's
  `tmux.conf`: ESC CR reaches the pane unchanged; a CSI u `ESC[13;2u` (or `ESC[27;2;13~`) reaches it
  only when the pane's program asked for modifyOtherKeys or `extended-keys` is `always`, and is
  dropped otherwise, so `tmux.conf` is unchanged. herdr re-encodes keys and needs 0.9.3 or later
  for an ESC-prefixed Shift+Enter (its #4751). Ctrl+Enter stays CR. xterm's kitty keyboard
  protocol (`vtExtensions.kittyKeyboard`) is on its 6.1 betas only; tmux does not relay it anyway.
  `terminal.spec.ts` checks the bytes of each Enter at the fake host.
- **Program copy (OSC 52) never reached the browser** (2026-12-04; fixed the same day by the
  engine, next finding). Lem's tmux runs with
  `set-clipboard` off, which drops a pane's OSC 52, and the frame had no handler either. herdr
  (copy-on-select and mouse capture on by default) writes a plain OSC 52 and shows "copied to
  clipboard", so a drag in herdr looked like a copy and copied nothing. Measured in containers on
  tmux 3.2a (Ubuntu 22.04, AlmaLinux 9), 3.3a (Debian 12) and 3.5a (Debian 13), with a second pane
  flooding OSC 52 queries while the first copied 300 times:
  - `set-clipboard off`: nothing forwarded, no buffer, no query answered;
  - `on`: forwarded to the attached client (`TERM=xterm-256color` matches the default
    `xterm*:clipboard` feature), kept as a paste buffer, and every query answered with the newest
    one: the other pane's copies (all replies carried text); tmux's own copy mode's copies too;
  - `on` with `set-hook -g pane-set-clipboard delete-buffer` (and `pane-mode-changed`): no buffer
    left and a single query after a copy gets nothing, but the flooding pane still read 70 to 350
    texts (the hook is queued; queries read in the same turn of the event loop come first).

  - DCS passthrough (`ESC P tmux; ESC ]52;c;... BEL ESC \`) with `set-clipboard off`: on 3.2a
    (no `allow-passthrough` option; it is always on) the wrapped set and query reached the client
    attached to that session, not a client attached to another session, and no buffer was kept;
    on 3.3a and 3.5a nothing passed with `allow-passthrough` at its default (off), and both
    passed with it on (again only to that session's client, no buffer).

  So `set-clipboard` stays off on every version (ADR-0003 §7). A program that wraps its copy
  reaches the frame on 3.2a, under the frame's and dashboard's rules; a plain one now reaches it
  through the engine (next finding). `allow-passthrough on` from 3.3 would carry only programs
  that wrap; it stays off. Option-drag on a Mac is not
  broken: with `macOptionClickForcesSelection`, xterm 5.5.0 makes it a line selection (not a
  block) and sends no mouse reports while it lasts; `copy.spec.ts` checks it. Browsers: Chromium
  writes when
  the document has focus; Firefox wants transient activation (keydown or mousedown, about 5 s);
  WebKit wants a gesture. A refused write shows a Copy button in the frame.
- **Program copy through the engine** (2026-12-04, ADR-0003 §7 "How a copy leaves tmux"). The
  engine reads the panes' raw output itself and forwards only OSC 52 sets, so tmux never stores or
  answers anything. Two ways to see a pane's raw output were measured, in containers on tmux 3.2a
  (Ubuntu 22.04 and AlmaLinux 9), 3.3a (Debian 12) and 3.5a (Debian 13), with Lem's `tmux.conf`,
  by a probe driving the server (a Go program; an ordinary client in a PTY where one matters):
  `pipe-pane -O` and a control-mode client (`tmux -C attach-session`, `%output`).
  - *Verbatim, every version, both ways:* with `set-clipboard off` each carried the pane's bytes
    unchanged: an OSC 52 set ended by BEL and by ST, a query, a DCS-wrapped set, a set written in
    two parts 300 ms apart, a 140 KB set, and UTF-8 U+009D/U+009C. tmux kept no paste buffer.
  - *Panes (control mode), every version:* `%output` came for the initial pane, a split, a window
    not shown, and a pane made after the client attached (pane IDs are not reused), and for a
    window linked in from another session (which the session then shows anyway); never for a pane
    of another session.
  - *Size:* with an ordinary client at 100x30, a control client (with `ignore-size` or without)
    left the window 100x30. The engine passes `ignore-size` all the same.
  - *Lifecycle, every version:* the client is gone 3 to 5 ms after its stdin closes (the engine
    ending it), and 4 to 7 ms after the process holding its pipes is killed (an engine crash or
    restart: no stray process, nothing for a later engine to clean up; the tmux server lives on and
    a new engine starts its own client at the next attach). An ordinary client detaching does not
    touch it. `switch-client -c <it> -t <other>`, which any process with the socket can run, moves
    it and tmux says so (`%session-changed $1 <other>`): the engine then ends it, so another
    session's copies never reach this terminal (`TestWatchCopiesSwitchedAway`). `detach-client -s`
    and `kill-session` end it with `%exit`; an absent session gives `%error` and an exit.
  - *pipe-pane:* one pipe per pane, and a second `pipe-pane` closes the first: a user's own
    logging pipe would end the engine's and the engine's theirs (`-o` toggles an open pipe off).
  - *Heavy output* (100 MB printed in a pane, an ordinary client attached and read; ms, and the
    server's peak RSS where it grows):

    | | 3.2a Ubuntu | 3.2a Alma | 3.3a | 3.5a |
    |---|---|---|---|---|
    | nothing else | 3186 | 3364 | 3351 | 3504 |
    | control client, read at once | 11052 | 11120 | 10985 | 9367 |
    | control client, read at 2 MiB/s (`pause-after=1`, continued) | 4089 | 4076 | 4182 | 3933 |
    | control client never read, `pause-after=1` | 3233, 40 MB | 3353, 40 MB | 3400, 40 MB | 3580, 51 MB |
    | control client never read, no `pause-after` | 3471, 137 MB | 3477, 136 MB | 3398, 141 MB | 3722, 148 MB |
    | `pipe-pane -O` to `cat >/dev/null` | 3519 | 3506 | 3510 | 3650 |
    | `pipe-pane -O` to a reader that never reads | 3468, 114 MB | 3418, 114 MB | 3486, 114 MB | 3565, 119 MB |

    With colour (lines of SGR runs, 100 MB): nothing else 8209, 8271, 8580, 8908 ms; read at once
    16439, 16593, 16844, 15494; read at 2 MiB/s 9394, 9670, 9953, 10253. tmux escapes each byte it
    sends a control client with one `printf` on its one thread (`control_append_data`, the same in
    all three versions), so reading as fast as tmux writes costs 2.7 to 3.5 times the print (1.7 to 2 with colour), and
    every other pane on the server shares that thread; at 2 MiB/s it costs 1.12 to 1.28 (1.14 to
    1.17 with colour), and the server's peak RSS during such a print is 65 to 76 MB (9 to 13
    without): it holds up to 1 s of the pane's output for the client before pausing it, each time
    it is continued. Without `pause-after` it holds all of it (up to 300 s, then drops the client);
    a `pipe-pane` reader that stops reading makes tmux hold all of it, without bound. tmux checks
    the age when a pane writes and as it sends what it holds (`control_check_age`): after a print
    that outran the client, it still holds up to 1 s of it, queued before anything the pane writes
    next, and once the oldest is 1 s old the pane is paused and all of it discarded. So output in
    about the second after such a print is lost to the engine, a copy in it included; later output
    is not (`TestTerminalProgramCopyUnderFlood`).
  - *tmux's flow control:* with only control clients attached and all of them behind, tmux stops
    reading the pane (`server_client_check_pane_buffer`, the same in all three versions): the
    program blocks, and `pause-after` never fires as no new output arrives (3.2a, no ordinary
    client, the reader stalled 3 s: the pane held, then 355 MB delivered when reading resumed, no
    `%pause`; on 3.3a and 3.5a the same run happened to pause first). With an ordinary client
    attached it never stops. So the engine runs its client only while at least one browser
    attachment is open, whose own client is attached: only around an attach or a detach is it
    alone, and then it is reading.
  - *Choice: control mode* (superseded 2026-12-05 by pipe-pane: "Program copy without control
    mode" below). It needs no helper process, no shell command line and no fifo or socket
    that another process could write fake copies into; its argv is fixed; it collides with no
    `pipe-pane` of the user's; it covers every pane and window of the session, made before or after,
    with no hooks; it ends with the engine; and with `pause-after` what tmux holds for it is bounded
    (about 1 s of output). Its cost is the per-byte escape, bounded by the 2 MiB/s read.

  The engine's side: `osc52.Scanner` (a state machine per pane, following tmux's `input.c` on what
  is an OSC: ESC leaves any string but a DCS, CAN and SUB abort; stricter where it differs; no
  8-bit C1 forms, which tmux does not take either), `osc52.Extractor` (64 panes, the least recently
  fed forgotten first, 1 MiB of base64 in progress across them, each set at most 136 536 bytes of
  base64; a scanner outside a set holds nothing), `tmux.WatchCopies` (the client, its line reader:
  a line longer than 64 KiB is read in pieces, never whole), the Manager's per-terminal watch and
  delivery (`copies.go`: four a second, a burst of four; ended with the last attachment that takes
  copies, at `terminal.stop`, at the lease's revocation and at Close), and `attach.Stream.Copy` (a
  VT state tracker over the attach client's output, so a copy goes in between sequences; one copy
  held at most, for 1 s; none past 1 MiB of unread output). The copy itself is an OSC 52 in the
  terminal's output, tag 1.

  Review of PR #181 (2026-12-04), and what changed:
  - *Everyone paid for the watch.* Every attachment started one, whatever its browser decided, so a
    machine whose user never wanted program copies paid the flood cost above. Now a terminal SYN
    may say `"copy":false` (the frame sends it when this browser has program copy Off for the
    machine), and the engine watches a terminal only while one of its attachments takes copies; the
    others are handed none (`TestTerminalProgramCopyDeclined`, SECURE: no control client). Ask first
    still takes them: the question only appears once a copy reaches the frame. `WATCH_WHEN_ASKING`
    in `term.js` is the one constant that would make it opt-in. The machine page's setting is
    three-way, in the same per-user, per-machine key (`'asked'`, `'allow'`, `'off'`), and shows once
    an engine says `"copy":true` in its SYN reply (the frame tells the dashboard,
    `copy_supported`). Off answers a frame's ask with no (an engine that ignores the member, v0.1.4,
    can still send copies) and takes effect for the watch at the next attachment.
  - *Copies from panes no one sees.* Every pane of the session was watched, but with `status` off a
    window made with prefix-c is invisible: a background `ssh` or `tail -f` there could replace the
    clipboard while the user typed in the window shown. Now each copy, after the rate, costs one
    `list-panes -t =lem-<id>: -F '#{pane_id} #{pane_active} #{window_zoomed_flag}'` (fixed argv;
    the pane ID tmux named, validated) and goes only if its pane is in the current window and not
    behind another's zoom (`TestPaneVisible`, `TestTerminalProgramCopyVisibleOnly`, SECURE). The
    window shown at the check decides (a switch between the copy and the check goes either way; a
    dropped copy is the safe side). Tracking `%session-window-changed` and `%layout-change` instead
    would need a parse of tmux's layout strings and still race the same way. The note above that a
    linked or hidden window's `%output` arrives stands: the engine now drops their copies.
  - *Revocation.* The attachment's end (FIN, stop, revocation: the lease's Done) removes it from
    the watch, and the last removes the client (`TestTerminalProgramCopyRevoked`, SECURE).
  - *Before tmux 3.2* there is no `pause-after`; the engine reads `tmux -V` once (the provider's
    cached version), carries no copies there and does not advertise them, instead of retrying a
    client that fails forever.
  - *The VT tracker* was a reduction of xterm.js's parser; it is now a port of xterm.js 5.5.0's
    `VT500_TRANSITION_TABLE` (states, the C1 "anywhere" transitions from every state, ESC DEL
    ignored in an escape, OSC and DCS ended by ESC going on to ESCAPE) and of its UTF-8 decoder
    (overlong forms, surrogates, U+FEFF dropped; a broken sequence's byte read afresh).
    `TestVTMatchesXterm` reads the table out of the vendored `lib/xterm.js` and compares every
    state and code (SECURE), so a later xterm.js that changes it fails the test.
  - *The log* of a watch that keeps ending (a stalled client's write deadline, tmux restarting) is
    one line per 10 minutes per terminal, with a count of the ends not logged.

  Cost, and a tmux abort (2026-12-04, v0.1.6; `latency_test.go`, opt-in with `LEM_LATENCY=1`):
  - *tmux aborts when a control client leaves by its pipes.* tmux 3.2 to 3.5 (read in 3.2a, 3.3a
    and 3.5a; reproduced on 3.3a) exits with `fatal: not enough data` in `control.c`, taking every
    session, when a control client that holds output it has not written sees its stdin end
    (`control_error_callback`, or `detach-client`, or a write that fails with `EPIPE`) while a pane
    it reads prints and an ordinary client keeps that pane read: the pane's next read takes the
    "ignore" path for the leaving client and moves its offsets past the output it still holds, and
    the next `control_write_pending` reads past the end. Reproduced within about 30 ends of a
    client (the engine's watch, or a plain `tmux -C`, output to `/dev/null`) under a TUI redrawing
    at 500 KB/s; never with `no-output`. v0.1.5 ended its watch by closing the client's stdin, so a
    closed tab or a reconnect while a program printed heavily could take the server. A killed
    client is safe as long as its pipes stay whole: the server drops it (`server_client_lost`,
    `control_stop` frees what it holds) and then closes its own copies of them. So the pipes must
    outlast the server's hold, which the engine cannot promise if it dies (its ends close with it).
    The client therefore runs under a keeper, `/bin/sh -c` with a fixed script (`copyKeeper`): it
    starts the client with the pipes as its stdin and stdout, holds a copy of the engine's end of
    each, and waits on a life pipe from the engine; when that ends (the watch ends, or the engine
    dies however it dies) it kills the client, reads its stdout to EOF (the server's copy closed),
    and only then exits, closing the last of them. It ignores SIGHUP, SIGINT and SIGTERM from its
    first line, so a service manager's stop (SIGTERM to the whole cgroup; the client leaves by its
    own clean `MSG_EXITING`) does not take it before the client; the client is started from a
    subshell that takes HUP and TERM again and then becomes the client, so `$!` is the client
    (`TestCopyKeeper`, under dash and bash; a shell without job control starts it with INT ignored,
    which tmux sets a handler for anyway). The keeper is the leader of its own process group, the
    client in it, so a signal to the engine's group (launchd's when the engine's job ends, Ctrl-C at
    a foreground `lem engine run`) reaches neither, and the life pipe ends them. Should the keeper
    be killed alone (the OOM killer, a stray `SIGKILL`), the engine kills its group, the client, and
    keeps its own ends open, reading the client's stdout, until it ends, however long that takes;
    it never closes them first (the watch returns after 5 s at most, the read left to a goroutine: `TestWatchCopiesEndBounded`). `TestWatchCopiesEndsClientByKill` (a stand-in client records
    whether its stdin ended), `TestWatchCopiesKeeperHoldsPipes`, `TestTerminalProgramCopyEngineKilled`
    (by default: an engine stand-in killed three times, its client gone and the server up within
    3 s).
  - *Measured* (`TestTerminalProgramCopyEndsStress`, `LEM_COPY_STRESS=<n>`: a 1 MB/s redraw and a
    500 KB/s split, a browser attached; each round ends a watch, kills an engine stand-in running
    one with SIGKILL, and stops another with SIGTERM to its process group and its keeper's; since
    v0.1.6's hardening it also kills a watch's keeper alone and sends SIGINT to a stand-in's
    process group alone; it fails if the server goes or a client outlives its engine by 3 s). With
    the engine holding the pipes alone (v0.1.5's way once the engine dies): no abort in 200 kills,
    but 124 clients left attached for good (tmux never finishes the exit of a control client whose
    stdout broke). With the client holding copies of the pipes and `PR_SET_PDEATHSIG` `SIGKILL`:
    the server aborted once in about 800 kills (the pipes break as the client dies, racing its
    socket). With `PR_SET_PDEATHSIG` alone: once in about 300. With the keeper: no abort and no
    client left in 900 ends, 900 kills and 900 stops; with its trap first, its own process group
    and the engine's drain, none in 620 rounds of all five ways (two runs of 310). Left: a `SIGKILL` of the keeper
    and the client together (a whole-group kill: systemd's after 90 s of a stop that hangs, a group
    OOM kill) races as the two above do; a `SIGTERM` in the shell's start-up, before its first line,
    takes the keeper before there is a client. On macOS no launchd run was made: that its signal to
    the engine's group misses the keeper is reasoned from `setpgid`, not observed.
  - *tmux escapes every byte it sends a control client* with one `printf`, so the watch doubled the
    server's CPU on any output (500 KB/s: 9.7% of a core against 20.5%) and added 1 to 3 ms to
    keystroke echo at p95 under load. The watch now reads the panes only from its start and for
    4 s after an input of an attachment that takes copies (the frame's 3 s and a second); otherwise
    they are paused for it (`refresh-client -A '%N:pause'`), and a viewer that only watches costs
    what it costs without copies. Mouse motion and the wheel, xterm.js's replies to queries (cursor
    position, device attributes, modes, window, colours, its name) and focus reports do not count
    as input, as they do not in the frame (`TestUserInput`). An input that finds the panes paused
    continues them and waits for tmux's reply (100 ms at most) before it is written; so does any
    input until those replies are read. A continued pane goes on from now: what it printed while
    paused is never read (`TestWatchCopiesGate`, `TestTerminalProgramCopyAfterIdle`, SECURE).
    While someone types into a pane that redraws heavily the cost remains.
  - *The engine's rate reader spun* once its bucket drained, reading about two bytes per call: 0.9
    of a core while a pane printed faster than 2 MiB/s. It waits for 8 KiB of tokens now.
- **Program copy without control mode** (2026-12-05, after v0.1.6; ADR-0003 §7 amended). The
  engine no longer runs a tmux control client at all: it reads the panes through `pipe-pane`.
  Everything above the transport stays: the OSC 52 scanner, the input window, the sinks, no copies
  for guests, the typist pause, only the window shown, the rate, the per-copy check.
  - *Why.* Three distinct ways a control client kills the tmux server, and every session with it,
    were found in two weeks, each on the versions Lem's users run (Debian 12's 3.3a, Debian 13's
    3.5a, Ubuntu's 3.2a and 3.4):
    1. *"not enough data"* (`fatalx` in `control.c`, 3.2 to 3.5): a control client that holds
       output it has not written leaves by its pipes while a pane prints (v0.1.6's keeper, above,
       worked around it).
    2. *A notification to a client still identifying* (tmux issue 4980, fixed in 3.7 by
       e5a2a25faf): `CLIENT_CONTROL` is set at `MSG_IDENTIFY_FLAGS`, the client's
       `control_state` only at `MSG_IDENTIFY_DONE`; any notification for every control client in
       between (`%sessions-changed` from another terminal's create or stop, `%client-detached`
       from a browser tab closing) dereferences NULL in `control_write`. This took the probe
       lane's server in CI (run 47542805591, SIGSEGV on 3.3a; gdb in a container showed
       `control_state` NULL). A fence in the engine (PR #194) narrowed it but cannot cover the
       user's own tmux commands.
    3. *A client that leaves while identifying* (`control_stop`, 3.2 to 3.6b; tmux issue 5004,
       fixed in 3.7 by 31c93c483a, which returns early when `control_state` is NULL):
       `server_client_lost` frees through the same NULL. A process
       that sends `MSG_IDENTIFY_FLAGS` with `CLIENT_CONTROL` and closes its socket takes the
       server every time (measured: 3.2a, 3.3a, 3.5a and 3.6a gone, SIGSEGV; 3.7 and 3.8 alive);
       an engine's watch killed at its start could do the same.
    No control client, none of the three can be reached through Lem.
  - *Measured* (containers, tmux 3.2a, 3.3a, 3.4, 3.5a, 3.6a, 3.7a and 3.8 built from source,
    Lem's `tmux.conf`): with `set-clipboard off` a pipe carries the pane's bytes verbatim (a plain
    OSC 52 set and the DCS-wrapped one; tmux keeps no buffer). Opening or closing a pipe sends no
    notification to anyone. An open is one tmux command, 2.9 to 3.3 ms median, 4 to 5 ms p99, and
    tmux sets the pipe and its offset before the command returns: 300 of 300 sets printed right
    after an open returned were read, every version. tmux's CPU with a pipe read at once is within
    noise of without (+3 to +11% on 20 MB). tmux expands formats in a pipe's command (`#{pane_id}`
    is expanded). A reader that stops makes tmux hold the pane's output without bound (+52 MB RSS
    for 50 MB printed, not returned to the OS), and an exited pane is destroyed only once its
    pipe's buffer drains. A reader gone: `cat` dies at its next write (`EPIPE`), and tmux closes
    the pipe. A pane closed: the reader sees EOF. `pipe-pane -o` over an open pipe closes it (so it
    is no guard). A new split has no pipe. The source (3.5a `cmd-pipe-pane.c`, `window.c`) has one
    fatal path, `bufferevent_new` failing (out of memory); no NULL path was found.
    `stress.sh` (each round: a session with a guarded pipe, an attached client, a flood and a set,
    three closes and opens, copy mode with a copy, a split, a window, `select-*`, a pane killed,
    the previous round's `cat`s killed, a reader killed, the oldest session killed with its pipes
    open, a detach; every tmux command under a 10 s timeout), 5000 rounds on each of the seven
    versions: the server lived on every one, with 23488 to 24999 pipes opened per version. Command
    clients that hung and were killed at 10 s: 0 on 3.2a, 305 to 443 on 3.3a and later. Such a hang
    reproduces with no pipe at all; the engine runs every tmux command with a timeout.
    `TestTerminalProgramCopyEndsStress` (opt-in, `LEM_COPY_STRESS=<n>`: a 1 MB/s redraw and a
    500 KB/s split, a browser attached, the user's own copy mode, split, window and detach between
    each way a watch ends: its context, a pipe's `cat` killed, an engine stand-in killed, its group
    sent SIGTERM, and SIGINT), 300 rounds on each of the seven versions: the server lived, and no
    pipe outlived its engine by 3 s.
    After the review fixes (the command that never waits, below), again on 3.2a, 3.5a and 3.8:
    `stress.sh` with that command (its first spelling, `exec cat 3<>F >F 3<&-`, the same under
    dash) and a reader that holds the FIFO first, 1000 rounds each, the
    server lived, 5000 pipes opened each, no `cat` and no pipe's shell left, no file made in the
    FIFO directory (one pane still flagged `pane_pipe` on 3.2a and 3.5a, its `cat` gone: tmux
    sees a pipe's end only at its next write after it); `TestTerminalProgramCopyEndsStress`, 150
    rounds each, no pipe outlived its engine.
  - *The design* (`tmux/copies.go`). The window opens on an input that finds it closed (an
    attachment's arrival counts as one: the Manager gives the watch an input when an attachment's
    arrival started it, and only then; a watch started again, as the last typist leaves or after
    it failed, waits for the next input): the engine lists the panes of the window the session
    shows (`list-panes -t =lem-<id>:`) and opens a pipe on each that has none, one after the
    other, and the input waits for that (300 ms at most) before it is written. While it is open,
    the panes are listed again 250 ms after an input (once for the inputs meanwhile), so a split
    or window an input made or chose is read from then on, and a pane no longer in the window
    shown (another window chosen, the pane moved to another session or window) loses the
    engine's pipe; a copy a program prints within that 250 ms of its pane's making is missed. It
    closes 4 s after the last input. Only the window shown is piped (64 pipes at most), so the
    panes of other windows cost nothing and never keep one of the window shown from its pipe.
    - *The command* is `if-shell -F -t %N '#{?pane_pipe,,1}' "pipe-pane -O -t %N '[ -p FIFO ] &&
      exec 3<>FIFO >FIFO && exec 3<&- && exec cat' ; set-option -p -t %N @lem-copy TOKEN ;
      display-message -p -t %N '#{@lem-copy}'"`: the check and the open in one command (`if-shell` queues its command
      right after itself; `TestCopyOpenGuard`, SECURE), the token (16 random hex digits, also the
      FIFO's name) on the pane, and printed back, so the engine knows the pipe is its own. A close
      is `if-shell -F -t %N '#{==:#{@lem-copy},TOKEN}' "pipe-pane -t %N ; set-option -p -u -t %N
      @lem-copy"`: only a pipe that still carries the engine's token. `%N` is tmux's own pane ID,
      validated; nothing a pane writes, nor its name or title, reaches a command
      (`TestCopyCommands`, SECURE).
    - *The pipe's shell never waits.* A shell that opens a FIFO for writing waits for a reader,
      and while it waits it reads nothing, so tmux holds the pane's output for it without bound
      (measured, 3.2a, 3.5a, 3.8: with `exec cat >FIFO` and no reader the shell sat in `open`, 30
      MB printed grew tmux by 32 MB, and after `pipe-pane` closed the pipe the shell stayed,
      blocked for good). That happens when the engine dies between making the FIFO and the
      shell's open, or when tmux runs an open after the engine gave up on it (2 s): tmux runs a
      command whose client was killed after sending it (measured: a stopped server, the client
      SIGKILLed, the server continued: the command ran, 3 of 3 on each version). So the shell
      opens the FIFO read-write first (fd 3: never blocks), then for writing (a reader is there:
      fd 3), and closes fd 3 before `cat` runs; the engine holds the FIFO open for reading before
      it sends the open, and its reader's own blocking open returns when the shell's comes. With
      the engine there, the bytes reach it; with no reader, `cat` dies at its first write and
      tmux closes the pipe (measured: no shell blocked, pane_pipe 0 after 30 MB, tmux's memory
      unchanged). `[ -p FIFO ]` keeps an open that runs after the engine removed its FIFO from
      making a file there (measured: no file, the pipe closed; the token stays on the pane, and
      the sweep takes it off). `TestSECURECopyCommandNeverWaits` runs the command with no tmux,
      under every shell there (`sh`, `bash`, `dash`, `zsh`), on Linux and on the macOS runner.
      Each redirection is a bare `exec`'s, made for good: macOS's `/bin/sh` (bash 3.2) running
      `exec cat 3<>FIFO >FIFO 3<&-` left a copy of fd 3 open in `cat` (fd 12, saved to restore
      after the "builtin"; `lsof` on the runner), so `cat` was its own reader and never ended.
      Linux's dash and bash 5 do not; only the macOS runner caught it.
    - *The FIFO* is in `copy/` of the engine's own runtime directory: `%t/lem` on Linux,
      `lem-engine.service`'s `RuntimeDirectory=lem` (`0700`), never lem-tmux's, which systemd
      deletes whenever `lem-tmux.service` stops or restarts (`Restart=on-failure` after a crash
      included) while the engine runs on; on macOS `~/.local/lib/lem/run/copy` (the installer's
      directory, from which launchd removes nothing). Each watch's start checks it again and makes
      what is missing: both directories `lstat`ed, real directories of the engine's user,
      `copy/` `0700` exactly and its parent writable by no one else (`TestCopyDir`, SECURE). A
      failure is logged (once in 10 minutes) and not kept: the watch ends, and the Manager starts
      another (2 s, doubling to 30 s), which makes the directory again (`TestCopyDirRecovers`:
      removed between watches, removed under a running one, a file in its place and then not).
      The first check that passes in a process empties it; its path may hold only
      `[A-Za-z0-9/._-]`, and one with anything else carries no copies. The same check (and the
      tmux version) stands behind the SYN reply's `"copy"`: with no usable directory (none, as
      with `XDG_RUNTIME_DIR` unset; a macOS home whose path holds a space) an attachment is told
      `"copy": false` (`TestCopiesSupportedNeedsCopyDir`). A process of the user's
      could write a FIFO there, any pane's, but it can as well write any pane's terminal (the PTY
      is the user's, and tmux reads what is written to it as that pane's output): the FIFO
      carries nothing more trusted than a pane's output, and the engine takes only OSC 52 sets
      from it, through the same scanner and the same checks.
    - *The gate holds in the engine.* A copy is handed on only while the window is open and from
      a pipe the engine is not closing, whatever tmux did with the close: a close can fail (tmux
      command clients that hang were seen on 3.3a and later, below) or run late. A reader still
      reading 500 ms after its pipe's close is ended by the engine (its FIFO opened for writing
      without blocking and a byte written, which ends a read that waits on every platform; on
      darwin Go cannot interrupt a FIFO's read by closing it), so the pipe's `cat` dies at its
      next write and tmux closes the pipe. The watch's end returns only once every reader has
      ended (2 s for them to end with their pipes, then the engine ends the rest, and 2 s again):
      with every close failing, no copy after the window, and no reader, FIFO or token left
      (`TestWatchCopiesCloseFails`, SECURE).
    - *The user's pipes.* A pane with a pipe and no token is the user's: never replaced, never
      closed, and its copies are not carried while it is there (`TestWatchCopiesUserPipe`,
      SECURE). The engine's token comes off the pane as soon as its reader sees the end, whoever
      ended the pipe, so a user's pipe opened over the engine's (`pipe-pane` without `-o` closes
      the one there) never carries the engine's token and is never taken for an earlier
      engine's; so is the token of a reader the engine ended itself (its close did not happen:
      only the token comes off, never the pipe; `TestWatchCopiesUnblockedUnmarks`, SECURE).
      Should taking it off fail (a tmux client that hangs), the token stays live, so no
      sweep closes the user's pipe that carries it, and each sweep tries again until it is off or
      the pane is gone (`TestWatchCopiesUnmarkFails`, SECURE). One gap is left: between the
      user's `pipe-pane` over the engine's pipe and the engine's reader seeing its end, the pane
      carries the user's pipe and the engine's token, so a close the engine sends in that gap
      (the window's end, a pane leaving the window shown) passes the token's check and closes the
      user's pipe. tmux has no condition on which pipe is there, only on the pane's options; the
      gap is the time the reader takes to see EOF (milliseconds), and the user's pipe-pane
      again opens theirs. The user's `pipe-pane -o` with the engine's pipe there closes the engine's (that
      is what `-o` does) and opens nothing: the engine, seeing its pipe ended by someone else on
      a pane that is still there, opens none on that pane for 30 s, so the user's next
      `pipe-pane -o` opens theirs (`TestWatchCopiesUserToggle`).
    - *Orphans.* The tokens of the engine's live watches are held engine-wide, from before a
      FIFO is made until it is gone. A pipe with any other token is an earlier engine's (one that
      died with its window open), or one whose open or close tmux ran after the engine gave up on
      it: the next watch closes it and opens its own, and the provider's Observe (at the engine's
      start and every reconciliation, 30 s) closes any such pipe on any pane, takes such a token
      off a pane with no pipe, and removes from the FIFO directory what no live watch holds
      (`TestWatchCopiesClosesOrphans`). Two terminals whose sessions show one window
      (`link-window`) leave each other's pipe there be (`TestWatchCopiesLinkedWindow`). An engine
      killed leaves no process for long: each `cat` dies at the pane's next output, and tmux
      closes the pipe (`TestTerminalProgramCopyEngineKilled`).
    - *One engine process runs program copy.* Two engine processes of one user (a `lem engine
      run` by hand beside the service) share Lem's tmux server and the FIFO directory, and each
      would take the other's FIFOs and tokens for an earlier engine's. The directory is held
      under an exclusive `flock` on the directory itself (opened `O_NOFOLLOW|O_DIRECTORY` and
      checked again on the descriptor), taken at the first check that passes and kept for the
      process's life (shared by every Provider in it). The other process tells
      its attachments `"copy": false`, starts no watch, and its sweep touches nothing; it says so
      once in its log, and takes over at its next check once the holder's process has ended (the
      kernel lets the lock go with it). A directory made again under the holder is locked again
      (`TestSECURECopyLockDir`, with no tmux, so the macOS runner checks `flock` on a directory too). A
      process with no usable directory runs no watch, but its sweep still closes an earlier
      engine's pipes and takes off its tokens (`TestSweepWithoutCopyDir`).
      `flock` rather than a subdirectory per process: with subdirectories each sweep would still
      need to know which other processes' tokens are live before closing a pipe, and a lock file
      in the directory would be the sweep's to remove (`TestCopyDirOneEngine`, SECURE, with a
      second process holding the lock).
    - *The window shown.* A pane in another window never gets a pipe
      (`TestWatchCopiesHiddenWindow`, SECURE); a piped pane moved to another session
      (`move-window`, `join-pane`) loses its pipe at the next list (`TestWatchCopiesSwitchedAway`,
      SECURE), and until then the Manager's per-copy check drops what it prints
      (`TestTerminalProgramCopySwitchedAway`, SECURE).
  - *Upgrading from v0.1.5 or v0.1.6.* Those engines' control clients and keepers are in the
    engine's cgroup: `lem-engine.service` sets no `KillMode=` (the default, `control-group`), and
    the client and keeper are the engine's children (`exec.Command`, a process group of their
    own, the same cgroup; read in v0.1.6's `copies.go` and unit). The upgrade's restart sends
    SIGTERM to all of them (the client leaves by its own `MSG_EXITING`; the keeper ignores it and,
    once the engine's life pipe closes, kills the client and drains it), and SIGKILL to what is
    left after `TimeoutStopSec`, before the new engine starts. v0.1.6's stress test measured the
    same two ends (an engine stand-in killed, and its group and the keeper's sent SIGTERM): no
    client outlived its engine in 900 of each. The new engine runs no client. From v0.1.5 (no
    keeper), the client processes go the same way, but tmux may keep the server side of a control
    client whose stdout broke (measured above: 124 in 200 kills): such an entry is the object the
    crashes above need, and it goes only when `lem-tmux.service` restarts. The engine never
    detaches or kills a control client (on tmux before 3.7 that is a crash path itself); at its
    start it lists the clients (`list-clients -F '#{client_control_mode} #{client_pid}'`) and,
    if any is in control mode, says so once in its log, with the remedy (operations/upgrade.md).
    With the FIFOs in the engine's own runtime directory, a `lem-tmux.service` restart no longer
    needs an engine restart for program copy to work again.
  - *Mutants* (each control removed, its guard watched failing): the path not checked, the mode
    not fixed, a symlink followed, the open not guarded, the close not guarded, orphans kept, the
    window never closing, an input not waiting for the open, the end closing nothing; on the new
    transport, guests given copies, no typist pause, a hidden pane's copy carried, no rate, every
    input opening the window. A query is never emitted by the transport (`TestWatchCopies`: an
    extractor that took `?` fails it) and never answered (`TestTerminalCopyQueryUnanswered`).
    After the review of #202, 20 run again on the new code, each caught: the directory's check
    kept from the first watch, a failed `mkfifo` ignored, the directory's mode or symlink not
    checked, its path not checked, the gate left open at delivery, readers never ended, the
    shell's open waiting for a reader, the `[ -p ]` check gone, the sweep gone, no back-off, no
    token taken off at the end, no engine-wide tokens, the window opened at every start
    (transport and Manager), every window piped, a moved pane's pipe kept, a moved pane's copy
    handed on, the open unguarded, the window never closing.
- **The fit addon sizes the grid to its parent's computed box**, padding included under
  `border-box`, so `#terminal`'s 4px padding put the last row 4px past the frame; it is an inset now.
  The workspace's height was `100dvh` minus a fixed header height, which the machine-notices banner
  (every new account has one for 14 days) pushed past the viewport; the signed-in page is `h-dvh` on
  the workspace and the workspace takes what is left. The frame refits on a ResizeObserver.
- **xterm 5.5.0 implements no title report** (`CSI 21 t` has no case in its handler) and refuses
  non-http OSC 8 links itself unless `allowNonHttpProtocols` is set. `windowOptions` all false and
  `term.js`'s scheme filter are therefore second layers today; the O-13 specs guard an xterm
  upgrade. The link filter's mutation removes both layers; there is no title-report mutation.
- **A worker's re-fetch of a navigation loses `Sec-Fetch-Dest: document`** (Chromium sends `empty`,
  mode `navigate`; measured in the harness). Upstream answered top-level documents with
  `respondWith(fetch(req))`, so the server saw a frame-like request and served the start page, not
  the refusal page. The worker now leaves top-level documents to the browser's own fetch (§6.1
  "goes to the network" read literally). *Review 1 (B1):* the same held for Lem's own entry pages:
  the real CP (`internal/cp/serve/serve.go`, `feat/control-live`) serves `/__bb/start`,
  `/__bb/clear` and `/__bb/term` only with `Sec-Fetch-Dest: iframe`, and the worker answered those
  navigations with `fetch(req)` (`dest=empty`), so every later visit and every sign-out clear was
  refused. The worker now answers no reserved path at all; on Firefox, which leaves a navigation the
  worker declined uncontrolled, the start page posts `claim` and the worker calls
  `clients.claim()`. The fake CP mirrors `serve.go`, so the suite fails if the two drift.
- **CSP-sandboxed app documents** (review 1): an app's own HTML served with `sandbox` lacking
  `allow-same-origin` has an opaque origin, but on Firefox (navigations carry no `clientId`) its
  form POST was attributed by referrer, cookies and all. Measured in O-21 with the old attribution
  restored (fake CP log, `RT_DEBUG`): **Firefox** sends that navigation through the worker with the
  referrer trimmed to the bare origin (`https://a<core>.<suffix>/`) even under
  `<meta name=referrer content=unsafe-url>`; **WebKit** bypasses the worker and sends the POST to the
  network, where the CP refuses it (non-GET on a label host); **Chromium** sends it through the
  worker with nothing attributable (no upstream POST, nothing on the network), as the spec's "no
  referrer from an opaque origin" predicts. So remembering sandboxed URLs alone does not close it on
  Firefox: a bare-origin referrer cannot be told from a page of the app at `/`. The worker now:
  (a) never falls back to the referrer when the browser gave a `clientId` that is not its client;
  (b) counts a referrer only if it names a window it controls now; (c) never one naming a URL it
  served with such a sandbox (kept with the jar, at most 500); and (d) adds a policy
  `form-action 'none'` to such a document (without Lem its POST would carry `Origin: null` and no
  SameSite cookies; here it would be refused as unattributed anyway, so nothing an app could rely
  on is lost). O-21 passes on every engine; mutation `sw-sandbox-form-action` (Firefox) kills it;
  `label-sw.test.mjs` covers (a) to (d) separately. **Residual:** a GET navigation from such a
  document, on Firefox, while a page of the app at `/` is open, is attributed (cookies ride);
  per-navigation tokens (LATER) close it.

- **An own `__proto__` does not survive `postMessage`** (structured clone, Chromium): that O-06 case
  is tested on parsed values (`lem-frame.test.mjs`, wire vectors), not through a real frame.
- **External popups are a weak sender for O-04/O-05.** D's COOP `same-origin` is expected to sever
  the opener of a cross-origin popup even when an app frame opened it (not isolated by a test), so
  the popup specs pass on two layers. The specs that carry the mutation evidence use another app's
  frame (`window.top.frames`) as the cross-origin sender, which COOP does not stop.
- **Firefox and WebKit raced init.** The frame dropped a `prepare` that arrived while init's
  WebCrypto host check was still running; messages are now handled in order behind init.
- **A reconnect raced the first `prepare`.** `fp` does not say which `prepare` it answers, and the
  frame reports only its latest. "Relay only" clicked as a tab opened sent a second `prepare` while
  the first one's `fp` was on its way; D bound the permit to that `fp`, the frame answered with the
  second certificate, and D failed the connection ("The frame answered with another certificate";
  e2e `nat.spec.ts` on Chromium under load). D now keeps one `prepare` in flight: a connect meanwhile
  takes its `fp`, whose certificate no permit has named yet, and a reconnect before init waits for
  the first connection, which uses the transport chosen.
- **Harness limits on Firefox** (Playwright, this container): a second connection in one app origin
  (after a reload, or a second tab) gathers no candidates, as `web/tests-runtime/README.md` (Skips) records, so
  O-12, O-15 and the reload spec are `fixme` there; a synthetic paste event's `clipboardData` is ignored, so the paste
  test is skipped there. On WebKit a frame refused by `frame-ancestors` keeps its URL, so O-10 checks
  the document, not the URL.
- **WebKit's style-src refusal on D** (review 1) is Playwright's own: its injected script adds
  `<style>body {}</style>` to the page the first time a locator runs on WebKit (measured: an idle D
  logs nothing for 3 s, a bare `evaluate` adds nothing, the first locator adds it, with no source
  file; D's build creates no style element). D's `style-src 'self'` refuses it, as it should. O-14
  now collects `securitypolicyviolation` in every frame (the event's target names the element) and
  the engines' console lines, and leaves out exactly that element.
- **Defect 6 narrowed, residual stated** in `internal/control/web/app-frame.js`: the `__bitbang`
  globals, the PC handed to the page and the magic stream path are gone; app script still shares the
  connection frame's realm and can reach the PC (§7).
- **The existing e2e harness (`e2e/`, `scripts/e2e.sh`) targets the old bitba.ng flow**
  (`bootstrap.js`, per-device labels, fragment routing). This branch replaces the runtime that flow
  ran, so those specs no longer describe it; the integration task rewrites them. Not run here.
  (Done in the alpha-slice integration: `e2e/tests` now drives the real dashboard, CP and engines;
  `e2e/README.md`.)
- **`internal/control/handler/label.go`** (upstream's label host) still serves upstream's 16-character
  labels and its own asset list; the new CP replaces it. Its Go tests still pass against the edited
  files (they check only script tags they can see).

## D. What the control plane must serve

For `LEM_PUBLIC_ORIGIN` = D (e.g. `https://app.lem.gg`) and `LEM_ORIGIN_SUFFIX` (e.g. `u.lem.gg`).
`internal/cp/serve/serve.go` on `feat/control-live` implements it; the fake CP
(`web/tests-runtime/fakecp/server.mjs`) mirrors that file's rules, headers and refusal page (review
1), and the text below is checked against both. Where the fake still differs: it has no OIDC (sign-in
is one redirect), no database and no signed permits; its build stamp hashes file contents only; it
has test hooks under `/__rt/`. It applies no Origin rule of its own: the fake **host** applies the
engine's (rewrite exact, refuse unsafe-and-foreign).

**D host:** `web/dashboard/dist` (a file if there is one; else `index.html`, spliced, for a path with
no extension, 404 for one with; `/assets/*` immutable), with `Content-Security-Policy: default-src
'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://<D host>;
frame-src https://*.<suffix>[:port]; worker-src 'none'; object-src 'none'; base-uri 'none';
form-action 'self'; frame-ancestors 'none'`, `Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Resource-Policy: same-origin`, `nosniff`, `Referrer-Policy: same-origin`, and
`Permissions-Policy: camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(),
payment=()`. API used by D: `GET /v1/me`, `GET /v1/machines`, `GET /v1/machines/{id}/resources`,
`POST /v1/connections` (201), `POST /v1/operations` (202, results as signaling `operation.result`
by the document's key), `POST /v1/enrollments/lookup`, `POST /v1/enrollments/approve` (204;
`reauth_required` → step-up), `POST /auth/logout` (204, empty body, sent with `keepalive`),
`GET /auth/login?return_to=`, `GET /auth/step-up?return_to=`, and `wss://<D>/v1/signaling`
(cookie + exact Origin). **New for the CP:** `me.response` should carry `session_id` (the store's
`Session.SID`); until it does, a pending logout cannot be told from a newer session and is retried
as before (bounded).

**Label hosts** (`^[ar][a-z2-7]{20}\.<suffix>$`, lowercased, port stripped; `protocol.IsOriginHost`):
ignore cookies; refuse (403, the static refusal page, `default-src 'none'; frame-ancestors 'none'`,
`no-store`, `Referrer-Policy: no-referrer`) any method but GET and HEAD, any entry page requested
without `Sec-Fetch-Dest: iframe`, and anything not listed below; a request with `Service-Worker:
script` gets a script only on an a-host, at exactly `/__bitbang__/label-sw.js`, no query, with
`Service-Worker-Allowed: /`. Runtime files carry `Cross-Origin-Resource-Policy: same-origin`,
`no-cache` and the build as `ETag`.

- **a-hosts:** `/__bb/start` → `label-start.html` (`script-src 'self'; frame-src 'self';
  frame-ancestors <D>`, `Referrer-Policy: same-origin`, `Origin-Agent-Cluster: ?1`); `/__bb/clear` →
  `clear.html` (`script-src 'self'; frame-ancestors <D>`); `/__bitbang__/` + `label-sw.js runtime-common.js
  app-frame.js connection.js lem-frame.js lem-label.js lem-config.js lem-protocol.js lem-wire.js
  lem-wire-frame.js device-shim.js ws-shim.js clear.js`; any other path outside `/__bb/` → the start page.
- **r-hosts:** `/__bb/term` → `term.html` (`default-src 'none'; script-src 'self'; style-src 'self'
  'unsafe-inline'; font-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors <D>`,
  `Origin-Agent-Cluster: ?1`); `/__bitbang__/` + `term.js keybar.js term.css connection.js lem-frame.js
  lem-label.js lem-config.js lem-protocol.js lem-wire.js lem-wire-frame.js
  vendor/xterm-6.0.0/lib/xterm.js vendor/xterm-6.0.0/css/xterm.css
  vendor/addon-fit-0.11.0/lib/addon-fit.js vendor/addon-webgl-0.19.0/lib/addon-webgl.js
  vendor/addon-search-0.16.0/lib/addon-search.js vendor/addon-web-links-0.12.0/lib/addon-web-links.js
  vendor/addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js` (terminal stage 1a: xterm.js
  5.5.0 and addon-fit 0.10.0 until then; stage 1b added the last three); nothing else.

Entry pages carry `Origin-Agent-Cluster: ?1`, `nosniff`, `no-cache`, and the start page
`Referrer-Policy: same-origin`. Runtime files are served spliced (A4). Relaying: by `cid` to the opening socket only,
as `docs/protocol/messages.md` says; `connection.closed` from the host is relayed (D reconnects).

## E0. Against the agent-transport workstream's notes and the Origin ruling

Matches `feat/agent-transport`: HP verified (by D) before the frame answers; `session.hello{cid}`
first, then `connect{version:4}`; SYNs carry `resource`, `terminal` with `mode:"control"`; header
names are lower-cased, so unique case-insensitively; a `stream_reset` (any code, `not_found`
included) ends that stream only; none of the legacy fields or stream types are sent.

**Origin, per the coordinator's ruling** (ADR-0003 §6.2 being amended on `feat/agent-resources`):
an attributed unsafe HTTP request and every WebSocket open carry the page's real origin
(`https://a<core>.<suffix>`, the connection frame's `location.origin`; the frames keep
`allow-same-origin`, so it is never `null`); GETs and unattributed requests carry none (nothing is
synthesised: the worker never sees the browser's own `Origin`); a same-origin referrer is forwarded
as `Referer`. The engine rewrites both to the upstream's origin and refuses an unsafe method or
WebSocket open whose `Origin` is present and different. The fake host applies the same rule, and
the `Origin:` spec (with mutation `true-origin`) checks it. This replaces this branch's first
reading (the frame sent the upstream's literal authority, and `null` for unattributed requests).

**Method overrides** (trunk's §6.2 amendment): the frame counts a request carrying
`X-HTTP-Method-Override`, `X-Method-Override` or `X-HTTP-Method` as unsafe, so it carries `Origin`
like any other unsafe request (spec `Origin:`, mutation `method-override-unsafe`).

## E. What the engine must do

Speak the contract's `connection.*` messages; build the PC only after the permit checks, relay-only
when `trn` or `transport` says `relay`; sign `M_host` over the offer's single sha-256 fingerprint;
check `fp_B` against `cnf` before `SetRemoteDescription` and the peer certificate after DTLS; create
one data channel and send the stream-0 handshake of A5 first; answer SYNs per A6, admitting each
against the lease (only the permit's resource, kind and action); reply to a websocket SYN with
`{protocol}`; send `connection.closed` when it ends an established connection. The fake host
(`web/tests-runtime/fakehost`) does all of this except permit verification.

## E1. Sign-out bookkeeping and the reconnect limiter

- **Two markers** (reviews 1 and 2). `lem.logout-pending.v1` is written first, bound to the
  session it is for: `me.response`'s new optional `session_id` (the CP's store session ID, never the
  cookie nor derived from it). Before each retry D asks `/v1/me`: no session left → the marker goes;
  a different `session_id` (a sign-in since, a bookmarked `/auth/login` included) → the marker goes
  and nothing is sent, so a retry never ends a newer session; the same session (or a CP that sends
  no `session_id`, where D cannot tell) → the logout is sent again. The marker also goes on 204 or
  401, on a final 4xx (anything but 408 and 429), and after **5 attempts** in all
  (`MAX_LOGOUT_ATTEMPTS`); a give-up shows "Lem did not confirm the sign-out (…)" and the next load
  is signed in again. Retries run on load, `pageshow`, `resume`, `visibilitychange` and before the
  Sign in link proceeds.
- **Integration: `session_id` and the logout request** (contract changes, alpha-slice
  integration). The real CP's `session_id` is not the store's session ID but a discriminator: a
  truncated SHA-256 of the session's SID under a domain tag (`sd_` + 20 characters,
  `auth.SessionDiscriminator`), stable for the session, different across sessions. The SID is what
  the session's permits carry, so anyone holding one (the engine included) can compute it: it
  is not a secret. It is not in the cookie, and nothing looks a session up by it. The marker alone did not
  keep a newer session safe: a logout carries whatever cookie is in the jar when it leaves, so one
  decided for S1 that leaves after a sign-in of the same user (a request held or late, or a retry
  while `/v1/me` could not answer) ended S2 (the end-to-end spec that holds the sign-out's request
  showed it). Every logout is now `POST /auth/logout?session={session_id}`; when the cookie's live
  session is another one the CP revokes and clears nothing and answers **409 `conflict`**, which D
  treats as another session (the marker goes). An unbound logout behaves as before. A bound logout
  sends no clearing `Set-Cookie` (Go review 1, N6): a late 204 for the old session would otherwise
  clear the cookie of a sign-in made meanwhile in that browser; the revoked cookie left in the jar is
  inert.
- **Integration: a streamed request body in credit-sized pieces** (defect fix, `label-sw.js`).
  WebKit hands a Blob body to the worker's `request.body` reader as one chunk; the worker passed it
  on whole, past the upload credit, and `connection.js`, which resets its 30 s "no response" timer
  per piece, saw no progress while it sent 40 MB or more over the relay (coturn's 10 Mbit/s): the
  upload ended in "Request timeout". Pieces larger than 256 KiB are now cut, as a buffered body is.
- **Pending clears** (`lem.clear-pending.v1`) run in the background once D is interactive, never
  ahead of `/v1/me`, at most 2 at a time (`CLEAR_PARALLEL`). An origin that fails waits 30 s before
  the next try, doubling to at most an hour, across loads (`lem.clear-backoff.v1`); a sign-out
  clears at once regardless. An entry leaves the list when it clears or when the same user opens
  that app again; clearing never logs anyone out. Another user's recorded origins (O-16) are still
  cleared before that user's inventory renders, 2 at a time.
- **`clear.js` reports what it did:** `cleared` only when every deletion finished within its bound
  and caches and `indexedDB.databases()` read back empty; otherwise the new frame message
  `clear_failed`, and D keeps the origin pending. A deletion blocked by a connection still open in
  another page counts as not done. The spec that holds A1's database open from a top-level page of
  A1 is skipped on WebKit: there the top-level page and the framed one have separate IndexedDB
  partitions (measured: the frame's clear succeeded while the probe still listed its own copy), so
  on WebKit the probe-based IndexedDB checks of O-15, O-15b and O-16 see only the probe's partition;
  their `localStorage` checks do see the frame's (the clear-frame spec shows it).
- **A signed-out page keeps clearing, and says what is left.** While any origin is pending, the
  signed-out page retries it after 1 s, doubling to 30 s, for as long as it stays open (forced, not
  lengthening the across-loads backoff), and shows "App data from an app opened here is still in
  this browser … close every Lem tab and window, then open Lem here once more" until none is left
  (a signed-out load retries within a second, whatever the backoff). The count covers every user's
  pending entries in the profile, so the message names no user and no app. Another tab's progress
  arrives as `storage` events, and entries another tab adds start a stopped loop again.
- **The clear and `lem-frames`** (reviews signout-clear-1 S1, -2 M1, S2, S3). Every clear (the
  sign-out's, after its 3 s wait for the tabs; a signed-out page's retry; a load's background
  clear) runs two origins at a time, each pair only if `lem-frames` is free (`ifAvailable`), holding
  it exclusively for that pair alone; a skipped pair stays pending, untried. `Workspace.open` waits
  for its shared lock before it takes an origin off the pending list and frames it, so it waits for
  one pair at most (a refused clear takes 5 s, a blocked one about 2.5 s); meanwhile the machine
  page says "Waiting for sign-out clean-up in this browser". An open that waited gives up if the
  workspace was closed meanwhile (a sign-out here or in another tab), and two clicks share one open.
  Each entry is re-checked as still pending right before its clear. A load clears another user's
  entries without the gate: every signed-in tab of a profile is one user's (one cookie), so no tab
  can be framing them. So a retry never wipes an origin its user has just opened again.
- **Why a clear fails after every frame is gone** (CI, Firefox, O-15). Measured only with
  Playwright's Firefox build (1.65, its Juggler-patched Firefox), never with a stock Firefox: an app
  frame removed while its `indexedDB.open` was in flight left a connection that blocked deleting
  that database (no `blocked` event; the deletion waits). With that tab open it lasted from seconds
  to over 80 s; a reload or navigation of either tab did not free it; closing the tab did, at once.
  Navigating the frame away and waiting for its unload before removing it freed it in 4 of 6 runs,
  so it is no remedy. Chromium and WebKit delete at once. The clear page's `deleteDatabase` cannot
  free it, so it reports `clear_failed`, correctly. That this is the browser and not the
  automation layer is not shown. **Open:** a same-origin `POST` answered with
  `Clear-Site-Data: "storage"` did free it at once in that build (measured outside the harness, below);
  not adopted yet.
- **The specs.** e2e O-15 is strict on every engine: the hostile app writes through an IndexedDB
  connection, a cache and `localStorage` it opened before sign-out, with no open in flight, and the
  sign-out's own clear must leave nothing pending, the origin empty within 5 s with T2 open. O-15c
  keeps opens in flight: Chromium and WebKit stay strict; on Firefox only, the origin may stay
  pending, but the user must be told whenever it holds data, and once T2 is closed the signed-out
  page must finish without a reload.
- **Clear-Site-Data, measured** (Docker, the harness's Playwright image, Firefox 1.65 build,
  HTTPS with D at `app.lem.test` and the app origin at `a….u.lem.test`, one site). After the leak
  was confirmed (a 2 s-bounded `deleteDatabase` failed), the app origin's clear page sent a
  same-origin `POST`; the server checked `Sec-Fetch-Site: same-origin` and `Origin` and answered
  204 with `Clear-Site-Data: "storage"`. `indexedDB.databases()` was empty on the next read, every
  run (4 of 4; `"cache", "storage"` and `"*"` the same), and D's own `localStorage` and IndexedDB
  were untouched. "Freed" means only that `databases()` came back empty: a fresh `open` was not
  tried. Not measured: a sibling app origin, stock Firefox, the other engines; the measurement
  scripts are not in the repository. For the follow-up: only `"storage"`, never `"cookies"` or
  `"*"` (`"cookies"` covers the registrable domain, and D and the app origins are one site, so it
  could clear D's session cookie; the `"*"` run checked D's storage, not its cookies); a same-origin
  `POST` the clear page sends, never the `/__bb/clear` navigation response (any site could navigate
  a user there); then the clear page's read-back again.
- **The reconnect limiter** (3 per resource per 5 minutes, N-30, O-17) is in memory per
  `Workspace`: a reload or a second tab starts with a fresh 3. Only D decides to reconnect, so a
  hostile frame cannot reset it; the bound is per document, not per profile.

## F. O-rows: covered here, and left for the integration task

Covered against the fakes (`web/tests-runtime/tests/specs/`, Chromium; most also on Firefox and
WebKit), or in unit tests: O-01 (Go and Node vectors), O-02, O-03, O-04, O-05, O-06 (browser plus
`lem-frame.test.mjs`), O-07 (frame-built SYNs), O-08, O-09, O-10, O-11, O-12, O-13, O-14, O-15,
O-15b, O-16, O-17, O-21; ADR-0002 N-19 and N-30 (browser half), B-9 relay-only, the shim under nonce
and `'self'` CSPs, a reload through the registered worker, the two sign-out failure paths (B2), the
clear frame obeying only D, and the SYN header filter. O-14 collects `securitypolicyviolation`
events in every frame (no `report-uri`, which WebKit did not deliver in this harness). Unit tests
cover what the browser cannot isolate: the worker (`label-sw.test.mjs`: reserved paths never
answered, unattributed `Set-Cookie` dropped, attribution rules, wipe, scope check, claim), the
frame (`parent === top`, offer once), and D (ICE cap toward signaling, the `/v1/me` origin check).

Left for integration, with what each needs. The alpha-slice integration runs O-07 (host half),
O-08, O-09, O-10, O-12, O-15, O-15b, O-16, O-18, O-19, O-21, the reload spec and the Origin rule
against the real CP and engines (`e2e/tests/specs/hostile.spec.ts`, `signout.spec.ts`,
`long.spec.ts`; `e2e/README.md`); O-14's egress half is the probe's `TestZZEgress`. O-17's host
closes, O-20 and B-1 to B-12 remain open.

- **O-07, host half:** the real engine's per-SYN admission (ADR-0004 T1/T2, ADR-0002 N-18) behind
  the same frame; the fake host only checks the permit's resource.
- **O-08, O-09, O-10, O-12 against the real CP:** `serve.go` itself behind the real binary; the
  fake mirrors its rules (§D), so only wiring is left.
- **O-14 end to end:** the real CP's CSP on every response, and egress checked on the whole
  topology (the e2e harness's DNS log).
- **O-15/O-15b/O-16 with real revocation:** `POST /auth/logout` revoking the session and the CP
  sending `policy.revoke` so the real engine closes the connections (the fake host closes on it).
- **O-17 with real host closes** (lease end, revocation): the engine's `connection.closed` reasons.
- **O-18:** a 10-minute SSE stream and a 2 GB download through the real engine's HTTP handler
  (keepalive), Firefox and Chromium.
- **O-19:** two tabs on one app, a tab closed mid-download, through the real engine.
- **O-20:** 700 KB of `Domain=` cookies against the real CP's header limits and cookie stripping;
  the CP's startup refusals (public-suffix suffix, dashboard host matching the regex). The regex
  itself is in the origin vectors.
- **ADR-0002 N-20/N-22** (host side of fingerprint substitution, post-DTLS certificate check) with
  the engine; **B-1 to B-12** and profile X (`*.lemuc.test`) across engines; iOS by hand.

## G. Full screen for terminals and apps (2026-12-02)

The workspace stacked the header (and its second nav row on a phone), the notices banner, the tab
strip and the pane bar above the terminal: on a 390×844 phone that is about a fifth of the height.
Full screen gives one pane the whole viewport. Code: `web/dashboard/src/runtime/fullscreen.ts`,
`Workspace.maximize`/`restore`, `components/WorkspaceView.tsx`, `lib/viewport.ts`; tests:
`fullscreen.test.ts`, `viewport.test.ts`, `web/tests-runtime/tests/specs/fullscreen.spec.ts`.

**Decisions.**

1. **One control, two layers.** Each pane bar has **Full screen**. It always does the in-page
   layer: the tab fills the viewport (a fixed element over `100dvh`), with the header, notices, tab
   strip and pane bar out of the page and out of the tab order. Where `document.fullscreenEnabled`
   is true it also puts **D's own workspace element** in browser fullscreen. One button, because
   a user wants "more room", not a choice between two mechanisms; the page layer is also the
   fallback where element fullscreen does not exist (iPhone Safari).
2. **The fullscreen element is D's, never a frame.** The frames' `sandbox` and `allow` are
   unchanged: a frame inside the fullscreen element is shown fullscreen without the `fullscreen`
   permission (only a frame that calls `requestFullscreen` itself needs it; apps keep theirs, §4).
3. **No frame-originated trigger, so no keyboard shortcut.** The terminal (or app) has the keys
   while it is used, inside a cross-origin frame, so D sees no shortcut. Forwarding one would add a
   frame→D message, a new surface on the channel §5 keeps minimal, and every chord collides with
   something: F11 is the browser's; Ctrl+Shift+F is search in VS Code-style TUIs and some shells'
   bindings; Ctrl/Alt+Enter and Escape belong to TUIs. The button, and the exit button, are the
   controls. `fullscreen.spec.ts` posts messages from app script that a trigger might look like and
   checks nothing changes. A forwarded chord from the terminal frame only (Lem code, not app script)
   is the follow-up if users ask, with `[secure]` tests that app frames cannot send it.
4. **Escape.** In the page layer Escape is never bound: it is the shell's. In browser fullscreen,
   where Chromium offers Keyboard Lock (`navigator.keyboard.lock(['Escape'])`, desktop Chrome, Edge,
   Opera), D locks Escape after entering: a press goes to the focused frame (vim keeps working) and
   holding it leaves fullscreen, the browser's own bubble says so. This is what browser IDEs and
   remote-desktop clients do. Elsewhere (Firefox, Safari, Chrome on Android) Escape leaves browser
   fullscreen and a page cannot stop it.
5. **Leaving browser fullscreen keeps the page layer.** Escape (where not locked), a held Escape or
   F11 drops the browser layer only; the pane stays full in the page and the exit button ends it.
   An accidental Escape in vim on Firefox costs the browser's chrome, not the layout and a refit to
   the small pane. The exit button ends both layers.
6. **The exit button**: one small outline icon button at the top right, inside the safe area,
   60% opaque until hovered or focused, over the pane (it covers about two cells of the top row;
   a reserved strip would cost a row on a phone). It names what it exits ("Exit full screen: shell
   on alpha").
7. **State: per workspace, in memory, not in the URL.** `full` is a tab id in the workspace view.
   It follows the tab shown, ends when that tab closes, on sign-out and when the workspace page is
   left (another route, Back). It survives a disconnect: the pane's state card (with Try again)
   shows over the full pane, and the connection is the user's to retry. It is not in the URL: tabs
   are in memory, so a reloaded `?full=` would have nothing to show. Exit restores the split, panes
   and focus as they were.
8. **Refit.** The terminal frame already refits on any change of its box (ResizeObserver) and sends
   the new size to the host; full screen is only a new box. The spec checks the resize reaches the
   (fake) shell on entry, rotation and exit.
9. **Accessibility.** Both buttons have names; the mode change is announced in a polite status
   region ("shell on alpha, full screen. The exit button is at the top right." / "Full screen
   ended."). There is no `aria-pressed`: no single toggle stays visible in both states. The keys go
   back to the pane's frame on entry and exit (`iframe.focus()`; `term.js` focuses xterm when its
   window gets focus), since the button pressed is gone. The exit button is the first stop in the
   page's tab order in full screen (reached from the address bar with Tab; xterm keeps Tab for the
   shell, as before).
10. **Mobile.**
    - `viewport-fit=cover` with `env(safe-area-inset-*)` padding (Tailwind arbitrary values) on
      the page and on the full-screen element, so landscape on a notched phone uses the whole width
      and nothing sits under the notch or the home indicator.
    - `interactive-widget=resizes-content`: Chrome on Android shrinks the layout viewport under the
      soft keyboard, so `100dvh` shrinks and the terminal refits above the keyboard, prompt visible.
    - Safari on iOS ignores it: its keyboard covers the page. There `lib/viewport.ts` sizes the
      workspace (and the full-screen element) to the visual viewport while it is smaller than the
      layout viewport at scale 1 (pinch zoom is not a keyboard). **Not measured on a device**: the
      harness has no iOS keyboard; check on an iPhone before relying on it.
    - Orientation change is a resize: covered by the refit (spec rotates 390×844 to 844×390).

**Browser support (element fullscreen / Keyboard Lock / soft-keyboard refit).**

| Browser | Full screen | Escape in browser fullscreen | Keyboard refit |
|---|---|---|---|
| Chrome, Edge, Opera desktop | page + browser | locked: press to the terminal, hold to leave | n/a |
| Firefox desktop | page + browser | leaves browser fullscreen; page layer stays | n/a |
| Safari macOS | page + browser (16.4+ unprefixed) | leaves browser fullscreen; page layer stays | n/a |
| Chrome Android | page + browser | no Keyboard Lock; Back or Escape leaves browser layer | `resizes-content` |
| Safari iPadOS | page + browser (16.4+) | leaves browser fullscreen; page layer stays | visual viewport |
| Safari iPhone | page only (no element fullscreen) | n/a | visual viewport |

Measured here: Chromium (page and browser layers, Keyboard Lock call, Escape to the shell) in
`fullscreen.spec.ts`; the page layer is also run with element fullscreen disabled, as on iPhone.
The rest of the table is from the browsers' documentation (MDN compatibility data), not run.

**Not built, with what each would be.**

- **Extra keys row on phones** (Termius, Blink, JuiceSSH): a strip above the soft keyboard with
  Esc, Tab, Ctrl (sticky), Alt, arrows, `|`, `~`, `/`, `-`. It belongs in the terminal frame, not D:
  the frame owns the keys and the grid, so the row needs no new message, and it would call
  `term.input()` as Shift+Enter does. Sketch: `term.html` gets `<div id="keys">` under
  `#terminal`, shown on `(pointer: coarse)`; each button `pointerdown` → `preventDefault()` (keep
  the soft keyboard up) → `term.input(bytes)`; sticky Ctrl turns the next typed letter into its
  control byte in `attachCustomKeyEventHandler`/`onData`; arrows send `ESC [ A`… or `ESC O A` in
  application cursor mode (`term.modes.applicationCursorKeysMode`). `#terminal`'s inset shrinks
  by the row's height so the fit addon gives the shell the rest. Own PR: it changes the terminal's
  input path, which O-13's tests guard.
- **PWA (`display: standalone`)**: no manifest yet. An installed iOS web app gets its own cookie
  jar and storage, a second profile that sign-out cleanup (§9.4) neither sees nor clears, and the
  sign-in redirect leaves the app's scope. Both need a design first.
- **Keyboard shortcut**: see decision 3.

## H. Every dashboard request names the page's user (2026-12-03)

**Threat.** D is a long-lived page built for the user signed in when it loaded (A): A's inventory,
and frames at origins labelled from A's user ID (§3; `resourceOrigin`, `AppOrigin`). The session
cookie is the browser's, shared by every tab. Once another tab signs in as B, A's open page sends
its requests with B's cookie, and the CP served them as B's: a permit whose subject is B and TURN
credentials for B (a frame at an origin labelled for A could then reach B's resource, and B's app
data land in A's origin's storage), B's machines and resources listed under A's name, operations
and machine removal on B's machines once their IDs leaked that way, B's machine notices
acknowledged, every session of B's signed out, and a signaling socket that, once it reopened, was
B's. The workspace document had the same flaw, closed in PR #162 (`PUT /v1/workspace` names
`user_id`).

**Control.** One rule on the CP, in `Core.HandleCookie` (`internal/cp/server/server.go`), so every
cookie route has it and a new one cannot be added without it: after the Origin rule and the session
(401 first), and before the route's handler, the request must name the user its page was built
for, and that user must be the session's.

- An HTTP request names it in the header `Lem-User: <user id>`. Another user is `403
  user_mismatch`; none (absent, empty or repeated) is `400 bad_request`, as a body without its
  required `user_id` is.
- The signaling upgrade (`GET /v1/signaling`), whose headers a browser cannot set, names it in
  `?user=<user id>`. The upgrade completes and the socket is closed at once, never registered:
  another user with 4003, none with 4002. A refused upgrade's status is hidden from the page;
  a close code is not.
- Exempt: `GET /v1/me` alone, the request the page learns its user from.

D's API is the one place requests are sent from (`HttpApi`, `api/client.ts`). Unbound it reads
`GET /v1/me` only; `forUser` binds a new one, immutably, to the boot `me.response` user, and it
sends `Lem-User` on every request, the workspace write included. The signaling socket is built for
that user too (`?user=`). The first `user_mismatch` from any request, a 4003 close, or a bound
`GET /v1/me` that answers for another user (the notices' re-read) ends the page's sign-in in one
place (`PageSignIn`, `session/page.ts`): the workspace sync, every frame and the signaling socket
and its heartbeat stop, every later request fails unsent, nothing is retried, and the page says
someone signed in in another tab or window. The body fields stay as they were (belt and braces):
`workspace.put.request` (#162) and `connection.create.request` (this change) name `user_id` too,
checked by their handlers.

Tests (each seen to fail with its control removed): `internal/cp/server/user_test.go` (every bound
route, from a page built for A under B's session, is 403 before the handler with nothing of B's
changed; none is 400; B's own page is served; `GET /v1/me` is exempt; the signaling cases);
`internal/cp/live/user_test.go` (the body check, before Authorize); the probe's
`TestSecondAccountGetsUniformNotFound`; `api/client.test.ts`, `api/signaling.test.ts`,
`session/page.test.ts`, `runtime/connection.test.ts` (`[secure]`); and the runtime specs in
`workspace-kept.spec.ts`, against a fake CP that enforces the same rule (mutations
`user-mismatch-ends-page`, `signaling-user-mismatch-ends-page`).

**What the page saw before.** With only the body check of the first version of this change, a
page whose signaling dropped after the switch never reached it: its terminal checked the machine
list, which under B's cookie was B's and lacked A's machine, and the tab said "Access was
revoked." Now that check is refused (`user_mismatch`), the page ends, and the tab never says so.

**Compatibility.** A dashboard loaded before this change names no user. Each request it makes
after the deploy is `400 bad_request`: the machine list and a tab's open or reconnect say "Bad
request", and a workspace write is not stored (it is not sent again until the workspace changes).
The deploy restarts the CP, so its signaling socket closes and reopens without `?user=`, is closed
with 4002, is not reopened, and its open tabs end with "Signaling closed." Reloading the page
fixes all of it. No shim: the project is alpha.

**The routes.** Every route registered through `HandleCookie`, and the auth routes outside it:

| Route | Bound | What a page built for A could do under B's cookie before | Status |
|---|---|---|---|
| `GET /v1/me` | Exempt: the page learns its user here | Learn the session is B's. The notices' re-read adopted B's notices: D now compares the user and ends the page | Closed |
| `GET /v1/machines`, `GET /v1/machines/{id}/resources` | `Lem-User` | List B's machines and resources under A's name; the only source of B's machine IDs | Closed |
| `POST /v1/connections` | `Lem-User`, and the body's `user_id` | A permit and TURN credentials for B | Closed |
| `POST /v1/operations` | `Lem-User` | Create or stop B's terminals and apps (with B's IDs) | Closed |
| `POST /v1/machines/{id}/revoke` | `Lem-User` | Remove B's machine for good | Closed |
| `POST /v1/notices/ack` | `Lem-User` | Dismiss B's machine notices, a security signal | Closed |
| `GET`, `PUT /v1/workspace` | `Lem-User`, and the write's `user_id` (#162) | Read or overwrite B's workspace | Closed |
| `GET /v1/sessions` | `Lem-User` | B's recent sign-ins shown as A's | Closed |
| `GET /v1/relay/usage` | `Lem-User` | B's relay usage shown as A's | Closed |
| `POST /v1/enrollments/lookup`, `POST /v1/enrollments/approve` | `Lem-User` | Nothing of B's (the approval's tenant is A's, and B's session needs a fresh step-up) | Closed |
| `GET /v1/signaling` | `?user=`, closed 4003 or 4002 | A socket reopened under B's cookie was B's session's | Closed |
| `POST /auth/logout-all` | `Lem-User` | Sign out every session of B's | Closed |
| `POST /auth/logout` | Not a `HandleCookie` route: bound by `?session=` (409 for another session) | Nothing | Closed before |
| `/auth/login`, `/auth/callback/{slug}`, `/auth/step-up`, `/__lem/clear-cookies` | Navigations, which carry no header; they start or end a sign-in, never act as a page's user | Nothing | n/a |

**What remains.** This closes every path through D's own page. The engine still trusts that the
frame presenting a permit lives at the origin the permit's subject labels; the deeper check, where
the frame reports `location.origin` on its first SYN and the engine compares it with
`AppOrigin(permit subject, machine, resource)`, is future work. A page from before the deploy
fails as above until it is reloaded.

## I. An app's first document, and the `content` word (2026-12-08)

**The field report.** A guest on an iPhone opened a shared app ("Can use") about two hours after
the hosted frames domain moved, so on his first visit to its new origin: the pane header said
"Connected · relayed" over a blank body, for good, with nothing said. The server's logs had his
`/__bb/start` once and never `device-shim.js` or `ws-shim.js`, which only a document the label
worker built asks for: the content frame never got an app document.

**The cause.** On a first visit the start page loads before any worker exists, so only
`clients.claim()` makes it controlled (on activation, and on the start page's `claim`). The frame
waited 3 s after the session opened for that, then gave up and never made the content frame, even
when the claim landed a moment later; the dashboard had already been told `open`. Reproduced in
`web/tests-runtime` with the claim made late, on Chromium and WebKit (FL-01). Why the claim was
late or missing on that iPhone is not reproduced: Playwright's WebKit loads the app at once.

**The fix.**
- `waitForController` (connection.js) has no deadline: it asks the worker to claim again every
  2 s and polls the controller as well as listening for `controllerchange`. The content frame is
  made whenever the page is controlled. Mutation `frame-controller-deadline`, spec FL-01.
- A label worker that does not come up (`startLabelWorker` throws) is kept and said (`content`
  `failed`), not swallowed, while the frame still connects and still waits for a controller: a
  worker that comes up late still serves. Mutation `frame-worker-failed-said`, spec FL-02.
- A content frame that loaded the start page (its navigation went past the worker: the network
  answers every a-host path with it) is navigated again once the page is controlled, once; a second
  time is `failed`.
- **Contract change:** frame→D `content {s: loading|loaded|failed}`, sent when it changes.
  `loaded` is said once a document other than the start page has committed in the content frame
  (parsed: `readyState` past `loading`; one the frame cannot read, the app's own CSP sandbox,
  counts), looked for every 250 ms, with the frame's `load` as the fallback. Not on `load` alone:
  it waits for every image, font and nested frame, so an app with one that never finishes (a
  stuck image, a camera stream) would carry the hint while it works (review of #273, S2-1; FL-01,
  mutation `frame-loaded-on-commit`). It carries nothing of the app's: no title, location or URL.
- The dashboard keeps it in the connection's snapshot, for an app only (FL-04, mutation
  `dash-content-app-only`). A connected app pane that has not said `loaded` for 8 s (at once on
  `failed`) shows "Still loading <name>…" and Reload, in the Workspace's pane and in an app's own
  tab; never over the placeholder of a tab open in its own tab, which has no frame here. Reload
  is the user's click only (`ResourceConnection.reloadFrame`): the frame loaded again and a new
  connection, counted by the reconnect limiter. Over the cap (another tab took the last; the
  button is disabled at 0) it does nothing and leaves the connection as it was.
- The frame comes back in a new iframe element (`FrameHost.reload`), so the `ready` awaited is
  the new document's: the outgoing one's, which its app script can forge, fails the source check,
  and that document ends with its element. This holds for the build-mismatch reload too.
- **An app's own tab comes back at its root after Reload.** The first path goes with the first
  init only (the own-tab shell alone may name it, once: ADR-0014 §3.2), and the init after a
  reload carries none. That is the intended behaviour, not a bug to fix by sending the path again.

**Residual.** App script shares the connection frame's realm (ADR-0003 §7, RESIDUAL in
app-frame.js), so it can post `content` as that frame: any word, any number of times. That is
display only by construction: the dashboard shows or hides the hint and does nothing else on it,
no reload, reconnect, permit request or limiter count (FL-03 `[secure]`, mutation
`dash-content-acts`; `connection.test.ts`). An app can therefore hide the hint over itself or show
it over a page that loaded, which is no more than it can do by drawing its own page. Showing it
does put the dashboard's Reload at a known place over the app, so a press within 500 ms of the
hint appearing (each time it appears) does nothing: a forged `failed` cannot slip Reload under a
click aimed at the app (`StillLoading.test.tsx`). A press after that is the user's, and costs one
reconnect of that resource's budget.

**Not fixed: a body that stalls.** Once an app's response headers have arrived, a proxied
response has no timeout (connection.js `ProxyRequests`: it relies on FIN or the channel closing),
because server-sent events, long polls and slow downloads are quiet for long stretches by design.
A navigation whose body stops after its headers can still leave a blank document; the hint then
shows after 8 s, since that document never gets past `loading`. A bounded wait for a navigation's first body byte
is a follow-up, not done here: it needs the worker to tell navigations apart on the frame's side.
