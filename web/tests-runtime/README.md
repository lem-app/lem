# Browser runtime harness

The resource-frame runtime (`internal/control/web/`) and the dashboard (`web/dashboard/`), as
built from this checkout, against **fakes**: a fake control plane (`fakecp/`, Node, no packages)
and a fake host (`fakehost/`, Go and pion, with a TURN server and a hostile test app), driven by
Playwright on Chromium, Firefox and WebKit. It covers the ADR-0003 rows that need no real engine.

```bash
scripts/runtime-e2e.sh                                   # every spec; Firefox runs baseline, WebKit baseline, touch-paste, keybar and layout
RT_ALL_ENGINES=1 scripts/runtime-e2e.sh                  # every spec on every engine
scripts/runtime-mutations.sh                             # each control removed: its spec must fail
scripts/runtime-e2e.sh --project=chromium -g O-08
RT_MUTATE=sw-toplevel-network scripts/runtime-e2e.sh --project=chromium -g O-08   # must fail
RT_SCREENS=1 scripts/runtime-e2e.sh --project=chromium screens   # screenshots of every page and dialog: out/playwright/screens/
RT_TERM_RENDERER=dom scripts/runtime-e2e.sh --project=chromium     # WebGL taken away: xterm's DOM renderer throughout
RT_TERM_RENDERER=webgl scripts/runtime-e2e.sh --project=chromium   # the software GL passed off as a GPU: WebGL throughout
RT_SHARD=2/4 RT_PROJECT=chromium scripts/runtime-e2e.sh  # Playwright's shard 2 of 4 (CI's matrix)
RT_SPLIT=2 scripts/runtime-e2e.sh                        # two runners here, each against fakes of its own
RT_CPUS=1 RT_ALL_ENGINES=1 RT_PROJECT=webkit scripts/runtime-e2e.sh -g flick --repeat-each=10   # the browsers on one CPU: a loaded CI runner
scripts/rt-box.sh own-tab-shell keybar                   # the inner loop: in sealed boxes at once, no lock (Boxes)
```

Its own compose project (`lem-rt`), internal network (`172.30.232.0/24`) and images, so it never
collides with `e2e/` and `scripts/e2e.sh`. No published ports, no bind mounts, certificates made
per run; images are built with network access, the run has none. Output in `out/`. The images are
the checkout's own (`lem-rt-<name>:local-<checkout id>`, checked before the run to be the IDs just
built); the project and subnet are fixed, so runs from several checkouts take turns through a
lock file and a check on the Docker daemon (`e2e/README.md`, Disk, says what each covers).

| Service | What |
|---|---|
| `fakecp` (.10) | `app.lem.test` (dashboard, API, signaling), `a…`/`r…`.`u.lem.test` (label hosts with ADR-0003's headers), `t…`/`x…`.`u.lem.test` (a fixture playing a tab shell), `evil.test` and `evil.u.lem.test` (hostile pages); control channel for the host on :8090; logs and hooks under `/__rt/` |
| `fakehost` (.20) | machines alpha (`m_01JDX5Q0Z8K3M4N5P6R7S8T9MA`) and beta (`…MB`), IDs in the form the CP mints (ADR-0015 §4.2): pion peers per ADR-0002 §9 (relay-only, `M_host`, `fp_B` against `cnf`, post-DTLS check, stream-0 handshake), the hostile test app, a fake shell, TURN on :3478; logs on :8091 |
| `playwright` (.30) | the specs (`tests/specs/`) |
| `dns2` (.3), `fakecp2` (.11), `fakehost2` (.21), `playwright2` (.31) | the second pair (`RT_SPLIT=2`, profile `shard2`), the same images: its resolver sends every name to `fakecp2` |

**Shards.** The specs run one at a time against one pair of fakes: they read the fakes' logs and
set hooks that hold for the whole fake (`/__rt/global-hooks`, the workspace reset at each sign-in,
the fake host's test API), so no two tests can share a pair; sharding gives each runner its own
pair. `RT_SHARD=i/n` is Playwright's `--shard` (by spec file), one per CI matrix job, each on
its own machine. `RT_SPLIT=2` (the default under `CI` when neither `RT_SHARD` nor `RT_MUTATE` is
set) runs a second pair beside the first and splits this run's specs between two runners, each
serial against its own pair. The second runner's output lines start `[2] `; its results are in
`out/playwright-2/`, and its retried tests are added to `out/playwright/retried.txt`. A runner
with no test fails: with one runner Playwright's own rule does it, and with two, where either half
may be empty, the run sums the tests both ran and fails on zero. A mutation run is one runner: its
`compose.log` is the one fake CP's.

**Boxes** (`scripts/rt-box.sh`, the inner loop; CI and the gate keep `runtime-e2e.sh`). A box is
this topology in one container (the Dockerfile's target `box`, `config/box-entry.sh`): resolver,
fake CP, fake host and runner, each box talking only to its own fakes, on an `--internal` network
of its run's (one a run: Docker's address pools hold about 30 networks a host), so it takes no
lock and never waits for another checkout. `--shards N` (default 8) runs N boxes at once and splits
the tests between them by test (`--fully-parallel --shard`), each box serial against its own
fakes; it fails if a box fails, runs no test, or the boxes run fewer tests than Playwright lists.
Containers and networks are named per checkout and per run and removed on exit. In a box the
browser, the fakes and TURN share one address. On Chromium and WebKit every spec runs there (the
full Chromium set passed, and the network-path mutations `relay-only` and `sw-external-location`
are killed there too); a spec that asserts on the path's addresses would go in the script's
`BOX_REFUSED`. Firefox makes no WebRTC connection that way, so `--project firefox` is refused:
its specs run on `runtime-e2e.sh`. `scripts/gate.sh --quick` runs `scripts/dev.sh` and a box run on the specs
a change reaches.

The fakes are not the control plane or the engine. The fake CP signs nothing (permits are
JWS-shaped, unsigned) and signs in with one redirect; the fake host does not verify permits.
`docs/adr/0003-implementation-notes.md` §D–§E says what the real ones must serve and do; the fake
CP is an executable reference for the headers and host rules.

**Mutations.** `fakecp/mutations.json` lists controls, each as text edits the fake CP applies to
what it serves (runtime files, the unminified dashboard bundle, or a CSP). Every edit of every
entry must match what is served exactly `count` times (default 1), or the fake CP stops at startup,
on every run: an edit that matches nothing, or fewer sites than it did (code put between its lines
at one of them), would leave the control partly in place and a mutation run passing for the wrong
reason. Each entry names the spec that must fail with it, on a `[secure]` assertion; an entry for a
control that is not a security one names its own `marker` (`[regression]`: an app's first load,
`specs/first-load.spec.ts`), and its spec's assertion starts with that. Review rule: an entry for a
security control never names a marker. `scripts/runtime-mutations.sh` ends by listing the entries
that do.

**Retries.** With `CI` set, and no `RT_MUTATE`, a failed test is retried once; locally, never. Any
attempt that fails on a `[secure]` assertion fails the run whatever its retry does, and a test that
passed only on retry is listed (`RETRIED:` lines, `out/playwright/retried.txt`, the job summary):
`tests/lib/retry-reporter.ts`, as in `e2e/README.md`, "Short and full runs". The guard is tested on every build
of the Playwright image (`tests/meta/run.sh`: a planted `[secure]` flake must fail the run, a
planted non-secure one pass and be listed); `ci.yml` checks that e2e's copy is the same file.

**Hooks.** `POST /__rt/hooks {hooks:[…]}` (per session) makes the fake CP a signaling-only
attacker: `swap-fp-h` replaces the offer's fingerprint; `closed-storm` relays a host close after
every established connection. `engine:<machine>:<version>` gives that machine an `engine_version`
in the session's machine list (none otherwise): the terminal's touch scroll goes by it.
`POST /__rt/global-hooks {hooks:[…]}` is for the whole fake: `clear-refuse` refuses
`/__bb/clear`; `own-tab` turns on the control plane's own-tab switch (ADR-0014: the runtime spliced
with `__LEM_OWN_TAB__` "on", and each label page's frame-ancestors naming its own `t<core>`, as
`serve.go` does); `no-ancestors` drops frame-ancestors from the label pages, so a spec sees a
frame's own parent check alone; `lem-shell` (with `own-tab`) serves Lem's own tab shell on `t<core>`
hosts in place of the stand-in below; `sw-late-claim` serves the label worker with its
`clients.claim()` only 5 s after the session opened (none on activation), as a first visit on a slow
browser can meet it, and `sw-missing` serves no worker at all (`specs/first-load.spec.ts`, Chromium and
WebKit); `panes` turns on the control plane's panes switch (ADR-0015 step 2, `LEM_PANES`: me.response
says `panes`, and the dashboard keeps the workspace as version 2; `specs/workspace-panes.spec.ts`).
A spec that sets them sets `[]` after. The fake host's `GET :8091/app?never-image=1`
(`=0` after) puts an image whose response never ends (headers, no body) on the test app's root
page, so its document never fires `load`.

**Lem's tab shell.** Under `lem-shell` the fake CP (`fakecp/tabs.mjs`) serves the dashboard build's
`dist/__lem/tab` on `t<core>` hosts, with the TabShell headers and frame-src `serve.go` sends, and
plays the control plane's tab routes as ADR-0014 §4-§5 specify: `/v1/tabs/resolve/{label}` and
`POST /v1/tabs` on D, and on the t host the nonce, session (exchange and burn), token, me,
presence, connections and revoke routes and the `/__lem/tab/signaling` socket (challenge, auth,
then this tab session's connections only). The dashboard's `/tab/<label>` is its own page
(TabOpenPage), served as the SPA: with no Workspace intent it shows its confirm, and a spec presses
its armed Open. The fake does not serve the sharing routes: a spec opening as a guest routes
`/v1/shared` itself. `/__rt/tab/state` shows the exchanges, requests, auths, pushes and every
secret the fake issued or was sent; `/__rt/tab/{end,forget,mint,copy,presence,end-share,me-lie,
off,reset}` play the CP's side (`me-lie` makes `me` name another resource; `presence` sets who is
attached, and `leak_shares` plants the shares given in a guest's answer, which the real CP never
does; `off` answers not_found to every tab API route, as own tabs switched off do, the document
left served). `me` carries `owner_id`, the owner's presence its active `shares`, the token route
`unknown_key` for a key no row holds (a forgotten one), and the state the shares revoked. Mutations of the shell's
code target `dashboard` (the fake CP serves `/__lem/tab/` files through the same rewrite).
`specs/own-tab-shell-*.spec.ts` (one feature a file, on `tests/lib/tab-shell.ts`); CI runs them on all
three engines.

**Own tabs, the stand-in.** Without `lem-shell`, `fakecp/tab/shell.html` plays the shell (the frame
contract's specs predate Lem's shell, and keep testing the runtime against any parent):
the fake CP serves it on any label-shaped host whose first letter is not `a` or `r` (`t<core>`,
the right shell or another core's, and `x<core>`, a kind that does not exist) and on
`evil.test/tab-shell.html`. Driven through `window.__rt`, it frames a URL with the dashboard's
sandbox, posts what a spec says with the targetOrigin it says, records what the frame posts, and can
connect the frame as the dashboard does (`/__rt-tab/connections` and the `/__rt-tab/signaling`
socket on its own host, harness only, riding u1's newest session; the HP check is the dashboard's
and is not played). `specs/own-tab.spec.ts`.

**ICE restart** (ADR-0017, `specs/restart.spec.ts`). The fake host restarts ICE as the engine does
(`fakehost/restart.go`): a new offer with the same fp_H and a fresh HP, the answer's fp_B checked
against cnf, then stream-0 `session.ping`, and `connection.established` only on its `session.pong`.
Alpha's engine says it speaks control versions 1-5, beta's 1 only (an engine from before the
restart, as v0.1.10): the fake CP takes `connection.restart` back for the same session on an engine
at version 5, re-homes it to the asking socket and answers `connection.restarting`; anything else is
the uniform `connection.error` (no probe of a live holder: one page per session here).
`/__rt/state` lists `restarts` (taken or refused, and why) and each connection's `replaces`. Session
hooks: `restart-refuse` refuses every restart; `swap-fp-h-restart` swaps fp_H in a restart's offer
only. The fake host's `GET :8091/restart?do=disconnected` sends `connection.disconnected` for every
established connection (the host's word, trigger c), `?pong=ignore` (`take` after) never takes a
pong, so no restart is established, and `?offer=other-fp` (`same` after) gives a restart's offer
another certificate's fp_H under a genuine HP, `?ice=late` (`now` after) sends a restart round's
candidates 0.8 s after they were gathered, and `?do=cut` cuts the path (`fakehost/cut.go`): every
UDP socket its ICE holds goes silent both ways for good, so ICE goes disconnected at both ends, the
host says so (`connection.disconnected`, as the engine does), and only a restart, which gathers
anew, brings a path back. Its log `restarts` has each round's phases.

**View streams.** A terminal SYN with `mode: "view"` (ADR-0010 §7.2) is answered by the fake host
as the engine answers one (`fakehost/view.go`): the window's size (100 x 30) and history, no
scroll. Every DAT the frame sends on it is logged as `view-in` (its tag and length) and only a
history request is acted on. A viewer types nothing, so the owner's side is the fake host's test
API: `GET :8091/view?do=size&cols=C&rows=R` (tag 7, then the screen redrawn at that size),
`do=burst` (40 sizes at once, ending at 90 x 28), `do=probe` (output asking for every answer a
terminal makes: DA, a cursor and a status report, focus and mouse reports, a title, colour,
DECRQM and DECRQSS queries, OSC 52), `do=alt` (tmux's alternate screen, the history behind it),
`do=badsize` (tag 7s outside the rules), `do=storm` (3000 tag 7s, 1000 x 1000 and 2 x 2 in
turn), `do=lag-end` (a backlog, a tag 7, FIN), `do=link` (an OSC 8 link whose text is not its
target) and `do=end` (markup in the engine's words, then FIN) on every open view stream, and
`do=refuse-next` (the next view SYN is reset, with such words). The
fake CP has no sharing, so `specs/view.spec.ts` opens termA the way a "Can view" guest does,
from Shared with me, with the control plane's sharing answers given in the page
(`tests/lib/viewer.ts`, Playwright's `page.route`): sharing on, a Can view share of termA, and
the guest's permit request, which names the share, passed to the fake CP without it and answered
`mode: "view"`. The dashboard puts `mode: "view"` on the frame's `offer` itself (mutation
`dash-view-offer` takes it out), and its tab shows the frame's `view_size` and `stream_end`.

**The terminal hook** (`tests/lib/term-hook.ts`, the same file as e2e's): every context gets a
test-only init script that, in a terminal frame, mirrors xterm's screen as text
(`.lem-test-rows`: the WebGL renderer, term.js's choice where the browser has WebGL, keeps no text
in the DOM), counts what term.js hands xterm and xterm has parsed, and can hold xterm's parse
callbacks back (a frame that stops granting credit). Specs read the mirror, click text by its cell
(`clickText`), and ask xterm whether it has a selection (`selected`). By default the page is left
as it is: the containers' GL is software, so term.js takes the DOM renderer on Chromium (by the
GL's name), WebKit (its "Apple GPU" off an Apple device, a mask that tells nothing) and Firefox
(no WebGL), as for a user with no GPU. `RT_TERM_RENDERER=dom` makes WebGL unavailable in the
frame; `RT_TERM_RENDERER=webgl` passes the software GL off as a GPU (the performance-caveat option dropped, the renderer's name
replaced), so term.js draws with WebGL; `specs/renderer.spec.ts` sets each per test
(`termRenderer`). Only the init script does this: term.js takes no renderer from its URL, storage
or messages. The fake host keeps the
frame's SWSP credit as the engine does, and its `flood` command writes as fast as that credit
allows until ^C (`fakehost/flood.go`, `specs/flow.spec.ts`), `glyphs` a line of new CJK glyphs
every 20 ms (the WebGL atlas, `specs/renderer.spec.ts`); `reports` asks every query xterm might
answer (`fakehost/reports.go`).

**Measurements** (`tests/measure/`, not part of the suite or the gate): ADR-0014's step-0 browser
measurements for the own-tab layout, against static fixture pages the test process serves itself,
in this harness's Playwright image: `scripts/own-tab-measure.sh`. Results and what they cannot show:
`docs/adr/0014-measurements.md`.

ADR-0015's step-0 measurements for workspaces and panes (`tests/measure-panes/`, also outside the
suite and the gate) run in one container with the fake CP and fake host beside the test process,
frames on cross-site `lemhost.test` labels (`RT_LABEL_SUFFIX`): `scripts/panes-measure.sh`. The fake
host's `/stream` and the fake CP's `POST /__rt/terminals` exist for them. Results:
`docs/adr/0015-measurements.md`. `fast.panes.ts` (terminal stage 1a) measures keystroke-to-echo with
others streaming and ^C during a flood with either renderer, reading xterm through the hook.

## Skips

`RT_ALL_ENGINES=1 scripts/runtime-e2e.sh` on the alpha-slice integration tree: 126 tests, 121
passed, 5 skipped, none failed. Each skip, and why it is not a failure:

| Engine | Spec | Why |
|---|---|---|
| Firefox | `hostile-app` › O-12: only Lem worker, at /, whatever the app registers or caches | `fixme`: in this harness a second connection in one app origin (after a reload, or a second tab) gathers no ICE candidates on Firefox, a limit of the fake host's pion setup in this container. The row runs on Firefox against the real engine in `e2e/` (`hostile.spec.ts`, passes) |
| Firefox | `hostile-app` › reload: D reloaded, the app reopens through its registered worker | the same `fixme`; runs and passes on Firefox in `e2e/` |
| Firefox | `signout` › O-15: sign out in T1 tears T2 down first, then A1 holds nothing | the same `fixme` (T2 is a second connection); runs on Firefox in `e2e/` (`signout.spec.ts`) |
| Firefox | `workspace-kept` › a reload brings the workspace back…; a pane's + opens a second tab onto the app… | the same `fixme` (each makes a second connection in one app origin: after a reload, or a second frame in one page); added after the count above |
| Firefox | `terminal` › pasted text loses its escapes, inside the bracket the shell asked for | Firefox ignores `clipboardData` on a synthetic `paste` event, so the test cannot paste; the escape filtering is the same code on every engine and runs on Chromium and WebKit |
| Firefox, WebKit | `terminal` › keyboard paste and copy (8 tests) | they read and write the real clipboard, and Playwright grants clipboard permissions only on Chromium; the key handling is the same code on every engine, the copy keys run on every engine in `copy keys` (what the copy writes, recorded in the frame), and the escape filtering runs on WebKit in the synthetic-paste test above (added after the count above) |
| WebKit | `signout` › a clear that could not delete everything reports failure, and stays pending | WebKit keeps a top-level page and a framed page of one origin in separate IndexedDB partitions (measured), so the test cannot hold the frame's database open from outside; `clear_failed` is exercised on Chromium and Firefox |
| Firefox, WebKit | `fullscreen` › browser fullscreen with Escape locked to the page | Keyboard Lock is Chromium's alone; the page layer, the app pane and the frame-message checks run on every engine (added after the count above) |
| Firefox, WebKit | `mobile` › screens: the terminal on a phone | screenshots only (`RT_SCREENS=1`), taken on Chromium. The other `mobile` specs run on every engine, but only Chromium's touches are real (CDP `Input.dispatchTouchEvent`); Firefox and WebKit get synthetic touch events in the frame (WebKit's a plain `Event` carrying the touch lists: Playwright's WebKit has no `Touch` constructor), which exercise term.js and xterm's wheel handling on that engine, not its own touch dispatch, page zoom or long press (added after the count above) |
| Firefox | `touch-paste` (touch paste as an iPhone and an iPad) | Firefox has no `isMobile` and is no iOS or Android browser; the spec runs on Chromium and, by default, on WebKit. No engine here draws the system's own edit menu (iOS's callout, Android's toolbar) or an on-screen keyboard, and none focuses a field on a held touch as iOS's and Android's own long press does: the spec focuses the field under the finger where they would, a `paste` event at a field stands for the system's Paste, and the field's `inputmode` for the keyboard (added after the count above) |
| Firefox | `keybar` (the key bar over the on-screen keyboard: its touch tests) | as `touch-paste`: no `isMobile`, no phone's browser; the spec runs on Chromium and, by default, on WebKit, and its desktop test (no bar with a fine pointer) on every engine. No engine here raises an on-screen keyboard: the page's viewport shrinking while the terminal has the focus stands for one (Android's Chrome shrinks it so; on iOS the dashboard's `lib/viewport.ts` does the same for the frame), and a stand-in `visualViewport` in the frame for iOS's. A held key is a CDP touch on Chromium and the mouse on WebKit (pointer events either way) (added after the count above) |
