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

/**
 * A terminal frame: https://r<core>.<suffix>/__bb/term (ADR-0003 §4). It
 * holds this connection's certificate and PeerConnection and the vendored
 * xterm.js, and nothing else: no worker, no host-supplied script, and in
 * storage only the font size a pinch chose (below), a number checked on read.
 * It parses hostile bytes (anything the shell prints), so (ADR-0003 §9.1):
 *
 *   - links (OSC 8, and plain URLs: Links below) open only http: and https:
 *     URLs with no user name or password, on Ctrl+click (Cmd+click on a
 *     Mac) or after asking on a touch screen, with noopener,noreferrer;
 *     javascript:, data: and the rest do nothing;
 *   - OSC 52 (a program's copy: herdr's copy on select, neovim's "+y) is
 *     this file's, not a clipboard addon's, and writes only (programCopy):
 *     with the machine allowed by the user in the dashboard's own chrome
 *     (init's copy, then copy messages: this frame can ask, never grant),
 *     with this frame focused and shown, within PROGRAM_COPY.window of the
 *     user's own key, press, release or touch here, at most 100 KB of
 *     strict base64 UTF-8, cleaned (cleanCopy), at most one write every
 *     PROGRAM_COPY.every ms, and every write says so in the note. A query ('?') is never answered; nothing here reads the
 *     clipboard. Without the grant the write is held while the dashboard
 *     asks (copy_ask); where the browser refuses a write outside a gesture
 *     (Safari), a Copy button offers it;
 *   - windowOptions all false, so CSI 21 t and friends report no title;
 *   - a title the shell sets (OSC 0/2) goes to the dashboard only as text
 *     for the tab (Status below): cleaned, cut, and never reported back;
 *   - pasted text has ESC and the C1 controls (U+0080 to U+009F) removed.
 *     xterm (6.0.0, as 5.5.0) wraps a paste in
 *     ESC[200~ ... ESC[201~ in bracketed-paste mode but does not strip ESC
 *     from the text (checked in the pinned lib/xterm.js), so a pasted
 *     ESC[201~ would end the bracket early; this file strips it.
 *
 * Paste and copy. Every paste is the browser's paste event, which this file
 * takes first (cleanPaste): there is no clipboard-read and no
 * navigator.clipboard here. xterm (6.0.0, as 5.5.0) turns Ctrl+V into ^V and cancels the
 * keydown, so the browser never pasted; off a Mac this file hands Ctrl+V to
 * the browser instead (as Windows Terminal does; vim's visual block is then
 * Ctrl+Q). Ctrl+Shift+V, Shift+Insert, Cmd+V on a Mac and the context menu
 * were the browser's already. Copy is this file's (copySelection), not the
 * browser's shortcut: Cmd+C on a Mac, and elsewhere Ctrl+Shift+C (never ^C)
 * and, while text is selected, Ctrl+C and Ctrl+Insert. Ctrl+C then clears the
 * selection, so the next Ctrl+C interrupts (Windows Terminal's rule). The copy
 * runs in the key's own handler (a user gesture): document.execCommand('copy')
 * fires the copy event, which this file fills with the selection; where no
 * copy event fires, navigator.clipboard.writeText (the frame's allow is
 * clipboard-write; never clipboard-read). Cmd+C had been left to the
 * browser's own copy command, which then had to find xterm's selection
 * through a copy event on an empty textarea, and Ctrl+Shift+C did nothing.
 * Over a program that tracks the mouse (herdr, vim with mouse=a) a drag is
 * the program's; Shift-drag selects off a Mac and Option-drag on one
 * (macOptionClickForcesSelection: with xterm's default a Mac had no way to
 * select over such a program at all). The context menu's Copy is the
 * browser's, through the same copy event.
 *
 * Touch selection. A long press (LONG_PRESS ms, still) on text selects the
 * word under the finger, and moving on without lifting extends it; once
 * lifted, a bar with Copy and Paste shows over it, with a handle at each end
 * to drag. Copy copies (copySelection, on the tap: a user gesture) and
 * clears; a tap anywhere else on the terminal, a drag, a pinch or a key
 * closes the bar without typing or raising the keyboard. Android's
 * long-press contextmenu is cancelled there: the bar is the menu.
 *
 * Touch paste. No page script may read the clipboard here (no
 * clipboard-read, no navigator.clipboard.read or readText, no
 * execCommand('paste')), so a Paste button could only ask. The system's own
 * menu (iOS's callout, Android's toolbar) has a Paste that is the user's,
 * and it arrives as a paste event: the same sink as every other paste
 * (pasteIn: ESC removed, bracketed when the program asked, dropped while
 * the history view is stale). That menu opens only on an editable field, by
 * the platform's own gestures: a page cannot open it, iOS gives a field the
 * focus only in a user gesture, and WebKit gives no menu to a field that is
 * transparent (opacity), off screen or tiny, as xterm's own textarea is.
 *
 * So on a touch screen (pointer: coarse) an empty field lies over the whole
 * grid (pasteLayer), drawn as nothing (transparent text, background and
 * caret) but opaque. It has to be there before the finger lands: WebKit
 * looks at what is under a touch as it starts, before the page's touchstart
 * runs. A long press on a blank cell (after the prompt, say) is then the
 * platform's own long press on that field: it takes the focus and opens the
 * system's menu, and one tap on its Paste pastes (blankPress); a click the
 * platform may still make of that press (Chromium makes a tap of a press
 * shorter than its own long press) is dropped. The field has
 * inputmode none, so no keyboard comes up, unless xterm had the focus as the
 * finger landed (the keyboard was up: it stays, and the focus goes back to
 * xterm after the paste). On text the field is hidden from LONG_PRESS until
 * the finger lifts, so the press is the selection above, not the system's
 * menu. A tap goes through: the field cancels its mousedown, so it takes no
 * focus, and the mouse events bubble on to xterm (the field is in xterm's
 * screen): the keyboard comes up, a program gets its click, a link asks. A
 * drag scrolls (below). A tap elsewhere, a drag or a pinch closes the
 * system's menu, as they close the bar.
 *
 * Where the platform did not take a long press on a blank cell (the finger
 * lifted before its own long press, or there is no field: a touch laptop's
 * pointer is fine), the bar opens with Paste alone. The bar's Paste, there
 * and over a selection (a full-screen program may leave no blank cell), is
 * an editable field drawn as a button (pasteField), focused on the lift (a
 * user gesture), with the same inputmode rule: a tap on it then opens the
 * system's menu. With a keyboard, Cmd+V or Ctrl+V pastes in either field.
 * Anything typed into either closes the menu and goes to the shell, as
 * typed into xterm; text the system puts in at once (AutoFill, Scan Text,
 * Writing Tools, a suggestion, an IME's commit: more than one character, or
 * a control) goes as a paste (insertAsPaste, pasteText), never typed. The
 * fields stay empty.
 *
 * Key bar (keybar.js). On a touch screen, while the on-screen keyboard is
 * up, a row of the keys it lacks sits just above it: esc, tab, sticky ctrl
 * and alt, the arrows, / | \ ~ - _, home, end, pgup, pgdn, and a button
 * that hides the keyboard. Its bytes take the one input path (onData, then
 * send) and its keys are xterm's own (a synthesized keydown at xterm's
 * textarea), so the cursor mode, the modified-key encodings and every gate
 * on that path hold for it; an armed ctrl or alt applies to the next
 * character the system keyboard types (keybar.typed in onData) or key it
 * sends (keybar.key, in the key handler after the view's check). A key or
 * character typed at a paste field (Touch paste) takes it the same way, and
 * Escape there only closes the field. The bar takes no focus, so a bar key
 * leaves a focused paste field as it was. The terminal's box ends above
 * the bar, so no row is under it, nor the paste field over the grid. A view shows
 * no bar (keyBarAllowed; setView updates it), and its gates drop a bar
 * key's bytes as they drop a typed key's.
 *
 * Shift+Enter sends ESC CR, as Alt+Enter does (keyBytes). xterm (6.0.0, as 5.5.0) sends
 * a bare CR for it, so a program could not tell it from Enter. ESC CR is what
 * Claude Code's /terminal-setup binds Shift+Enter to in VS Code (also
 * xterm.js), and tmux passes it to the pane as M-Enter whatever its
 * extended-keys setting: a newline in Claude Code and similar prompts. A
 * CSI u Shift+Enter would not do: tmux drops it unless the pane's program
 * asked for extended keys. Ctrl+Enter stays CR (xterm's), Ctrl+J is LF.
 *
 * Right-click. While the program tracks the mouse (herdr, tmux with mouse
 * on, vim with mouse=a), xterm (6.0.0, as 5.5.0) reports the right-button press and
 * release to it but leaves the contextmenu event alone, so the browser's menu
 * opened over the program's own. Then this file cancels the contextmenu
 * event (menuToApp), as VS Code's and Windows Terminal's terminals do. With
 * no tracking the menu is the browser's (paste and copy with the mouse), and
 * Shift+right-click always gives it: xterm's override, as Shift also
 * bypasses mouse reporting (off a Mac xterm sends no report with Shift).
 *
 * Size. The grid fills the frame (term.css) and refits whenever the frame's
 * box changes (a ResizeObserver, so a dashboard layout change counts, not
 * only a window resize); xterm reports a changed size, and it goes to the
 * host as a resize. A zero-sized box (a hidden pane) is not a size. Full
 * screen is the dashboard's alone (its own element, not this frame), and
 * reaches this frame only as a new box size.
 *
 * Font size. 14 px with a mouse. On a touch screen (pointer: coarse) the
 * largest half pixel from 7 to 14 at which 80 columns fit, recomputed as the
 * width changes (rotation; a keyboard changes only the height), so a phone
 * shows a whole 80-column program, as Termius does: 7 px is the floor of
 * legible on a 2x-3x phone screen (14 to 21 device pixels a line), and an
 * iPhone's 390 px gives about 7.5. Two fingers pinch the font from 6 to 28 px,
 * live; the grid refits (and the shell is resized) when the pinch ends, and
 * the size is kept in this origin's localStorage (lem.term.font.v1), so this
 * terminal comes back at it. touch-action: none (term.css) keeps the page
 * from zooming or panning under the terminal.
 *
 * Touch scroll. One finger dragged up or down scrolls what is under it, one
 * wheel step per row of travel, with momentum after a flick (Termius'
 * behaviour); a sideways drag does nothing, and a tap still focuses (and
 * raises the keyboard) and a long press selects (above). Each step is:
 *   - while the program tracks the mouse, a synthetic WheelEvent at the
 *     finger, so xterm encodes the wheel report (button 64 or 65) in the
 *     program's protocol at the cell under the finger. tmux, with its mouse
 *     option off, passes a pane program's tracking out and its reports in;
 *   - in the normal screen, xterm's own scrollback, a line a step
 *     (term.scrollLines);
 *   - otherwise, in the alternate screen with no tracking: that is tmux's,
 *     and a wheel there would be cursor keys (shell history), so the step
 *     goes to the engine as a scroll (tag 5), and tmux scrolls the pane's own
 *     history in copy mode (or sends a full-screen program cursor keys).
 *     One scroll is in flight at a time: the first step goes at once, and
 *     the steps made meanwhile go, summed, when the engine's output (tmux's
 *     redraw) arrives, or SCROLL_WAIT ms after if none does (the top of the
 *     history redraws nothing), and never more than one an animation frame.
 *     So a drag costs one round trip per redraw, not one per row or per
 *     fixed tick. Until the SYN reply a step is dropped. Typed input first returns tmux to
 *     the live screen (a scroll of 0), as xterm's scrollOnUserInput would.
 *     Whether the engine takes tag 5 (touchScroll): yes if its SYN reply
 *     says so ({"scroll":true}, engines after v0.1.4); else as init's
 *     scroll says, the dashboard's reading of the engine's version (v0.1.4
 *     takes tag 5 without saying so); yes when the version cannot tell. On
 *     an engine known to be older (v0.1.3 drops the tag) such a drag sends
 *     nothing and the frame says what it needs (a note over the terminal).
 *
 * History. Where the engine says so ({"scroll":true,"history":true}), a
 * drag back at tmux's shell prompt (the third case above) opens the history
 * view instead: the engine captures the pane once (tmux capture-pane, its
 * history and screen, SGR kept) and hands it out in pages (tag 6); the
 * frame shows it as HTML over the grid, the same box and type, so its last
 * rows are the screen's and nothing moves as it opens. The travel made
 * while the first page comes is applied when it lands, so the line under
 * the finger stays under it; after that the view scrolls natively
 * (momentum, selection, a long press: the platform's own), and the next
 * page is asked while three screens remain above, so no scroll step waits
 * for the network. Only SGR is kept from the capture; every other escape
 * and control is dropped, and the text goes in by textContent. A mouse
 * wheel up at the prompt opens it too; a program that tracks the mouse
 * keeps the wheel (its reports), and a full-screen program (the answer
 * says alt) gets tag 5 as before. Back to live: typing (the key goes to
 * the shell), Live, or a pull or wheel past the bottom. Output meanwhile
 * goes to the live screen below and marks Live. On an engine without tag 6
 * (v0.1.4 and older) the drag is tag 5 as above. Otherwise a mouse wheel
 * on the desktop is xterm's, as before.
 *
 * View mode (ADR-0010 §7.2, "Can view"). A connection whose offer says
 * mode "view" (the dashboard's, when the permit only views; lem-frame.js
 * session.mode) opens the stream as a view stream and makes this frame,
 * for that connection, a window onto someone else's terminal:
 *   - its size is the engine's: the SYN reply's cols and rows, then each
 *     tag 7 as the owner's window changes size. The grid is set to that
 *     size, never fitted to the pane, in the largest font up to the usual
 *     one at which the whole window fits (fitFont), centred, with the rest
 *     of the pane hatched (term.css); past VIEW_FONT_MIN it is scaled down.
 *     Nothing of it is cropped;
 *   - nothing goes upstream but history requests (tag 6, viewSends: one
 *     gate in send, which every write passes): no keys, paste, mouse or
 *     focus reports, no resize, no scroll, and none of xterm's own answers
 *     to a program (DA, a cursor report), which xterm does not even make
 *     (disableStdin, a second layer). The engine drops all of it anyway;
 *   - no touch keyboard (the textarea is read-only, inputmode none), no
 *     Paste in the touch bar and no paste field over the grid (so a long
 *     press on a blank cell opens no system menu, and nothing at all), no
 *     program copy (OSC 52 is dropped, nothing is
 *     asked, copy_supported is not sent: copies are off for guests), no
 *     blinking cursor. Selection and Copy of what is on screen stay, and so
 *     does the history view (tag 6 reads the pane's history); a drag the
 *     history cannot take (a full-screen program) does nothing, since a
 *     viewer has no tag 5. Over a program that tracks the mouse, a drag is
 *     a report xterm drops, so Shift-drag (Option-drag on a Mac) selects.
 *   - it tells the dashboard, for display only: view_size {cid, cols, rows}
 *     on the SYN reply and on each tag 7, and stream_end {cid, reason}
 *     ('refused' before the SYN reply, 'ended' after) once. Numbers and an
 *     enum only (viewSizeMessage, streamEndMessage): none of the engine's or
 *     the pane's words reach the dashboard through them.
 *   - tag 7 is coalesced: one with a later one behind it is skipped, a
 *     stream's frames wait behind a tag 7 that comes within VIEW_SIZE_GAP
 *     of the last (at most VIEW_SIZE_HELD_MAX of them: SizeHold), and a
 *     size applies only to the stream it came on.
 *   - a link (OSC 8 or a plain URL) asks before it opens, showing its
 *     target (offerLink).
 *
 * Renderer. xterm 6 draws with its WebGL addon where it can, else with its
 * DOM renderer; what it draws is the same either way, and so is everything
 * above (selection, touch selection, the paste field, the history view,
 * fonts and pinch, the key bar), which works on xterm's buffer and its
 * screen element, not on its rows. WebGL (RendererChoice, pickRenderer):
 *   - only while the frame is shown (the page visible, the frame with a
 *     box in the page's viewport); one hidden longer than GPU.releaseAfter gives its context back
 *     and draws with the DOM, and asks again when shown. A browser has room
 *     for some 16 contexts a process, and a workspace may hold more panes;
 *   - not where it cannot be had (no WebGL2: the addon throws), for good;
 *   - not on a software GL (a VM, a remote desktop, a machine with no GPU
 *     driver), for good: WebGL there draws on the CPU xterm parses with and
 *     is slower than the DOM. Judged once a page, on the addon's own
 *     context as it is made (useWebgl), before it draws: the context asked
 *     with failIfMajorPerformanceCaveat, which the browser refuses on a
 *     software GL (the addon then throws), or a renderer name in
 *     SOFTWARE_GL (the unmasked one, else RENDERER). No context is made
 *     only to ask, so opening a pane takes at most the one context it
 *     draws with (at the browser's limit, one other pane's oldest context
 *     goes, not two). The cost lands on a software GL alone: there one
 *     addon is made and given back at once, once a page. The name is read
 *     and matched here and goes nowhere (data-gpu is one of three words).
 *     WebKit names every GL "Apple GPU": a GPU on an Apple device, a mask
 *     that tells nothing elsewhere (WebKitGTK, WPE), taken as software;
 *   - not once it has fallen behind (SlowGpu: output waiting and parsed
 *     under a floor, or animation frames too far apart, for SLOW_GPU.windows
 *     windows in a row), for the rest of the page's life, so never back and
 *     forth;
 *   - a lost context (the GPU reset, or the browser took it back for
 *     another) falls back to the DOM at once, never a blank grid, and is not
 *     asked for again until the frame has been hidden and shown; after
 *     GPU.maxLosses losses, never;
 *   - the same in a view, scaled or not: the canvas is scaled with the grid;
 *   - the glyph atlas bounded by its area (SLOW_GPU.atlasArea): once the
 *     pages it added pass 4 Mpx, a new addon, which starts from one page.
 * #terminal's data-renderer says which draws, and data-gpu why the DOM does
 * for good ('none', 'software', 'slow'). Nothing the page is given (its URL,
 * storage, a message from the dashboard, the shell's output) chooses the
 * renderer. The addon is classic script with no worker, blob, eval or
 * WebAssembly, so the page's CSP is unchanged.
 *
 * Find. Ctrl+Shift+F (Cmd+F on a Mac), the key bar's find, or Find in the
 * touch bar (with the selection) opens a bar at the top right: a field,
 * the count ("3 of 12"), previous and next (Enter, Shift+Enter), and
 * close (Escape, which gives the keys back to the terminal). Matches are
 * marked (up to FIND.highlightLimit) and the current one selected and
 * scrolled to. In a view too: it reads, it sends nothing. It searches what
 * xterm holds (the search addon): the screen and xterm's own scrollback.
 * Under tmux, which shows its pane in the alternate screen, that is the
 * screen alone, and the bar says so; the pane's history is tmux's, in the
 * history view (History, above), which find does not search. The two are
 * never up together: opening find closes the history view (which would
 * hide the matches), and the history view opening (a wheel, a drag) closes
 * find, once the view is really there: asked for and refused (a full-screen
 * program, no answer), find stays as it was. While the view is up the keys
 * go nowhere until the view or the grid is clicked, so what was being typed
 * into find never reaches the shell; when the view closes (back down, Live)
 * find comes back, its query and the focus in its field. Find's field
 * keeps its keys, its paste and its copy; while it has the focus the key
 * bar's keys do nothing. The key goes to no program (Ctrl+F stays ^F).
 *
 * Links. An OSC 8 link and a plain http(s) URL in the output (the web links
 * addon finds them) open through openLink alone: safeLink's check (http or
 * https, no user name or password), then linkAction: with a mouse only
 * Ctrl+click (Cmd+click on a Mac) acts, so the click that focuses the grid
 * opens nothing, and the pointer's title shows the target and that click;
 * on a touch screen a tap asks first, showing the target (offerLink), as
 * a click in a view does; the link is the one under the touch itself
 * (tapLink), not under the mouse events the browser makes of it. Opened: a
 * new window with noopener,noreferrer.
 * The addon's own handler, which opens any match itself, is never used.
 *
 * The three addons of find, links and widths are optional (optionalAddon):
 * a script that did not load, or an addon that fails, leaves the terminal
 * working without that feature (no find bar or key, plain URLs as text,
 * xterm's own widths).
 *
 * Widths. xterm takes each character's width from the graphemes addon's
 * Unicode 15 with grapheme clusters (UNICODE.version), so an emoji
 * sequence (ZWJ, a skin tone, VS16, a flag, a keycap) is one cell of two,
 * as tmux 3.6 and later take it (utf8.c, utf8-combined.c; tmux 3.8
 * measured). Older tmux takes some sequences otherwise: 3.3 to 3.5 join
 * ZWJ sequences but take VS16 as nothing (a narrow heart) and a skin tone
 * as its own two cells, and 3.2 joins nothing; tmux's single code points
 * come from the system's wcwidth (glibc's, or utf8proc on macOS), which
 * may lag Unicode 15 (Debian 12's takes U+1FAE8 as one cell). Where the
 * two disagree, the row after such a sequence is drawn a cell or more off
 * until tmux moves the cursor. Before this, xterm's own Unicode 6 widths
 * took most emoji as one cell, disagreeing with every tmux. The history
 * view keeps its own table (wideChar).
 * One correction on top (tmuxWidths): the invisible format characters
 * (zero-width space, the direction marks and bidi controls, word joiner,
 * BOM) are one cell in the addon and none in every tmux measured (3.2a,
 * 3.3a, 3.8: wcwidth 0, added to the cell before), so they join the cell
 * before here too, as tmux draws them. Known differences left: tmux 3.8
 * takes VS16 after a letter as making it wide, the addon does not; the
 * soft hyphen is one cell in both.
 *
 * Bell. A BEL flashes the grid (BELL.flash ms), at most once every
 * BELL.every ms and never while the frame is hidden (bellDue), so the bell
 * itself cannot strobe, however often a program rings it. No sound. (A
 * program can still flash the screen by painting it: reverse video,
 * CSI ? 5 h and l, or full-screen colours, at the frame rate. That is
 * not limited here.)
 *
 * Status (ADR-0015 §10). The terminal's tab shows what the program says of
 * itself, and this frame tells the dashboard, display only:
 *   - title {s}: the title the program set (OSC 0 or 2; tmux passes its
 *     pane's title on with set-titles, the engine's tmux.conf), cleaned by
 *     titleText (no controls, bidi or invisible characters, one line, at
 *     most 120 bytes), '' for none;
 *   - status {s}: OSC 7501's root record (programStatus,
 *     docs/protocol/terminal-status.md): idle, working, blocked, done,
 *     error, or none once cleared (a clear, RIS, a new attachment). msg,
 *     title, app and progress stay here; a query is never answered. tmux
 *     3.8 and older drop OSC 7501 (only 3.9's terminal feature
 *     programstatus passes it on), so behind them no state arrives;
 *   - bell: a BEL, at most one a second (SIGNALS.bellEvery), whether or not
 *     the frame is shown: the dashboard marks a tab the user is not
 *     looking at.
 * A title and a state go at most once every SIGNALS.every ms, the last one
 * made meanwhile (latestSender). The dashboard takes these from terminal
 * frames only, holds each to 4 a second, cleans a title again and shows it
 * on a tab of the user's own machine only, last, in a style of its own
 * (runtime/terminal-signals.ts, docs/protocol/terminal-status.md). A view
 * sends its state and bell, never a title (someone else's machine: its
 * dashboard shows none, and the frame sends none).
 *
 * Flow control. The engine's output takes the stream's SWSP v4 credit (a
 * 1 MiB window); this frame grants it back as xterm parses the output
 * (term.write's callback: outputCredit), not as it arrives, so output the
 * terminal cannot keep up with (a `yes`, a big cat) stops at most a window
 * ahead of the parser: the engine's pump waits, the tmux client for this
 * attachment is blocked, and tmux redraws it when it catches up. Other
 * attachments of the session (another viewer, the owner) are tmux clients
 * of their own on streams of their own, so a hidden or slow frame stalls
 * only itself. Input goes the other way on its own credit, so a key (^C)
 * never waits behind output: it reaches the program while the flood is
 * still on its way, and the flood ends within a window.
 *
 * Escape-sequence answers. xterm answers a program's queries by typing the
 * answer (onData, then send, as a key would): device attributes (CSI c,
 * CSI > c), status and the cursor's position (CSI 5 n, CSI 6 n, CSI ? 6 n),
 * a mode's state (DECRQM), a setting (DECRQSS: SGR, the scroll margins, the
 * cursor style, DECSCA and DECSCL; anything else answers P0$r) and a colour
 * (OSC 4, 10, 11, 12 with ?). Each answer is fixed or numbers, never text
 * the program chose. It answers nothing else: no title or window report
 * (windowOptions), no OSC 52 query (this file's handler), no OSC 7501
 * query (Status), and xterm 6, like
 * 5.5.0, has no XTVERSION, XTGETTCAP or kitty keyboard query. xterm 6's one
 * new sequence, synchronized output (DEC mode 2026), would hold the
 * screen's redraw for up to a second each time a program sets it, and a
 * program setting it again and again would hold a viewer's screen to a
 * redraw a second; this file does not honour it (main: never set), so
 * DECRQM answers it reset; except that a DECRQM parsed in the same write
 * as a set with other modes (CSI ? 25 ; 2026 h, then CSI ? 2026 $ p)
 * answers it set, once, before the clearing write. A view answers nothing
 * (above).
 *
 * The terminal stream (ADR-0004 §6.3, §4.1.3), on SWSP:
 *   SYN  {type:"terminal", resource:<own trm_ id>, mode:"control"|"view",
 *         cols, rows[, copy:false]}: copy:false declines program copies
 *         (synCopyMember; a view always declines)
 *        reply: {"scroll":true[,"history":true][,"copy":true]} where the
 *        engine takes tag 5 (and 6, and carries copies), else empty; a
 *        view's: {["history":true,]"cols":C,"rows":R}
 *   DAT  out: [0 stdin | 4 resize (cols u16 LE, rows u16 LE)
 *              | 5 scroll (lines i16 LE: > 0 back into history, 0 live)
 *              | 6 history (op u8, snap u32, from u32, lines u16; LE)][bytes]
 *              (a view: 6 only)
 *        in:  [1 stdout | 2 stderr | 6 history (op, snap, total, from,
 *              count, flags; then count lines)
 *              | 7 size (cols u16 LE, rows u16 LE; a view's only)][bytes]
 *   FIN  the attachment ended
 */

import { ResourceFrame } from './lem-frame.js';
import { BUILD, CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX, OWN_TAB } from './lem-config.js';
import { FLAG_DAT, FLAG_FIN, FLAG_SYN } from './connection.js';
import { ctrlByte, mountKeyBar } from './keybar.js';
import { sanitizeText } from './lem-wire.js';

const TAG_STDIN = 0;
const TAG_STDOUT = 1;
const TAG_STDERR = 2;
const TAG_RESIZE = 4;
const TAG_SCROLL = 5;
const TAG_HISTORY = 6;
const TAG_SIZE = 7;

/**
 * What the link handler opens: http and https only, and none with a user
 * name or password before the host (https://bank.example@evil.example/
 * reads as the bank and goes to evil.example).
 */
export function safeLink(uri) {
    try {
        const u = new URL(uri);
        if (u.username !== '' || u.password !== '') return null;
        return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
    } catch (e) {
        return null;
    }
}

/**
 * What a click on a link does (header comment, Links): 'open', 'ask'
 * (offerLink: the target shown, Open to go) or null (nothing). On a touch
 * screen a tap asks; with a mouse only Ctrl+click (Cmd+click on a Mac)
 * acts, so the click that focuses the grid opens nothing; in a view
 * (another user's terminal) it asks.
 */
export function linkAction(e, { mac, touch, view }) {
    if (touch) return 'ask';
    if (!(mac ? e.metaKey : e.ctrlKey)) return null;
    return view ? 'ask' : 'open';
}

/** The pointer's hint for a link: its target, and with a mouse the click that opens it. */
export function linkTitle(href, { mac, touch }) {
    return touch ? href : `${href}\n${mac ? 'Cmd' : 'Ctrl'}+click to open`;
}

/**
 * The touch selection bar's buttons over a selection: Copy, and Find only
 * where there is find (the search addon loaded: optionalAddon).
 */
export function selectionButtons({ find }) {
    return { copy: true, find };
}

/**
 * An addon made (make) and loaded into term, or null when its script did
 * not load (make throws a ReferenceError) or it fails: the terminal goes
 * on without that feature.
 */
export function optionalAddon(term, make) {
    try {
        const addon = make();
        term.loadAddon(addon);
        return addon;
    } catch (e) {
        return null;
    }
}

/**
 * A give or a press made before this frame's window takes the keys arms it
 * if they arrive within this long (ms): the act that moves them (KeyGate,
 * ADR-0015 §6.6's 1 s).
 */
export const ARM_MS = 1000;

/**
 * Whether what is typed in this frame may reach the shell (ADR-0015 §6.6).
 * Another frame can move the keys into a terminal with no act of the user's
 * (top.frames[i].focus(): on Chromium into a shown terminal, measured 8 to
 * 10 of 20 keys typed in the app reached its shell before this gate), and
 * the dashboard sees the move only at its next read. So the frame itself is
 * armed only by the dashboard's give (its focus message) or a press in it (a
 * trusted pointer or touch: every frame not given the keys lies under the
 * dashboard's cover, so a press reaching one is the user's choice of it),
 * made while the frame has the keys or within ARM_MS before they arrive (the
 * act moves them; one whose keys never came arms nothing later); the act is
 * live for that long itself (a key bar press on a frame without the keys).
 * Its window losing the keys disarms it, and a new connection does while the
 * frame has none. A frame that takes the keys unarmed asks the dashboard
 * (ask(true)), which gives them again only to the frame it gave them to (a
 * return to the browser window); a loss is told too (ask(false)), so the
 * dashboard reads where they went at once.
 */
export class KeyGate {
    constructor({ now, hasFocus, ask }) {
        this.now = now;
        this.hasFocus = hasFocus;
        this.ask = ask;
        this.armed = false;
        this.armAt = -Infinity;
    }

    /** Whether a key, paste or press here goes to the shell now. */
    get live() {
        return this.armed || this.now() - this.armAt < ARM_MS;
    }

    /** The dashboard's give. */
    give() {
        this.arm();
    }

    /** A pointer or touch pressed in the frame. */
    press(trusted) {
        if (trusted) this.arm();
    }

    arm() {
        if (this.hasFocus()) this.armed = true;
        else this.armAt = this.now();
    }

    /** The frame's window took the keys. */
    focus() {
        if (this.now() - this.armAt < ARM_MS) this.armed = true;
        this.armAt = -Infinity;
        if (!this.armed) this.ask(true);
    }

    /** The frame's window lost the keys. */
    blur() {
        this.armed = false;
        this.armAt = -Infinity;
        this.ask(false);
    }

    /** A new connection: armed still only if the frame still has the keys. */
    session() {
        if (!this.hasFocus()) this.armed = false;
    }
}

/**
 * The grid takes the keys this frame was given (the dashboard's focus,
 * ADR-0015 §6), or already has (a new connection). WebKit refuses the grid's
 * focus() for a while after the frame's window takes them as a tab opens
 * (measured: up to about 600 ms, the window already focused): it is asked
 * again every GRID_RETRY.every ms for up to GRID_RETRY.for, and only while
 * this frame keeps the keys (a retry after they left, to a dashboard button,
 * took them back on WebKit, where an element's focus() takes its frame's
 * window focus) and nothing in it took them since: not find's field (a
 * retry that took them from it sent what was typed for find to the shell).
 * env: { focusGrid(), hasFocus(), idle() (nothing in the frame has the
 * keys: the body), findOpen(), now(), setTimeout, clearTimeout }.
 */
export const GRID_RETRY = Object.freeze({ every: 50, for: 2000 });
export function gridFocuser(env) {
    let timer = 0;
    return function focusGrid() {
        env.clearTimeout(timer);
        const t0 = env.now();
        const go = (retry) => {
            if (retry && (!env.hasFocus() || !env.idle() || env.findOpen())) return;
            env.focusGrid();
            if (!env.idle() || !env.hasFocus()) return;
            if (env.now() - t0 < GRID_RETRY.for) timer = env.setTimeout(go, GRID_RETRY.every, true);
        };
        go(false);
    };
}

/**
 * The pane-mode chord (ADR-0015 §6.4, O-2): Ctrl+Shift+Space, a trusted
 * keydown, without Alt or Cmd, on every system (Ctrl, not Cmd, on a Mac too).
 * Ctrl+Space (NUL) and Shift+Space stay the program's. Untrusted events
 * (a script's dispatchEvent) never count: only the user's key.
 */
export function paneChord(e) {
    if (e.type !== 'keydown' || e.isTrusted !== true || e.isComposing) return false;
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return false;
    return e.code === 'Space' || e.key === ' ' || e.keyCode === 32;
}

/**
 * The key that opens find (header comment, Find): Cmd+F on a Mac, else
 * Ctrl+Shift+F (Ctrl+F stays ^F, the shell's and the editors'). Either way
 * a key no program gets.
 */
export function findKey(e, mac) {
    if (e.type !== 'keydown' || e.altKey || (e.key !== 'f' && e.key !== 'F' && e.keyCode !== 70)) return false;
    return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey && !e.metaKey;
}

/**
 * Find (header comment): the most matches marked (past it the count says
 * so and only the current one is marked), and their colours.
 */
export const FIND = Object.freeze({
    highlightLimit: 1000,
    decorations: Object.freeze({
        matchBackground: '#4d3f00', matchOverviewRuler: '#a07c00',
        activeMatchBackground: '#a07c00', activeMatchBorder: '#ffd54d', activeMatchColorOverviewRuler: '#ffd54d',
    }),
});

/** The find bar's count: index the current match (-1: past the limit), count the matches. */
export function findCountText(index, count, limit = FIND.highlightLimit) {
    if (count === 0) return 'No matches';
    if (count >= limit) return `${limit}+ matches`;
    if (index < 0) return count === 1 ? '1 match' : `${count} matches`;
    return `${index + 1} of ${count}`;
}

/**
 * The bell (header comment, Bell): a flash of `flash` ms, at most one every
 * `every` ms, never while the frame is hidden, so a program ringing it
 * nonstop cannot make the pane strobe.
 */
export const BELL = Object.freeze({ every: 1000, flash: 150 });

/** Whether a bell rung at now flashes, the last flash at last (ms). */
export function bellDue(last, now, shown, every = BELL.every) {
    return shown && now - last >= every;
}

/**
 * Status (header comment): what the terminal's tab shows of it, display
 * only. A title or a state goes to the dashboard at most once every `every`
 * ms (the last one wins: latestSender), a bell at most once every
 * `bellEvery` ms; the dashboard holds each to 4 a second again.
 */
export const SIGNALS = Object.freeze({ every: 300, bellEvery: 1000, titleMax: 120 });

/**
 * A program's title (OSC 0 or 2) as the tab may show it: what the text
 * format refuses dropped (C0, DEL, C1, bidi controls, invisible
 * characters: sanitizeText), each run of white space one space, trimmed,
 * at most SIGNALS.titleMax bytes of UTF-8, cut at a character boundary.
 */
export function titleText(raw) {
    // Line ends and tabs are spaces first, so two words stay two words.
    const spaced = String(raw).slice(0, 8 * SIGNALS.titleMax).replace(/[\t\n\r\v\f\u0085\u2028\u2029]/g, ' ');
    const clean = sanitizeText(spaced, 8 * SIGNALS.titleMax).replace(/\s+/g, ' ').trim();
    return sanitizeText(clean, SIGNALS.titleMax).trimEnd();
}

/** OSC 7501's states (docs/protocol/terminal-status.md). */
export const PROGRAM_STATES = Object.freeze(['idle', 'working', 'blocked', 'done', 'error']);

/** OSC 7501's hard caps (revision 0.4): a report past one is dropped whole. */
const STATUS_CAPS = Object.freeze({ report: 4096, key: 16, msg: 2732, title: 256, app: 32, id: 128 });

/**
 * One OSC 7501 report (what follows "7501;") as the tab's state: one of
 * PROGRAM_STATES, 'none' for a clear of every record, or null when it
 * changes nothing here: a query ('?', never answered), a report about a
 * child record (an id), a missing or unknown state, a report past a cap.
 * Pairs are key=value joined by ':'; a malformed pair is skipped, and the
 * last of a repeated key wins. Only the root record's state is taken:
 * msg, title, app and progress never leave this frame.
 */
export function programStatus(data) {
    if (typeof data !== 'string' || data === '?' || data.length > STATUS_CAPS.report) return null;
    const kv = new Map();
    for (const pair of data.split(':')) {
        const m = /^([a-z]+)=([A-Za-z0-9_.,+/=-]*)$/.exec(pair);
        if (m === null || m[1].length > STATUS_CAPS.key) continue;
        kv.set(m[1], m[2]);
    }
    for (const k of ['msg', 'title', 'app', 'id']) {
        if (kv.has(k) && kv.get(k).length > STATUS_CAPS[k]) return null;
    }
    if (kv.has('id') && kv.get('id') !== '') return null;
    const state = kv.get('state');
    if (state === 'clear') return 'none';
    return PROGRAM_STATES.includes(state) ? state : null;
}

/**
 * Sends the latest of a value at most once every `every` ms: a change
 * within that time waits, and only the last one made meanwhile goes. The
 * same value as the last sent goes not at all.
 */
export function latestSender(send, every, { now = () => performance.now(), later = (fn, ms) => setTimeout(fn, ms) } = {}) {
    let sent;
    let has = false;
    let at = -Infinity;
    let waiting = false;
    let next;
    const flush = () => {
        waiting = false;
        if (has && next === sent) return;
        sent = next;
        has = true;
        at = now();
        send(sent);
    };
    return (v) => {
        next = v;
        if (waiting) return;
        const t = now();
        if (t - at >= every) {
            flush();
            return;
        }
        if (has && v === sent) return;
        waiting = true;
        later(flush, every - (t - at));
    };
}

/**
 * Character widths (header comment, Widths): xterm's provider, the
 * graphemes addon's Unicode 15 with grapheme clusters, as tmux takes them.
 */
export const UNICODE = Object.freeze({ version: 'lem-15-graphemes', base: '15-graphemes' });

/**
 * The format characters tmux gives no cell (wcwidth 0) and the graphemes
 * addon one: zero-width space, the direction marks, the bidi embeddings,
 * overrides and isolates, word joiner and invisible operators, BOM, the
 * Arabic letter mark, the Mongolian vowel separator, the language tag.
 */
export function zeroWidth(cp) {
    return cp === 0x200b || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e)
        || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff || cp === 0x061c || cp === 0x180e || cp === 0xe0001;
}

/**
 * xterm's unicode property value (its UnicodeService.createPropertyValue):
 * the character's kind, its width, whether it joins the cell before.
 */
const unicodeProps = (kind, width, join) => ((kind & 0xffffff) << 3) | ((width & 3) << 1) | (join ? 1 : 0);

/**
 * The graphemes addon's provider (base) with zeroWidth's characters joined
 * to the cell before, taking no column, as tmux draws them; anything after
 * one starts afresh (kind 0). At the start of the output (nothing before)
 * the base's answer stands.
 */
export function tmuxWidths(base) {
    return {
        version: UNICODE.version,
        get ambiguousCharsAreWide() {
            return base.ambiguousCharsAreWide;
        },
        wcwidth: (cp) => (zeroWidth(cp) ? 0 : base.wcwidth(cp)),
        charProperties: (cp, preceding) =>
            zeroWidth(cp) && preceding !== 0 ? unicodeProps(0, (preceding >> 1) & 3, true) : base.charProperties(cp, preceding),
    };
}

/**
 * Pasted text without ESC or any C1 control (U+0080 to U+009F: the 8-bit
 * CSI, DCS, OSC, ST among them), so it cannot end a bracket, nor start a
 * sequence for a program that reads C1 from code points.
 */
export function cleanPaste(text) {
    return String(text).replace(/[\x1b\x80-\x9f]/g, '');
}

/**
 * The invisible format characters that can make text read differently from
 * the order it is in (what runs, or what a terminal shows in cell order):
 * the bidi embeddings, overrides and isolates (U+202A-202E, U+2066-2069),
 * the direction marks (U+200E, U+200F, U+061C) and the zero-width space.
 * U+200C and U+200D stay: emoji sequences and Persian and Indic text need
 * them, and they reorder nothing.
 */
export const UNSEEN = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * A program's copy as text to paste: line ends as LF (CR LF and a lone CR
 * too), and no control a paste could act on or hide behind: C0 but TAB and
 * LF, DEL, C1 (the 8-bit CSI among them), and UNSEEN.
 */
export function cleanCopy(text) {
    return String(text)
        .replace(/\r\n?/g, '\n')
        .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
        .replace(UNSEEN, '');
}

/**
 * Program copy (OSC 52; header comment). window: how long after the user's
 * own input (a key, a press, a release, a touch's end) in this frame a
 * program's write is honoured: a herdr drag's release, the report's round
 * trip to the engine (relayed: a few hundred ms) and the program's answer
 * fit well inside it. Anything printed in the terminal meanwhile can write
 * too (a tail -f, a remote host): the window bounds when, not who.
 * maxBytes: the most decoded text taken; every: at most one write this
 * often (the last wins); askEvery: how often the frame asks the dashboard
 * to ask the user; offerFor: how long a Copy offer, or a write held while
 * the dashboard asks, stays.
 */
export const PROGRAM_COPY = Object.freeze({ window: 3000, maxBytes: 100 * 1024, every: 250, askEvery: 1000, offerFor: 15000 });

/**
 * One OSC 52 payload ("Pc;Pd", what follows "52;"), parsed as a write:
 *   { kind: 'text', text }  a write to the clipboard ('c'), or to the
 *                           default selection ('', 's', '0'), as programs
 *                           send them, cleaned (cleanCopy: a paste
 *                           anywhere stays inert)
 *   { kind: 'query' }       Pd is '?': a read, which is never answered
 *   { kind: 'big' }         over PROGRAM_COPY.maxBytes decoded
 *   { kind: 'invalid' }     anything else: other targets only (primary,
 *                           cut buffers), Pd that is not strict base64 or
 *                           not UTF-8, or empty (xterm's "clear")
 */
export function programCopy(data, maxBytes = PROGRAM_COPY.maxBytes) {
    const s = String(data);
    const semi = s.indexOf(';');
    if (semi < 0) return { kind: 'invalid' };
    const targets = s.slice(0, semi);
    const pd = s.slice(semi + 1);
    if (!/^[cpqs0-7]*$/.test(targets) || !(targets === '' || /[cs0]/.test(targets))) return { kind: 'invalid' };
    if (pd === '?') return { kind: 'query' };
    if (pd === '' || pd.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(pd)) return { kind: 'invalid' };
    if ((pd.length / 4) * 3 - (pd.endsWith('==') ? 2 : pd.endsWith('=') ? 1 : 0) > maxBytes) return { kind: 'big' };
    let text;
    try {
        const bin = atob(pd);
        text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    } catch (e) {
        return { kind: 'invalid' };
    }
    text = cleanCopy(text);
    return text === '' ? { kind: 'invalid' } : { kind: 'text', text };
}

/**
 * What a key event is to the clipboard: 'paste' (left to the browser, which
 * fires the paste event), 'copy' (copySelection), or null (xterm's). On a
 * Mac, Cmd+C with a selection copies (Cmd+V is the browser's; Ctrl+C and
 * Ctrl+V stay ^C and ^V). Elsewhere Ctrl+V pastes, Ctrl+Shift+C copies
 * whether or not anything is selected (it is never ^C), and Ctrl+C and
 * Ctrl+Insert copy while text is selected. keyCode, as xterm and the
 * browser's own shortcuts use it, so the layout's V is the V.
 */
export function clipboardKey(e, { mac, selection }) {
    if (e.altKey) return null;
    if (mac) return e.metaKey && !e.ctrlKey && !e.shiftKey && e.keyCode === 67 && selection ? 'copy' : null;
    if (!e.ctrlKey || e.metaKey) return null;
    if (e.shiftKey) return e.keyCode === 67 ? 'copy' : null;
    if (e.keyCode === 86) return 'paste';
    return (e.keyCode === 67 || e.keyCode === 45) && selection ? 'copy' : null;
}

/**
 * Whether a drag at a tmux prompt goes to the engine as tag 5: yes when the
 * engine says so in its SYN reply (advertised; from the release after
 * v0.1.4); else by the engine's version, as the dashboard read it (init's
 * scroll: true from v0.1.4, which takes tag 5 without saying so, false
 * before); and yes when the version cannot tell (undefined), since a wrong
 * yes is a drag that does nothing and a wrong no would tell the owner to
 * reinstall. Only false shows the note instead.
 */
export function touchScroll(advertised, byVersion) {
    return advertised || byVersion !== false;
}

/** A terminal's SYN reply: whether its engine takes tag 5 ({"scroll":true}). */
export function synScroll(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.scroll === true;
    } catch (e) {
        return false;
    }
}

/** A terminal's SYN reply: whether its engine carries program copies
 * ({"copy":true}), so the dashboard offers the machine's setting. */
export function synCopy(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.copy === true;
    } catch (e) {
        return false;
    }
}

/**
 * Whether the engine watches this terminal's programs for copies on this
 * frame's behalf while the machine is at "Ask first" (neither Allowed nor
 * Off). true: it does, so the first copy reaches the frame and the
 * dashboard can ask. false would make program copy opt-in: only Allowed
 * watches, and the question never comes (the machine's page then is the
 * only way to turn it on).
 */
export const WATCH_WHEN_ASKING = true;

/**
 * ADR-0014 §9: what a copy message from the tab shell leaves this frame
 * with. A tab's program-copy mode comes from the dashboard's own chrome
 * through the control plane (init); afterwards the shell only lowers it (a
 * downgrade the control plane pushed), and raises it to allowed only as the
 * answer to this frame's own question (copy_ask, the bar's armed Allow under
 * Ask first). Off is never lifted from a tab: a raise reaches tabs opened
 * after it. The bar's Program copy switch is no mode: it pauses the mode
 * held (pausedCopy). held: { allow, off } now; asked: this frame asked, no
 * copy message came since, and the question is still open (askAnswered).
 * Messages from D are taken as they are.
 */
export function tabCopy(held, m, asked) {
    const off = held.off === true || m.off === true;
    const allow = !off && m.allow === true && (held.allow === true || asked === true);
    return { allow, off };
}

/**
 * ADR-0014 §9: what a frame does with the mode it holds while a tab's
 * Program copy switch is off (a copy message's paused). Paused: nothing is
 * written and nothing is asked. The SYN still says the mode (an Off one
 * declines copies), so that the switch turned on again works on the stream
 * already open. The mode underneath is kept as it is, so the switch gives
 * back exactly that, never more: a pause only narrows.
 */
export function pausedCopy(held, paused) {
    return { allow: paused !== true && held.allow === true, off: held.off === true };
}

/**
 * Whether a copy message at now can be the answer to this frame's question
 * asked at askAt (null: none open): only within PROGRAM_COPY.offerFor of
 * it, the time a write it held is kept. Later, a raise from the tab shell
 * is no answer, so it does not raise (ADR-0014 §9).
 */
export function askAnswered(askAt, now) {
    return askAt !== null && now >= askAt && now - askAt <= PROGRAM_COPY.offerFor;
}

/**
 * The terminal SYN's copy member: {copy:false} when this frame takes no
 * program copies (the machine is Off, or Ask first with WATCH_WHEN_ASKING
 * false), so the engine starts no watch for it; else nothing (an engine
 * reads an absent member as taking them, as before the member existed).
 */
export function synCopyMember(allowed, off, watchWhenAsking = WATCH_WHEN_ASKING) {
    if (off) return { copy: false };
    if (allowed || watchWhenAsking) return {};
    return { copy: false };
}

/** A terminal's SYN reply: whether its engine takes tag 6, the history view.
 * A view stream's reply has no scroll (a viewer has no tag 5): history alone. */
export function synHistory(payload, view = false) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.history === true && (view || v.scroll === true);
    } catch (e) {
        return false;
    }
}

/** The stream mode a session's connection was offered (ADR-0010 §7.2,
 * lem-frame.js session.mode): 'view' or 'control'. The schema lets an offer
 * carry nothing else (lem-wire-frame.js: any other mode is no offer, and no
 * connection); absent is 'control'. */
export function sessionMode(session) {
    return session !== null && typeof session === 'object' && session.mode === 'view' ? 'view' : 'control';
}

/** Whether a view frame sends a DAT of this tag: history requests only. */
export function viewSends(tag) {
    return tag === TAG_HISTORY;
}

/** Whether cols x rows is a terminal size (2 to 1000 each, ADR-0004 §4.1.3). */
const cells = (n) => Number.isInteger(n) && n >= 2 && n <= 1000;

/** A view stream's SYN reply: the size the engine opened it at, or null. */
export function synSize(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        if (v === null || typeof v !== 'object' || !cells(v.cols) || !cells(v.rows)) return null;
        return { cols: v.cols, rows: v.rows };
    } catch (e) {
        return null;
    }
}

/** A tag 7 payload, tag included (wire/termsize.go; the vectors in
 * protocol/vectors/wire/terminal-size.json): { cols, rows }, or null. */
export function sizeMessage(p) {
    if (p.byteLength !== 5 || p[0] !== TAG_SIZE) return null;
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const cols = v.getUint16(1, true);
    const rows = v.getUint16(3, true);
    return cells(cols) && cells(rows) ? { cols, rows } : null;
}

/** view_size for the dashboard (ADR-0010 §16 item 19): the frame's own cid
 * and a size the frame draws at, each 2 to 1000; else null, and nothing is
 * sent. */
export function viewSizeMessage(cid, size) {
    if (typeof cid !== 'string' || size === null || typeof size !== 'object' || !cells(size.cols) || !cells(size.rows)) return null;
    return { v: 1, t: 'view_size', cid, cols: size.cols, rows: size.rows };
}

/** stream_end for the dashboard: 'refused' when the stream never had its
 * SYN reply, 'ended' when it had. Nothing the engine said is carried. */
export function streamEndMessage(cid, opened) {
    if (typeof cid !== 'string') return null;
    return { v: 1, t: 'stream_end', cid, reason: opened === true ? 'ended' : 'refused' };
}

/** A tag 7 that arrives within this many ms of the last one is held, with
 * everything after it, until the time is up (SizeHold). The engine sends
 * one every 250 ms at most, so only a flood (a hostile engine), or two
 * bunched by the network, waits; nothing is reordered. */
export const VIEW_SIZE_GAP = 100;

/** At most this many frames wait behind a tag 7 (SizeHold): one more and
 * they all go on at once, in order. So a hostile engine that sends a tag 7
 * within VIEW_SIZE_GAP of the last and then a flood of output holds no
 * more than this in the tab while it waits; past it, output is drawn as
 * it comes, as it is with no tag 7 at all. */
export const VIEW_SIZE_HELD_MAX = 256;

/**
 * The frames of a view's stream held behind a tag 7 (VIEW_SIZE_GAP). take
 * passes each frame on (deliver), or holds it: a tag 7 that comes within
 * gap of the last one passed on (sized), and every frame after it while
 * one is held. The held frames go on, in order, when the gap is up, or at
 * once when more than max are held. deliver returns false to drop the
 * rest (their stream has ended). now and the timer are the page's, or a
 * test's.
 */
export class SizeHold {
    constructor(deliver, { gap = VIEW_SIZE_GAP, max = VIEW_SIZE_HELD_MAX, now = () => performance.now(),
        setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t) } = {}) {
        this.deliver = deliver;
        this.gap = gap;
        this.max = max;
        this.now = now;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.at = -Infinity; // when the last tag 7 was passed on
        this.held = null; // the frames held, in order
        this.timer = 0;
    }

    /** A tag 7 was passed on, now. */
    sized() {
        this.at = this.now();
    }

    /** f, the open stream's next frame; size: it is a tag 7 of a view. */
    take(f, size) {
        if (this.held !== null) {
            this.held.push(f);
            if (this.held.length > this.max) this.release();
            return;
        }
        if (size && this.now() - this.at < this.gap) {
            this.held = [f];
            this.timer = this.setTimer(() => this.release(), Math.max(0, this.at + this.gap - this.now()));
            return;
        }
        this.deliver(f);
    }

    /** Passes the held frames on, in order. */
    release() {
        this.clearTimer(this.timer);
        this.timer = 0;
        const q = this.held;
        this.held = null;
        if (q === null) return;
        for (const g of q) {
            if (this.deliver(g) === false) return;
        }
    }

    /** Drops the held frames (their stream is gone). */
    drop() {
        this.held = null;
        this.clearTimer(this.timer);
        this.timer = 0;
    }
}

/** The smallest font a view is drawn in before it is scaled instead. */
export const VIEW_FONT_MIN = 4;

/**
 * The largest half pixel from lo to hi at which fits(size) holds (fits is
 * monotonic: a smaller font fits whatever a larger one does), or null when
 * not even lo fits.
 */
export function fitFont(fits, lo, hi) {
    const n = Math.round((hi - lo) * 2);
    if (n < 0 || !fits(lo)) return null;
    let a = 0;
    let b = n;
    while (a < b) {
        const mid = Math.ceil((a + b) / 2);
        if (fits(lo + mid / 2)) a = mid;
        else b = mid - 1;
    }
    return lo + a / 2;
}

/**
 * The word at col, as [first, last] cells: a run of cells that are not
 * blank. cell(x) is [chars, width] (xterm's: a wide character's second cell
 * is ['', 0], and belongs to it). A blank cell is a word of its own.
 */
export function wordAt(cell, cols, col) {
    const solid = (x) => {
        const [c, w] = cell(x);
        return w === 0 || c.trim() !== '';
    };
    if (!solid(col)) return [col, col];
    let a = col;
    let b = col;
    while (a > 0 && solid(a - 1)) a--;
    while (b < cols - 1 && solid(b + 1)) b++;
    return [a, b];
}

/** Whether cell p ([col, row]) comes before cell q. */
export function before(p, q) {
    return p[1] < q[1] || (p[1] === q[1] && p[0] < q[0]);
}

/**
 * xterm's select(col, row, length) for the cells from a to b inclusive
 * ([col, row] each, in either order), cols columns a row.
 */
export function selectRange(a, b, cols) {
    const [s, e] = before(b, a) ? [b, a] : [a, b];
    return { col: s[0], row: s[1], length: (e[1] - s[1]) * cols + e[0] - s[0] + 1 };
}

/**
 * What a key sends that xterm would not, or null for xterm's own.
 * Shift+Enter is ESC CR, what Alt+Enter already sends: xterm sends a bare CR
 * for Enter, Shift+Enter and Ctrl+Enter alike (evaluateKeyboardEvent, case
 * 13: altKey ? ESC CR : CR), so no program could tell them apart.
 * Alt (Option) with an arrow moves by word, as it did under xterm 5.5.0,
 * whose keyboard made Alt+Left and Alt+Right Ctrl's (ESC[1;5D, ESC[1;5C), on a
 * Mac readline's ESC b and ESC f, and off a Mac Alt+Up and Alt+Down Ctrl's
 * too; xterm 6 dropped that and sends Alt's own ESC[1;3D, which a shell's
 * line editor does not bind. Alt alone only (with Ctrl, Shift or Cmd it is
 * xterm's). Not during an IME composition, whose Enter commits the text.
 */
export function keyBytes(e, mac = false) {
    if (e.isComposing) return null;
    if (e.keyCode === 13) return e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey ? '\x1b\r' : null;
    if (!e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return null;
    switch (e.keyCode) {
        case 37: return mac ? '\x1bb' : '\x1b[1;5D';
        case 39: return mac ? '\x1bf' : '\x1b[1;5C';
        case 38: return mac ? null : '\x1b[1;5A';
        case 40: return mac ? null : '\x1b[1;5B';
        default: return null;
    }
}

/**
 * What a key typed while the history view has the focus (not xterm's
 * textarea) sends to the shell, as xterm would: a character, Enter,
 * Backspace, Tab, Escape, the cursor and editing keys (appCursor: the
 * program's application cursor mode), Ctrl with a letter; null for any
 * other key (and for Cmd: the browser's), and for the paste keys (Ctrl+V
 * off a Mac, Shift+Insert; Cmd+V), which the browser pastes as a paste
 * event (cleanPaste), not as ^V or Insert.
 */
export function viewKeyBytes(e, appCursor, mac = false) {
    if (e.isComposing || e.metaKey) return null;
    if (clipboardKey(e, { mac, selection: false }) === 'paste' || (e.shiftKey && !e.ctrlKey && !e.altKey && e.key === 'Insert')) return null;
    const esc = e.altKey ? '\x1b' : '';
    if ([...e.key].length === 1 && !e.ctrlKey) return esc + e.key;
    if (e.ctrlKey) {
        // Ctrl's control character (keybar.js, ctrlByte: the one table);
        // Ctrl+Shift with a letter is nothing.
        const c = e.shiftKey && /^[a-zA-Z]$/.test(e.key) ? null : ctrlByte(e.key);
        return c === null ? null : esc + c;
    }
    const arrow = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' }[e.key];
    if (arrow) return esc + (appCursor ? '\x1bO' : '\x1b[') + arrow;
    const keys = {
        Enter: e.shiftKey ? '\x1b\r' : '\r', Backspace: '\x7f', Tab: e.shiftKey ? '\x1b[Z' : '\t', Escape: '\x1b',
        Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~', Insert: '\x1b[2~', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
    };
    return e.key in keys ? esc + keys[e.key] : null;
}

/**
 * Whether a right-click's contextmenu event is the program's (cancelled, so
 * the browser shows no menu): only while it tracks the mouse, and never with
 * Shift. mode is xterm's term.modes.mouseTrackingMode.
 */
export function menuToApp(mode, e) {
    return mode !== 'none' && !e.shiftKey;
}

/** Font sizes, in CSS pixels (the header comment says why these). */
export const FONT = Object.freeze({ desktop: 14, autoMin: 7, min: 6, max: 28, cols: 80 });

/** A font size on the half-pixel grid within FONT.min..FONT.max, or null. */
export function clampFont(size) {
    if (typeof size !== 'number' || !Number.isFinite(size)) return null;
    return Math.min(FONT.max, Math.max(FONT.min, Math.round(size * 2) / 2));
}

/** A stored font size (localStorage's string, or null): only one clampFont keeps as it is. */
export function storedFont(raw) {
    if (typeof raw !== 'string' || !/^\d{1,2}(\.5)?$/.test(raw)) return null;
    const n = Number(raw);
    return clampFont(n) === n ? n : null;
}

/**
 * The touch screen's default: the largest half pixel from FONT.autoMin to
 * FONT.desktop at which colsAt(size) (the columns the frame fits, which do
 * not grow with the size) reaches FONT.cols; FONT.autoMin if none does.
 */
export function autoFont(colsAt) {
    let lo = 0;                                      // half-pixel steps above autoMin
    let hi = (FONT.desktop - FONT.autoMin) * 2;
    if (colsAt(FONT.autoMin) < FONT.cols) return FONT.autoMin;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (colsAt(FONT.autoMin + mid / 2) >= FONT.cols) lo = mid;
        else hi = mid - 1;
    }
    return FONT.autoMin + lo / 2;
}

/** The size a pinch gives: the size it started at, scaled by the fingers' spread. */
export function pinchFont(start, d0, d) {
    if (!(d0 > 0) || !(d > 0)) return clampFont(start);
    return clampFont(start * d / d0);
}

/**
 * A one-finger gesture's axis once it has moved slop pixels: 'y' (a scroll),
 * 'x' (nothing), or null (not yet: still a tap or a long press).
 */
export function gestureAxis(dx, dy, slop = 10) {
    if (Math.hypot(dx, dy) < slop) return null;
    return Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x';
}

/**
 * Finger travel to wheel steps, one per row: carry (the travel not yet a
 * whole row) plus dy, both in pixels with down positive. steps > 0 is the
 * finger moving down, which brings older lines into view (a wheel up).
 */
export function dragSteps(carry, dy, row) {
    const total = carry + dy;
    if (!(row > 0)) return { steps: 0, carry: 0 };
    const steps = Math.trunc(total / row);
    return { steps, carry: total - steps * row };
}

/** Momentum after a flick: velocity in px/ms decays by FRICTION per ms. */
export const MOMENTUM = Object.freeze({ friction: 0.995, min: 0.05, start: 0.3, window: 100 });

/** A still finger this long, in ms, starts a selection (iOS's and Android's long press is about 500). */
export const LONG_PRESS = 450;

/**
 * What a long press on a blank cell comes to as the touch ends (header
 * comment, Touch paste): 'system' where the platform took it (the field
 * over the grid has the focus, or the touch was cancelled: the platform
 * took it over), so its own menu is up and nothing here opens; else 'bar',
 * the bar with Paste. layer: the field is there (pointer: coarse).
 */
export function blankPress({ layer, cancelled, focused }) {
    return layer && (cancelled || focused) ? 'system' : 'bar';
}

/**
 * Whether text a paste field takes as an insert (beforeinput insertText or
 * insertReplacementText, or an IME's commit) goes as a paste: more than one
 * character (AutoFill, Scan Text, Writing Tools, a suggestion), or any
 * control (C0, DEL, C1). A paste has ESC removed and is bracketed when the
 * program asked; typed, a newline in it would run what precedes it.
 */
export function insertAsPaste(text) {
    // eslint-disable-next-line no-control-regex
    return [...text].length > 1 || /[\x00-\x1f\x7f-\x9f]/.test(text);
}

/** How long, in ms, a scroll the engine has not answered holds the next one. */
export const SCROLL_WAIT = 150;

/** One frame of momentum: the travel over dt ms and the velocity after it. */
export function momentum(v, dt) {
    const k = Math.pow(MOMENTUM.friction, dt);
    // The integral of v·k^t over dt: travel matches the decay exactly.
    const dy = v * (k - 1) / Math.log(MOMENTUM.friction);
    return { dy, v: v * k };
}

/**
 * When a touch event happened, in ms on performance.now()'s clock: its
 * timeStamp, the platform's time of the input, not the time it is
 * handled. A busy page runs touch events late and unevenly (a long task
 * between a flick's last move and its lift), and a flick's speed is the
 * finger's, not the page's. now (performance.now()) instead where the
 * timeStamp is not a time on that clock from the last ten seconds: an
 * engine whose base differs.
 */
export function eventTime(timeStamp, now) {
    return Number.isFinite(timeStamp) && timeStamp > 0 && timeStamp <= now && now - timeStamp < 10000 ? timeStamp : now;
}

/**
 * The release velocity, px/ms, from [time, y] samples (eventTime): over
 * the last MOMENTUM.window ms before now (the lift's eventTime), 0 if the
 * finger stopped before lifting.
 */
export function releaseVelocity(samples, now) {
    const recent = samples.filter(([t]) => now - t <= MOMENTUM.window);
    if (recent.length < 2) return 0;
    const [t0, y0] = recent[0];
    const [t1, y1] = recent[recent.length - 1];
    return t1 > t0 ? (y1 - y0) / (t1 - t0) : 0;
}

/**
 * Where a drag step goes: 'wheel' (xterm's: the program's mouse report, or
 * xterm's own scrollback) or 'tmux' (the engine scrolls the pane's history:
 * tmux's alternate screen, nothing tracking the mouse).
 */
export function dragRoute(mouseTrackingMode, bufferType) {
    return mouseTrackingMode === 'none' && bufferType === 'alternate' ? 'tmux' : 'wheel';
}

/**
 * Tag 6, the history view (wire/termhistory.go; the vectors in
 * protocol/vectors/wire/terminal-history.json). A request is
 * [6][op][snap u32][from u32][lines u16]; an answer [6][op][snap u32]
 * [total u32][from u32][count u16][flags][count lines, each ended by \n].
 */
export const HISTORY = Object.freeze({
    open: 1, page: 2, close: 3,
    alt: 1, unavailable: 2, gone: 4, cut: 8,
    maxPage: 1000, maxAnswer: 32768, head: 17,
    // How long an open may go unanswered before the frame scrolls the old
    // way (tag 5) instead.
    openWait: 3000,
});

/** A tag 6 request payload, tag included. */
export function historyRequest(op, snap, from, lines) {
    const b = new Uint8Array(12);
    const v = new DataView(b.buffer);
    b[0] = TAG_HISTORY;
    b[1] = op;
    v.setUint32(2, snap, true);
    v.setUint32(6, from, true);
    v.setUint16(10, lines, true);
    return b;
}

/**
 * A tag 6 answer payload (tag included), checked as the engine's own
 * decoder checks it, or null. text is its bytes.
 */
export function historyAnswer(p) {
    if (p.byteLength < HISTORY.head || p.byteLength > HISTORY.maxAnswer || p[0] !== TAG_HISTORY) return null;
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const a = {
        op: p[1], snap: v.getUint32(2, true), total: v.getUint32(6, true), from: v.getUint32(10, true),
        count: v.getUint16(14, true), flags: p[16], text: p.subarray(HISTORY.head),
    };
    const none = (a.flags & (HISTORY.alt | HISTORY.unavailable | HISTORY.gone)) !== 0;
    let ends = 0;
    for (const c of a.text) if (c === 10) ends++;
    const bad = (a.op !== HISTORY.open && a.op !== HISTORY.page) || (a.flags & ~15) !== 0
        || (none && (a.count !== 0 || a.text.length !== 0 || a.snap !== 0 || a.total !== 0 || a.from !== 0))
        || (!none && a.snap === 0) || a.from + a.count > a.total || ends !== a.count
        || (a.text.length > 0 && a.text[a.text.length - 1] !== 10);
    return bad ? null : a;
}

/** One character of UNSEEN. */
const unseen = new RegExp(UNSEEN.source);

/** The default rendition: the terminal's colours, no attributes. */
export const PLAIN = Object.freeze({});

/**
 * One SGR sequence's parameters applied to rendition st (frozen; a new one
 * is returned). fg, bg and ul are a palette index (0..255), a '#rrggbb'
 * string, or absent for the default; the attributes are booleans: b bold,
 * d dim, i italic, u underline, r inverse, h hidden, s strike, o overline.
 */
export function applySgr(st, params) {
    const ps = params === '' ? ['0'] : params.split(';');
    const out = { ...st };
    const hex = (n) => Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, '0');
    // 38;5;n, 38;2;r;g;b, or one parameter 38:5:n, 38:2::r:g:b (38:2:r:g:b).
    const colour = (i) => {
        let sub = ps[i].split(':').slice(1);
        let used = 0;
        if (sub.length === 0) {
            const k = ps[i + 1] === '5' ? 2 : ps[i + 1] === '2' ? 4 : 0;
            sub = ps.slice(i + 1, i + 1 + k);
            used = sub.length;
        }
        let c;
        if (sub[0] === '5' && sub.length >= 2) c = Math.max(0, Math.min(255, Number(sub[1]) | 0));
        if (sub[0] === '2' && sub.length >= 4) {
            const rgb = sub.length >= 5 ? sub.slice(2, 5) : sub.slice(1, 4);
            c = `#${rgb.map((x) => hex(Number(x))).join('')}`;
        }
        return { c, used };
    };
    const flags = { 1: 'b', 2: 'd', 3: 'i', 4: 'u', 7: 'r', 8: 'h', 9: 's', 21: 'u', 53: 'o' };
    const clears = { 22: ['b', 'd'], 23: ['i'], 24: ['u'], 27: ['r'], 28: ['h'], 29: ['s'], 55: ['o'] };
    for (let i = 0; i < ps.length; i++) {
        const n = Number(ps[i].split(':')[0] || '0');
        if (!Number.isInteger(n)) continue;
        if (n === 0) {
            for (const k of Object.keys(out)) delete out[k];
        } else if (flags[n]) {
            out[flags[n]] = true;
        } else if (clears[n]) {
            for (const k of clears[n]) delete out[k];
        } else if (n >= 30 && n <= 37) {
            out.fg = n - 30;
        } else if (n >= 90 && n <= 97) {
            out.fg = n - 82;
        } else if (n >= 40 && n <= 47) {
            out.bg = n - 40;
        } else if (n >= 100 && n <= 107) {
            out.bg = n - 92;
        } else if (n === 38 || n === 48 || n === 58) {
            const { c, used } = colour(i);
            i += used;
            const k = n === 38 ? 'fg' : n === 48 ? 'bg' : 'ul';
            if (c === undefined) delete out[k];
            else out[k] = c;
        } else if (n === 39) {
            delete out.fg;
        } else if (n === 49) {
            delete out.bg;
        } else if (n === 59) {
            delete out.ul;
        }
    }
    return Object.freeze(out);
}

/**
 * A history answer's text as lines of runs, [{ text, sgr }]. Only SGR is
 * read: every other escape sequence (OSC 52, a title, a link, a cursor
 * move), every control character and UNSEEN is dropped, so nothing in the
 * history acts here or reorders what is shown (xterm shows cells in
 * order; .lem-hl overrides the browser's bidi too), and the text is only
 * ever rendered as text (textContent).
 * Spaces that end a line and show nothing (no background, inverse or
 * line) are trimmed: -J keeps a line's trailing cells, which would wrap
 * into an empty row.
 */
export function historyLines(s) {
    const lines = [];
    let runs = [];
    let cur = '';
    let st = PLAIN;
    const flush = () => {
        if (cur !== '') runs.push({ text: cur, sgr: st });
        cur = '';
    };
    const end = () => {
        flush();
        while (runs.length > 0) {
            const r = runs[runs.length - 1];
            if (r.sgr.bg !== undefined || r.sgr.r || r.sgr.u || r.sgr.s || r.sgr.o) break;
            const t = r.text.replace(/ +$/, '');
            if (t !== '') {
                runs[runs.length - 1] = { text: t, sgr: r.sgr };
                break;
            }
            runs.pop();
        }
        lines.push(runs);
        runs = [];
    };
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 0x1b) {
            const n = s[i + 1];
            if (n === '[') {
                let j = i + 2;
                while (j < s.length && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j++;
                while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
                if (j < s.length && s[j] === 'm' && /^[0-9;:]*$/.test(s.slice(i + 2, j))) {
                    flush();
                    st = applySgr(st, s.slice(i + 2, j));
                }
                // A sequence cut short by the end of a line ends there.
                i = s[j] === '\n' ? j - 1 : j;
            } else if (n === ']' || n === 'P' || n === '_' || n === '^' || n === 'X') {
                // A string, to BEL or ST, or to the end of the line.
                let j = i + 2;
                while (j < s.length && s[j] !== '\x07' && s[j] !== '\n' && !(s[j] === '\x1b' && s[j + 1] === '\\')) j++;
                i = s[j] === '\x1b' ? j + 1 : s[j] === '\n' ? j - 1 : j;
            } else if (n !== '\n') {
                i += 1;
            }
            continue;
        }
        if (c === 10) {
            end();
            continue;
        }
        if (c === 9) {
            cur += ' ';
            continue;
        }
        if (c < 0x20 || c === 0x7f || (c >= 0x80 && c < 0xa0)) continue;
        if (c >= 0x61c && unseen.test(s[i])) continue;
        cur += s[i];
    }
    if (cur !== '' || runs.length > 0) end();
    return lines;
}

/** xterm's default palette: its 16 colours, the 6x6x6 cube, the greys. */
export const PALETTE = Object.freeze((() => {
    const p = ['#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
        '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec'];
    const v = [0, 95, 135, 175, 215, 255];
    const h = (n) => n.toString(16).padStart(2, '0');
    for (let i = 0; i < 216; i++) p.push(`#${h(v[Math.floor(i / 36)])}${h(v[Math.floor(i / 6) % 6])}${h(v[i % 6])}`);
    for (let i = 0; i < 24; i++) p.push(`#${h(8 + 10 * i).repeat(3)}`);
    return p;
})());

/**
 * The CSS for rendition sgr, as xterm draws it: bold in the bright colour
 * for 0..7, inverse swapping the two (fg and bg are the defaults).
 */
export function sgrStyle(sgr, fg = '#ffffff', bg = '#000000') {
    const pick = (c, bold) => (c === undefined ? undefined
        : typeof c === 'string' ? c : PALETTE[bold && c < 8 ? c + 8 : c]);
    let f = pick(sgr.fg, sgr.b) ?? fg;
    let b = pick(sgr.bg, false);
    if (sgr.r) [f, b] = [b ?? bg, f];
    const css = {};
    if (f !== fg) css.color = f;
    if (b !== undefined) css.backgroundColor = b;
    if (sgr.h) css.color = 'transparent';
    if (sgr.b) css.fontWeight = 'bold';
    if (sgr.i) css.fontStyle = 'italic';
    if (sgr.d) css.opacity = '0.5';
    const deco = [sgr.u && 'underline', sgr.s && 'line-through', sgr.o && 'overline'].filter(Boolean);
    if (deco.length > 0) css.textDecorationLine = deco.join(' ');
    if (sgr.u && sgr.ul !== undefined) css.textDecorationColor = pick(sgr.ul, false);
    return css;
}

/** Whether code point cp takes two cells (East Asian wide, and the emoji blocks). */
export function wideChar(cp) {
    return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff)
        || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xa000 && cp <= 0xa4cf)
        || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f)
        || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f)
        || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd);
}

/** A scroll DAT payload: lines i16 LE, clamped. */
export function scrollPayload(lines) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setInt16(0, Math.max(-32768, Math.min(32767, Math.trunc(lines))), true);
    return b;
}

/**
 * The renderer (header comment, Renderer). releaseAfter: how long a frame
 * may stay hidden before its WebGL context is given back; maxLosses: how
 * many lost contexts the page takes before it keeps the DOM renderer.
 */
export const GPU = Object.freeze({ releaseAfter: 5000, maxLosses: 3 });

/**
 * Which of xterm's renderers draws: 'webgl' while the frame is shown, and
 * for releaseAfter ms after it is hidden (a tab switched away and back
 * keeps its context); 'dom' once hidden longer, for good once WebGL could
 * not be had (no WebGL2) or was lost maxLosses times, and after a loss
 * until the frame has been hidden and shown again (a context taken back
 * because too many are open is not asked for again at once, which would
 * take another frame's).
 */
export class RendererChoice {
    constructor({ releaseAfter = GPU.releaseAfter, maxLosses = GPU.maxLosses } = {}) {
        this.releaseAfter = releaseAfter;
        this.maxLosses = maxLosses;
        this.unsupported = false;
        this.losses = 0;
        this.lostThisShow = false;
        this.visible = null;
        this.hiddenAt = 0;
    }

    /** The frame is shown (on) or hidden, at now. */
    shown(on, now) {
        if (on === this.visible) return;
        if (on && this.visible === false) this.lostThisShow = false;
        if (!on) this.hiddenAt = now;
        this.visible = on;
    }

    /** WebGL could not be had at all. */
    failed() {
        this.unsupported = true;
    }

    /** The WebGL context was lost. */
    lost() {
        this.losses++;
        this.lostThisShow = true;
    }

    /** The renderer to draw with, given the current one. */
    want(current, now) {
        if (this.unsupported || this.losses >= this.maxLosses || this.lostThisShow) return 'dom';
        if (this.visible) return 'webgl';
        return current === 'webgl' && now - this.hiddenAt < this.releaseAfter ? 'webgl' : 'dom';
    }

    /** Ms until want changes by time alone (a hidden frame's release), or null. */
    wait(current, now) {
        if (this.visible || current !== 'webgl') return null;
        return Math.max(0, this.hiddenAt + this.releaseAfter - now);
    }
}

/**
 * A software GL (header comment, Renderer): the renderer names, matched
 * without case inside the browser's name for its GL, that draw on the CPU.
 * There, WebGL takes the CPU xterm parses with and is slower than the DOM.
 */
export const SOFTWARE_GL = Object.freeze(['swiftshader', 'llvmpipe', 'softpipe', 'software', 'microsoft basic render']);

/**
 * Whether a GL renderer's name is a software one (SOFTWARE_GL), or tells
 * nothing: WebKit names every GL "Apple GPU", true on an Apple device
 * (apple) and a mask anywhere else (WebKitGTK, WPE), where a software GL
 * is common and cannot be told apart, so taken as one.
 */
export function softwareGl(name, apple = true) {
    if (typeof name !== 'string') return false;
    const n = name.toLowerCase();
    if (n.trim() === 'apple gpu' && !apple) return true;
    return SOFTWARE_GL.some((s) => n.includes(s));
}

/**
 * Whether this is an Apple device (macOS, iOS, iPadOS, which says
 * MacIntel): by the platform where there is one (a user agent may be set
 * to anything, as Safari's own on Linux), else by the user agent.
 */
export function appleDevice(platform, userAgent) {
    if (platform) return /Mac|iPhone|iPad|iPod/.test(String(platform));
    return /\b(Macintosh|iPhone|iPad|iPod)\b/.test(String(userAgent || ''));
}

/**
 * WebGL that cannot keep up (header comment, Renderer), measured in windows
 * of `window` ms while WebGL draws and the frame is shown: a window is slow
 * when at least `backlog` bytes of output wait for xterm and it parsed less
 * than `parseFloor` bytes a second, or when output came and the time
 * between animation frames (the median) was over `frameBound` ms. `windows`
 * slow windows in a row and the frame draws with the DOM for good. From the
 * step 1a measurements (PR body): software WebGL parsed 0.5 to 1.8 MiB/s
 * in a flood where the DOM parsed 4.5 (WebKit) to 15 (Chromium), and with
 * 4 or 7 panes streaming its frames came 300 ms to 1.2 s apart.
 */
export const SLOW_GPU = Object.freeze({
    window: 1000, windows: 3, backlog: 64 * 1024, parseFloor: 2 * 1024 * 1024, frameBound: 100,
    // The WebGL renderer draws every new glyph (character, colours,
    // attributes) into its atlas, which grows with the variety of the
    // output (a page of 512 px square, then more, up to
    // min(32, MAX_TEXTURE_IMAGE_UNITS) pages merged up to the GPU's largest
    // texture: gigabytes) and never shrinks: xterm's clearTextureAtlas
    // wipes the pages but keeps them. So the area of the pages the addon
    // has added past its first (its add and remove events) is kept, and
    // once a window it is over atlasArea (4 Mpx: 16 MiB of RGBA, held once
    // in the page canvases and once as textures) the addon goes and a new
    // one starts from one page (the security review's S3-3). Memory is
    // bounded by that plus a second of drawing, however few bytes each new
    // glyph costs. Ordinary output, coloured logs and editors included,
    // fills a page or a few (a page holds some 450 narrow glyphs at 14 px
    // and twice the pixels), far under it.
    atlasArea: 4 * 1024 * 1024,
});

export class SlowGpu {
    constructor(o = SLOW_GPU) {
        this.o = o;
        this.run = 0;
        this.slow = false;
    }

    /**
     * One window: ms long, parsed bytes in it, pending (written, not yet
     * parsed) at its end, arrived bytes in it, frame the median ms between
     * animation frames in it (null: none asked for). True once WebGL is
     * too slow here, and from then on.
     */
    window({ ms, parsed, pending, arrived, frame }) {
        if (this.slow) return true;
        const behind = pending >= this.o.backlog && parsed < (this.o.parseFloor * ms) / 1000;
        const choppy = arrived > 0 && frame !== null && frame > this.o.frameBound;
        this.run = behind || choppy ? this.run + 1 : 0;
        if (this.run >= this.o.windows) this.slow = true;
        return this.slow;
    }

    /** A gap (hidden, or the DOM drawing): the run starts again. */
    reset() {
        this.run = 0;
    }
}

/**
 * Output credit (header comment, Flow control): the bytes a stream frame
 * returns to the engine's window, and when. Output (tags 1, 2) counts once
 * xterm has parsed it (term.write's callback), so a terminal that cannot
 * keep up stops the engine's pump instead of piling up here; every other
 * frame counts as it is taken. The whole payload, tag included, as
 * SwspChannel.onArrived counted it.
 */
export function outputCredit(payload) {
    const b = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    return { bytes: b.byteLength, onParse: b.byteLength > 1 && (b[0] === TAG_STDOUT || b[0] === TAG_STDERR) };
}

function main() {
    if (location.pathname !== '/__bb/term') return;
    /* global Terminal, FitAddon, WebglAddon, SearchAddon, WebLinksAddon, UnicodeGraphemesAddon */
    // Font size (header comment): a pinch's, kept in this origin, else the
    // default for the pointer (refit).
    const FONT_KEY = 'lem.term.font.v1';
    let chosen = null;
    try {
        chosen = storedFont(localStorage.getItem(FONT_KEY));
    } catch (e) {
        // Storage refused: the default size.
    }
    const coarse = () => matchMedia('(pointer: coarse)').matches;
    const term = new Terminal({
        cursorBlink: true,
        fontFamily: 'Menlo, Monaco, "DejaVu Sans Mono", monospace',
        fontSize: chosen ?? FONT.desktop,
        scrollback: 5000,
        convertEol: false,
        // Option-drag selects over a program that tracks the mouse, as
        // Shift-drag does off a Mac (header comment).
        macOptionClickForcesSelection: true,
        windowOptions: {
            restoreWin: false, minimizeWin: false, setWinPosition: false, setWinSizePixels: false,
            raiseWin: false, lowerWin: false, refreshWin: false, setWinSizeChars: false,
            maximizeWin: false, fullscreenWin: false, getWinState: false, getWinPosition: false,
            getWinSizePixels: false, getScreenSizePixels: false, getCellSizePixels: false,
            getWinSizeChars: false, getScreenSizeChars: false, getIconTitle: false,
            getWinTitle: false, pushTitle: false, popTitle: false, setWinLines: false,
        },
        // OSC 8 links (header comment, Links): openLink.
        linkHandler: { activate: (event, uri) => openLink(event, uri), hover: (event, uri) => linkHover(uri), leave: () => linkLeave() },
        // The decorations (find's matches) and the unicode handling (widths)
        // are xterm's "proposed" API. Only Lem's code runs in this frame.
        allowProposedApi: true,
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    const el = document.getElementById('terminal');
    term.open(el);
    // ADR-0015 §6.6 (KeyGate): until this frame is armed, every key, paste
    // and input method's text typed in it is dropped here, before xterm,
    // the paste fields, find, its hand-back to the grid, the history view or
    // the key bar see it (the first listeners on the window, in its capture
    // phase). Everything else that sends to the shell (term.input) does so
    // inside one of those events, or a press here, which arms the frame (the
    // key bar's buttons). Key releases go on: they type nothing, and the key
    // bar and xterm keep their state by them.
    let tellKeys = () => {};
    // The chord's word to the dashboard (focus_out), once init came.
    let tellFocusOut = () => {};
    // Status's reset at a new attachment (set where the frame is made).
    let resendStatus = () => {};
    const CLICK_TO_TYPE = 'Click here to type';
    const gate = new KeyGate({
        now: () => performance.now(),
        hasFocus: () => document.hasFocus(),
        ask: (has) => tellKeys(has),
    });
    const sinks = () => [term.textarea, pasteField, pasteLayer];
    const gated = (e) => {
        if (gate.live) return;
        if (e.cancelable) e.preventDefault();
        e.stopImmediatePropagation();
        // What was typed went nowhere: the way in (ADR-0015 §6.6).
        if (e.type === 'keydown') say(CLICK_TO_TYPE);
        // An input method's text already in a field: gone with it.
        if ((e.type === 'input' || e.type === 'compositionend') && sinks().includes(e.target)) e.target.value = '';
    };
    for (const type of ['keydown', 'keypress', 'beforeinput', 'input', 'paste', 'drop', 'compositionstart', 'compositionupdate', 'compositionend']) {
        window.addEventListener(type, gated, true);
    }
    // The pane-mode chord (ADR-0015 §6.4): a trusted Ctrl+Shift+Space, taken
    // here, right after the gate (an unarmed frame's is dropped with every
    // other key) and before everything else that sees keys: the view-mode
    // branch, xterm, find, the history view and the key bar. So a viewer can
    // leave too, and no program gets it (xterm makes no key of it anyway).
    // The frame gives away only its own keys: focus_out names nothing, and
    // the dashboard takes it only while this frame holds the keys by its
    // give. Output never makes a trusted key event, so no program can send it.
    window.addEventListener('keydown', (e) => {
        if (!paneChord(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) tellFocusOut();
    }, true);
    for (const type of ['pointerdown', 'mousedown', 'touchstart']) {
        window.addEventListener(type, (e) => gate.press(e.isTrusted), { capture: true, passive: true });
    }
    window.addEventListener('focus', () => gate.focus());
    window.addEventListener('blur', () => gate.blur());
    // Links (header comment): an OSC 8 link and a plain URL in the output
    // open through this one handler, http(s) only, with no opener and no
    // referrer: with a mouse on Ctrl+click (Cmd+click on a Mac), on a touch
    // screen by a tap that asks first, in a view (another user's terminal,
    // whose text a program there chooses) by asking first (linkAction,
    // linkOffer). The pointer shows where one goes.
    function openLink(event, uri) {
        // A touch's own mouse events: the tap has asked already (tapLink).
        if (performance.now() - touchedAt < 1000) return;
        const href = safeLink(uri);
        if (href === null) return;
        const act = linkAction(event, { mac, touch: coarse(), view: viewMode });
        if (act === 'ask') offerLink(href);
        else if (act === 'open') window.open(href, '_blank', 'noopener,noreferrer');
    }
    // A tap on a link asks (touchEnd calls tapLink with the touch's own
    // point). Not through the mouse events a browser makes of the tap: they
    // come all at once (Chromium), before xterm has found the link under
    // them, and at a point the browser may have moved towards something it
    // thinks clickable (Chromium's touch adjustment: another row). Instead
    // xterm's link finder is shown a pointer moving onto the touch's cell,
    // from the next row (a cell it last saw is not looked at again), and the
    // hover it reports there asks (tapping). Dispatched on the screen alone,
    // not bubbling: nothing else (no mouse report to the program) sees them.
    let touchedAt = -Infinity;
    let tapping = false;
    function tapLink(x, y) {
        if (screenEl === null) return;
        const move = (cy) => screenEl.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: cy }));
        const r = screenEl.getBoundingClientRect();
        const h = r.height / term.rows;
        screenEl.dispatchEvent(new MouseEvent('mouseleave'));
        move(y + h < r.bottom ? y + h : y - h);
        tapping = true;
        try {
            move(y);
        } finally {
            tapping = false;
        }
    }
    function linkHover(uri) {
        const href = safeLink(uri);
        if (href === null) return;
        el.title = linkTitle(href, { mac, touch: coarse() });
        if (!tapping) return;
        const act = linkAction(null, { mac, touch: true, view: viewMode });
        if (act === 'ask') offerLink(href);
        else if (act === 'open') window.open(href, '_blank', 'noopener,noreferrer');
    }
    function linkLeave() {
        el.removeAttribute('title');
    }
    // Plain URLs (the web links addon finds them, http(s) only), opened by
    // openLink, never by the addon's own handler.
    // Each of the three addons is optional (optionalAddon): without its
    // script, or if it fails, the terminal works without that feature.
    optionalAddon(term, () => new WebLinksAddon.WebLinksAddon((event, uri) => openLink(event, uri), { hover: (event, uri) => linkHover(uri), leave: () => linkLeave() }));
    // Widths (header comment): UNICODE.version's.
    // The addon's own provider is not public: read from the pinned file's
    // field (its node test checks the name). Without it, the addon's widths.
    // Without the addon, xterm's own Unicode 6 widths.
    const graphemes = optionalAddon(term, () => new UnicodeGraphemesAddon.UnicodeGraphemesAddon());
    const base = graphemes?._provider15Graphemes;
    if (base?.version === UNICODE.base) {
        term.unicode.register(tmuxWidths(base));
        term.unicode.activeVersion = UNICODE.version;
    } else if (graphemes !== null) {
        term.unicode.activeVersion = UNICODE.base;
    }
    // Find's search (header comment, Find); null: no find.
    const searcher = optionalAddon(term, () => new SearchAddon.SearchAddon({ highlightLimit: FIND.highlightLimit }));
    // Synchronized output (DEC mode 2026, header comment) is not honoured:
    // xterm holds the redraw for up to a second per CSI ? 2026 h, so a
    // program repeating it would keep a viewer's screen at a redraw a
    // second. Set alone it is dropped; set with other modes, cleared once
    // that output is parsed. tmux in between passes it from no pane
    // anyway (only tmux 3.2's passthrough does).
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => params.length > 0 && params.every((p) => p === 2026));
    term.onWriteParsed(() => {
        if (term.modes.synchronizedOutputMode) term.write('\x1b[?2026l');
    });
    // The renderer (header comment): WebGL while the frame is shown and the
    // browser gives a context, else the DOM. #terminal's data-renderer says
    // which draws.
    const gpu = new RendererChoice();
    const screenEl = term.element.querySelector('.xterm-screen');
    let webgl = null;   // { addon, gl } while WebGL draws
    el.dataset.renderer = 'dom';
    const dropWebgl = () => {
        if (webgl === null) return;
        const { addon, gl } = webgl;
        webgl = null;
        el.dataset.renderer = 'dom';
        try {
            addon.dispose();   // xterm's DOM renderer again, redrawn
        } catch (e) {
            // Disposed already.
        }
        // The context back now, not at the next garbage collection: a page
        // has only so many (about 16 in Chromium).
        try {
            gl?.getExtension('WEBGL_lose_context')?.loseContext();
        } catch (e) {
            // Lost already.
        }
    };
    // The GL the browser gives (header comment, Renderer), judged on the
    // addon's own context, before it draws: no context of its own is made
    // to ask. gpuKind: null until judged, then 'ok'; anything else is the
    // DOM for good, and data-gpu says why ('none': no WebGL2 context without
    // a major performance caveat; 'software': a name in SOFTWARE_GL).
    let gpuKind = null;
    const glName = (gl) => {
        try {
            // The unmasked name where the browser gives it, else RENDERER
            // (Firefox no longer has the extension; its RENDERER is real).
            const ext = gl.getExtension('WEBGL_debug_renderer_info');
            return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
        } catch (e) {
            return '';   // No name: the caveat test stands.
        }
    };
    const giveUp = (why) => {
        gpuKind = why;
        gpu.failed();
        el.dataset.gpu = why;
    };
    const useWebgl = () => {
        if (typeof WebglAddon === 'undefined') {
            gpu.failed();
            return;
        }
        const had = new Set(screenEl?.querySelectorAll('canvas') ?? []);
        let addon = null;
        // The addon asks for its context inside loadAddon: asked here with
        // failIfMajorPerformanceCaveat, which a browser on a software GL (or
        // a GPU it blocks) refuses, so the addon throws. Only for that call.
        const getContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, opts, ...rest) {
            return getContext.call(this, type, type === 'webgl2' ? { ...opts, failIfMajorPerformanceCaveat: true } : opts, ...rest);
        };
        try {
            addon = new WebglAddon.WebglAddon();
            term.loadAddon(addon);
        } catch (e) {
            // No WebGL2 here, none without the caveat, or none left: the DOM
            // renderer, for good.
            try {
                addon?.dispose();
            } catch (e2) {
                // Never activated.
            }
            giveUp('none');
            return;
        } finally {
            HTMLCanvasElement.prototype.getContext = getContext;
        }
        let gl = null;
        for (const c of screenEl?.querySelectorAll('canvas') ?? []) {
            if (!had.has(c)) gl = gl ?? c.getContext('webgl2');
        }
        webgl = { addon, gl, area: 0 };
        el.dataset.renderer = 'webgl';
        // Judged once a page, on this context, before anything is drawn (the
        // addon draws in an animation frame): a software GL's is given back
        // at once. The name is read here and goes nowhere.
        if (gpuKind === null) {
            if (softwareGl(gl === null ? '' : glName(gl), appleDevice(navigator.platform, navigator.userAgent))) {
                dropWebgl();
                giveUp('software');
                return;
            }
            gpuKind = 'ok';
        }
        // The area of the pages the atlas added (atlasArea); its first page
        // came before these listeners and is not counted.
        const w = webgl;
        addon.onAddTextureAtlasCanvas((c) => { w.area += c.width * c.height; });
        addon.onRemoveTextureAtlasCanvas((c) => { w.area -= c.width * c.height; });
        addon.onContextLoss(() => lost());
    };
    // A lost context falls back at once (the addon would wait 3 s for it to
    // come back, drawing nothing meanwhile). The event does not bubble: this
    // listener has it on its way down to the canvas.
    function lost() {
        if (webgl === null) return;
        gpu.lost();
        dropWebgl();
        pickRenderer();
    }
    screenEl?.addEventListener('webglcontextlost', lost, true);
    let gpuTimer = 0;
    // Shown: the page is, the frame has a box (a pane the dashboard hides is
    // display: none, its frame 0 by 0 in Chromium), and the grid is in the
    // page's viewport (WebKit keeps a hidden frame's own layout at its last
    // size; an IntersectionObserver, against the top-level viewport, sees it
    // go). Until the observer has said, shown.
    let onScreen = null;
    const shown = () => document.visibilityState === 'visible' && el.clientWidth > 0 && el.clientHeight > 0 && onScreen !== false;
    function pickRenderer() {
        clearTimeout(gpuTimer);
        gpuTimer = 0;
        const now = performance.now();
        gpu.shown(shown(), now);
        const want = gpu.want(webgl !== null ? 'webgl' : 'dom', now);
        if (want === 'webgl' && webgl === null) useWebgl();
        else if (want === 'dom' && webgl !== null) dropWebgl();
        const wait = gpu.wait(webgl !== null ? 'webgl' : 'dom', now);
        if (wait !== null) gpuTimer = setTimeout(pickRenderer, wait + 1);
    }
    document.addEventListener('visibilitychange', pickRenderer);
    new IntersectionObserver((entries) => {
        const e = entries[entries.length - 1];
        if (e === undefined) return;
        onScreen = e.isIntersecting;
        pickRenderer();
    }).observe(el);
    // A frame hidden with display: none may get no rendering steps, so no
    // ResizeObserver callback says so; its box, read, does.
    setInterval(() => {
        if (gpu.visible !== shown()) pickRenderer();
    }, 1000);
    // WebGL that cannot keep up (SlowGpu) gives way to the DOM for the rest
    // of the page's life: no going back and forth. out counts the output
    // handed to xterm and parsed (streamData); the animation frames are
    // timed only while WebGL draws and output came within a window.
    const slowGpu = new SlowGpu();
    const out = { written: 0, parsed: 0, at: -Infinity };
    let frameGaps = [];
    let framesOn = false;
    let frameLast = 0;
    const frameTick = (t) => {
        if (webgl === null || performance.now() - out.at > SLOW_GPU.window) {
            framesOn = false;
            return;
        }
        if (frameLast !== 0) frameGaps.push(t - frameLast);
        frameLast = t;
        requestAnimationFrame(frameTick);
    };
    const outputCame = (n) => {
        out.written += n;
        out.at = performance.now();
        if (framesOn || webgl === null) return;
        framesOn = true;
        frameLast = 0;
        requestAnimationFrame(frameTick);
    };
    let slowFrom = null;   // { at, written, parsed }: the window so far
    setInterval(() => {
        const now = performance.now();
        if (webgl === null || !shown()) {
            slowGpu.reset();
            slowFrom = null;
            frameGaps = [];
            return;
        }
        // The glyph atlas (header comment, Renderer): past
        // SLOW_GPU.atlasArea, a new addon, which starts from one page
        // (clearing it would keep every page it grew).
        if (webgl.area > SLOW_GPU.atlasArea) {
            dropWebgl();
            useWebgl();
            if (webgl === null) return;
        }
        const from = slowFrom;
        slowFrom = { at: now, written: out.written, parsed: out.parsed };
        const gaps = frameGaps.sort((a, b) => a - b);
        frameGaps = [];
        if (from === null) return;
        const ms = now - from.at;
        // Frames asked for and none came in the window: one gap that long.
        const frame = gaps.length > 0 ? gaps[gaps.length >> 1] : framesOn ? ms : null;
        const slow = slowGpu.window({
            ms, parsed: out.parsed - from.parsed, pending: out.written - out.parsed, arrived: out.written - from.written, frame,
        });
        if (slow) {
            gpu.failed();
            el.dataset.gpu = 'slow';
            dropWebgl();
            pickRenderer();
        }
    }, SLOW_GPU.window);
    // The bell (header comment, Bell): a flash over the grid, at most one
    // every BELL.every ms, and none while the frame is hidden.
    let lastBell = -Infinity;
    let bellTimer = 0;
    term.onBell(() => {
        const now = performance.now();
        if (!bellDue(lastBell, now, shown())) return;
        lastBell = now;
        el.classList.add('lem-bell');
        clearTimeout(bellTimer);
        bellTimer = setTimeout(() => el.classList.remove('lem-bell'), BELL.flash);
    });
    // View mode (header comment): set per connection, before its stream
    // opens (setView). viewSize is the engine's size for the grid, null
    // until its SYN reply.
    let viewMode = false;
    let viewSize = null;
    // The owner's window, whole: the grid at viewSize, in the largest font up
    // to the usual one (a pinch's, else the desktop's) at which it fits the
    // pane, centred by term.css. Past VIEW_FONT_MIN it is scaled down, so
    // it still fits (xterm's own mouse selection is then off by the scale;
    // a touch selection is not: cellAt reads the drawn box).
    const layoutView = () => {
        if (el.clientWidth <= 0 || el.clientHeight <= 0 || viewSize === null) return;
        const { cols, rows } = viewSize;
        if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
        const size = fitFont((s) => {
            term.options.fontSize = s;
            const p = fit.proposeDimensions();
            return p !== undefined && p.cols >= cols && p.rows >= rows;
        }, VIEW_FONT_MIN, Math.max(VIEW_FONT_MIN, chosen ?? FONT.desktop));
        term.options.fontSize = size ?? VIEW_FONT_MIN;
        term.element.style.transform = '';
        if (size !== null) return;
        requestAnimationFrame(() => {
            const screen = term.element?.querySelector('.xterm-screen');
            if (!screen || screen.offsetWidth <= 0 || screen.offsetHeight <= 0) return;
            const k = Math.min(1, el.clientWidth / screen.offsetWidth, el.clientHeight / screen.offsetHeight);
            term.element.style.transform = k < 1 ? `scale(${k})` : '';
        });
    };
    // On a touch screen with no pinched size, the default follows the
    // width (rotation), not the height (a keyboard opening).
    let autoWidth = -1;
    const refit = () => {
        if (el.clientWidth <= 0 || el.clientHeight <= 0) return;
        if (viewMode) {
            layoutView();
            return;
        }
        if (chosen === null && coarse()) {
            if (el.clientWidth !== autoWidth) {
                autoWidth = el.clientWidth;
                // xterm measures the cell as the option changes, so the fit
                // addon proposes the columns for each size tried.
                term.options.fontSize = autoFont((size) => {
                    term.options.fontSize = size;
                    return fit.proposeDimensions()?.cols ?? 0;
                });
            }
        } else if (chosen === null && term.options.fontSize !== FONT.desktop) {
            autoWidth = -1;
            term.options.fontSize = FONT.desktop;
        }
        fit.fit();
    };
    refit();
    term.write('Connecting…\r\n');

    // The key bar (header comment). Never in a view: a guest types nothing,
    // so it gets no bar (setView updates it). The bar's bytes take onData
    // and send() in any case, whose view gates drop them.
    const keyBarAllowed = () => !viewMode;
    // While find's field has the focus the bar's keys do nothing: a key
    // meant for the field never reaches the shell.
    const keybar = mountKeyBar({
        term, el, enabled: keyBarAllowed, onFind: () => findOpen(), find: searcher !== null,
        held: () => document.activeElement === findInput,
    });

    const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    // Find (header comment), in a view too: its key opens the bar (or
    // selects its field again), wherever the focus is in the frame, and
    // reaches no program.
    window.addEventListener('keydown', (e) => {
        if (searcher === null || !findKey(e, mac)) return;
        e.preventDefault();
        e.stopPropagation();
        findOpen();
    }, true);
    term.attachCustomKeyEventHandler((e) => {
        if (viewMode) {
            // A viewer's keys type nothing: a copy key copies the
            // selection, and xterm handles no key at all.
            if (clipboardKey(e, { mac, selection: term.hasSelection() }) === 'copy' && e.type === 'keydown') {
                e.preventDefault();
                copySelection();
            }
            return false;
        }
        // A key the system keyboard sends while the bar's ctrl or alt is
        // on: the bar sends it again, modified, as xterm's own key.
        if (keybar.key(e)) return false;
        const bytes = keyBytes(e, mac);
        if (bytes !== null) {
            // Sent once, on keydown, as typed input (onData below); the
            // cancelled keydown fires no keypress and puts no newline in
            // xterm's textarea.
            if (e.type === 'keydown') {
                e.preventDefault();
                term.input(bytes);
            }
            return false;
        }
        const k = clipboardKey(e, { mac, selection: term.hasSelection() });
        if (k === 'copy') {
            if (e.type === 'keydown') {
                e.preventDefault();
                copySelection();
                // Ctrl+C: the next one interrupts.
                if (!mac && e.keyCode === 67 && !e.shiftKey) term.clearSelection();
            }
            return false;
        }
        // false: xterm neither handles nor cancels the key, so the browser
        // pastes, through the listener below.
        return k === null;
    });

    // Copy: the selection, on a user gesture only (a key above, the bar's
    // Copy, the context menu's Copy). copying is the text a copy this file
    // started writes, and copied whether the copy event came.
    let copying = null;
    let copied = false;
    document.addEventListener('copy', (e) => {
        // A copy in find's field is the field's own (the browser's).
        if (findBar.contains(e.target)) return;
        const text = copying ?? viewSelection() ?? (term.hasSelection() ? term.getSelection() : null);
        if (text === null || !e.clipboardData) return;
        e.clipboardData.setData('text/plain', text);
        e.preventDefault();
        e.stopImmediatePropagation();   // xterm's own would write it again
        copied = copying !== null;
    }, true);
    const copySelection = () => copyText(term.getSelection());
    // Text to the clipboard, in a user gesture's own handler.
    function copyText(text) {
        if (text === '') return false;
        copying = text;
        copied = false;
        try {
            document.execCommand('copy');
        } catch (e) {
            // Refused: the fallback below.
        }
        copying = null;
        if (!copied) navigator.clipboard?.writeText(text).catch(() => {});
        return true;
    }

    // Paste: taken before xterm sees it, ESC removed, then pasted by xterm,
    // which adds the bracket when the shell asked for bracketed paste. The
    // one sink for xterm's textarea (keys, the context menu) and the touch
    // bar's Paste (pasteField), behind the stale guard on document.
    const pasteIn = (e) => {
        if (viewMode) {
            // A viewer pastes nothing, and the browser puts nothing in the
            // textarea either.
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        const text = e.clipboardData?.getData('text/plain');
        if (typeof text !== 'string') return;
        e.preventDefault();
        e.stopImmediatePropagation();
        term.paste(cleanPaste(text));
    };
    el.addEventListener('paste', pasteIn, true);

    // Right-click: the program's while it tracks the mouse (xterm has sent it
    // the press already); otherwise, and with Shift, the browser's.
    el.addEventListener('contextmenu', (e) => {
        if (menuToApp(term.modes.mouseTrackingMode, e)) e.preventDefault();
    });

    let stream = null;   // { id, swsp }
    // Every DAT this frame sends: a view sends history requests and nothing
    // else (viewSends), whatever asked for it.
    const send = (tag, bytes) => {
        if (stream === null || (viewMode && !viewSends(tag))) return;
        const buf = new Uint8Array(1 + bytes.length);
        buf[0] = tag;
        buf.set(bytes, 1);
        stream.swsp.queueOnStream(stream, stream.id, [[FLAG_DAT, buf]]);
    };
    term.onData((data) => {
        if (viewMode) return;
        if (swallowed(data)) return;
        // The bar's armed ctrl or alt on the next character typed.
        data = keybar.typed(data);
        closeHistory(false);
        live();
        send(TAG_STDIN, new TextEncoder().encode(data));
    });
    term.onBinary((data) => {
        if (viewMode) return;
        if (swallowed(data)) return;
        closeHistory(false);
        live();
        send(TAG_STDIN, Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff));
    });
    term.onResize(({ cols, rows }) => {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint16(0, cols, true);
        new DataView(b.buffer).setUint16(2, rows, true);
        send(TAG_RESIZE, b);
    });

    // A line over the terminal for a few seconds (what a drag needs, that a
    // copy happened).
    const note = document.createElement('div');
    note.className = 'lem-note';
    note.setAttribute('role', 'status');   // read out, politely
    note.hidden = true;
    document.body.append(note);
    let noteTimer = 0;
    const say = (text) => {
        note.textContent = text;
        note.hidden = false;
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => { note.hidden = true; }, 4000);
    };

    // Program copy (header comment). lastInput: when the user last pressed a
    // key, pressed or released a button, or lifted a finger here (trusted
    // events only). copyAllowed: the dashboard's word for this machine (init,
    // then copy messages); copyPending: a write held while the dashboard asks.
    let lastInput = -Infinity;
    const inputAt = (e) => {
        if (e.isTrusted) lastInput = performance.now();
    };
    for (const type of ['keydown', 'pointerdown', 'pointerup', 'touchend']) {
        window.addEventListener(type, inputAt, { capture: true, passive: true });
    }
    let copyAllowed = false;
    // The dashboard's word (init, then copy messages), which copyAllowed and
    // copyOff follow while the connection controls; a view's are off.
    let dCopyAllowed = false;
    let dCopyOff = false;
    // copyOff: this browser has program copy Off for the machine (init's
    // copy_off, then copy messages' off); the next SYN declines copies.
    let copyOff = false;
    // copyPaused: a tab's Program copy switch is off (copy messages'
    // paused): nothing is written or asked (pausedCopy).
    let copyPaused = false;
    // { text, at, stale }: stale once a later write came while asking, so
    // Allow never writes a text other than the one that asked.
    let copyPending = null;
    let lastAsk = -Infinity;
    // When this frame asked (copy_ask), while no copy message came since:
    // under a tab shell, only within PROGRAM_COPY.offerFor of it may a copy
    // message raise the mode (askAnswered, tabCopy). null: no question open.
    let askAt = null;
    const COPIED = 'Copied by a program in this terminal';
    // Every write says so; while the line already says it, a write only
    // keeps it up, so a noisy program cannot make it flicker or be read out
    // again and again.
    // A note said once and kept up while it repeats: a noisy program
    // cannot make it flicker or be read out again and again.
    const keepSaying = (text) => {
        if (!note.hidden && note.textContent === text) {
            clearTimeout(noteTimer);
            noteTimer = setTimeout(() => { note.hidden = true; }, 4000);
        } else {
            say(text);
        }
    };
    const copiedNote = () => keepSaying(COPIED);
    // The tab's Program copy switch is off and a program copied: nothing
    // was written, and the note says so, so the switch is seen working.
    const PAUSED = 'A program tried to copy: Program copy is off.';
    // Where the browser refuses a write outside a user gesture (Safari;
    // Firefox once its activation has lapsed): the text is offered, and the
    // tap on Copy writes it.
    const offer = document.createElement('div');
    offer.className = 'lem-copy-offer';
    offer.setAttribute('role', 'status');
    offer.hidden = true;
    const offerLine = document.createElement('span');
    offerLine.textContent = 'A program in this terminal copied text.';
    const offerButton = document.createElement('button');
    offerButton.type = 'button';
    offerButton.textContent = 'Copy';
    offer.append(offerLine, offerButton);
    document.body.append(offer);
    let offered = null;
    let offerTimer = 0;
    const hideOffer = () => {
        offered = null;
        offer.hidden = true;
        clearTimeout(offerTimer);
    };
    const offerCopy = (text) => {
        offered = text;
        offer.hidden = false;
        clearTimeout(offerTimer);
        offerTimer = setTimeout(hideOffer, PROGRAM_COPY.offerFor);
    };
    // A link in a view (linkHandler): its target, in full, and Open, whose
    // click opens it. The target is text (textContent), never markup.
    const linkOffer = document.createElement('div');
    linkOffer.className = 'lem-copy-offer lem-link-offer';
    linkOffer.setAttribute('role', 'dialog');
    linkOffer.setAttribute('aria-label', 'Open link');
    linkOffer.hidden = true;
    const linkLine = document.createElement('span');
    const linkTarget = document.createElement('span');
    linkTarget.className = 'lem-link-target';
    linkLine.append('Open ', linkTarget, '?');
    const linkOpen = document.createElement('button');
    linkOpen.type = 'button';
    linkOpen.textContent = 'Open';
    const linkCancel = document.createElement('button');
    linkCancel.type = 'button';
    linkCancel.className = 'lem-quiet';
    linkCancel.textContent = 'Cancel';
    const linkButtons = document.createElement('span');
    linkButtons.append(linkCancel, linkOpen);
    linkOffer.append(linkLine, linkButtons);
    document.body.append(linkOffer);
    let linkHref = null;
    let linkTimer = 0;
    const hideLink = () => {
        linkHref = null;
        linkOffer.hidden = true;
        clearTimeout(linkTimer);
    };
    const offerLink = (href) => {
        linkHref = href;
        linkTarget.textContent = href;
        linkOffer.hidden = false;
        clearTimeout(linkTimer);
        linkTimer = setTimeout(hideLink, 15000);
    };
    linkOpen.addEventListener('click', () => {
        const href = linkHref;
        hideLink();
        if (href !== null) window.open(href, '_blank', 'noopener,noreferrer');
    });
    linkCancel.addEventListener('click', hideLink);

    // Find (header comment): a bar over the grid's top right. It searches
    // what xterm holds (searcher: the search addon), shows the matches and
    // selects the current one; nothing goes upstream.
    const findBar = document.createElement('div');
    findBar.className = 'lem-find';
    findBar.setAttribute('role', 'search');
    findBar.hidden = true;
    const findInput = document.createElement('input');
    findInput.type = 'text';
    findInput.placeholder = 'Find';
    findInput.setAttribute('aria-label', 'Find in terminal');
    for (const [k, v] of Object.entries({ autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search' })) {
        findInput.setAttribute(k, v);
    }
    const findCount = document.createElement('span');
    findCount.className = 'lem-find-count';
    findCount.setAttribute('aria-live', 'polite');
    const findButton = (label, aria) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.setAttribute('aria-label', aria);
        // The focus stays in the field.
        b.addEventListener('mousedown', (e) => e.preventDefault());
        return b;
    };
    const findPrev = findButton('↑', 'Previous match');
    const findNext = findButton('↓', 'Next match');
    const findClose = findButton('×', 'Close find');
    // What find covers, said where it matters: under tmux (the alternate
    // screen) xterm holds the screen alone, and tmux the history.
    const findHint = document.createElement('div');
    findHint.className = 'lem-find-hint';
    findHint.textContent = 'Searches what is on screen. Scrolling back to the history closes find.';
    findBar.append(findInput, findCount, findPrev, findNext, findClose, findHint);
    document.body.append(findBar);
    const findOpts = { decorations: FIND.decorations };
    const findShow = (r) => {
        findCount.textContent = findInput.value === '' ? '' : findCountText(r.resultIndex, r.resultCount);
    };
    searcher?.onDidChangeResults(findShow);
    const findGo = (back) => {
        const q = findInput.value;
        if (q === '') {
            searcher?.clearDecorations();
            findCount.textContent = '';
            return;
        }
        if (back) searcher?.findPrevious(q, findOpts);
        else searcher?.findNext(q, findOpts);
    };
    const findOpen = (text = '') => {
        if (searcher === null) return;
        // The history view would cover the matches: back to live first.
        // (Opening the history view closes find: the two are never up
        // together.)
        closeHistory(false);
        findBar.hidden = false;
        findHint.hidden = term.buffer.active.type !== 'alternate';
        if (text !== '') findInput.value = text;
        findInput.focus();
        findInput.select();
        if (findInput.value !== '') findGo(false);
    };
    // focus: the keys back to the terminal (Escape, Close); false when the
    // history view takes over (openHistory), whose keys then go nowhere
    // until the view or the grid is clicked (the history key listener).
    const findShut = (focus = true) => {
        if (findBar.hidden) return;
        if (document.activeElement === findInput) findInput.blur();
        findBar.hidden = true;
        searcher?.clearDecorations();
        findCount.textContent = '';
        if (focus) term.focus();
    };
    findInput.addEventListener('input', () => {
        if (findInput.value === '') findGo(false);
        else searcher?.findNext(findInput.value, { ...findOpts, incremental: true });
    });
    findInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            findGo(e.shiftKey);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            findShut();
        }
    });
    findPrev.addEventListener('click', () => findGo(true));
    findNext.addEventListener('click', () => findGo(false));
    findClose.addEventListener('click', findShut);
    offerButton.addEventListener('mousedown', (e) => e.preventDefault());
    offerButton.addEventListener('click', () => {
        const text = offered;
        hideOffer();
        if (text !== null && copyText(text)) say(COPIED);
        if (!coarse()) term.focus();
    });
    const writeNow = (text) => {
        const done = navigator.clipboard?.writeText(text);
        if (done === undefined) {
            offerCopy(text);
            return;
        }
        done.then(() => {
            hideOffer();
            copiedNote();
        }, () => offerCopy(text));
    };
    // At most one write every PROGRAM_COPY.every ms; the last one waiting wins.
    let lastWrite = -Infinity;
    let writeTimer = 0;
    let writeNext = null;
    const programWrite = (text) => {
        copyPending = null;
        writeNext = text;
        if (writeTimer !== 0) return;
        const wait = lastWrite + PROGRAM_COPY.every - performance.now();
        // Checked again as a held write goes: the machine still allowed,
        // this frame still focused and shown.
        const go = () => {
            writeTimer = 0;
            const t = writeNext;
            writeNext = null;
            lastWrite = performance.now();
            if (t === null || !copyAllowed || !document.hasFocus() || document.visibilityState !== 'visible') return;
            writeNow(t);
        };
        if (wait <= 0) go();
        else writeTimer = setTimeout(go, wait);
    };
    // A held write is dropped when copy stops being allowed (paused,
    // lowered): an Off then On inside PROGRAM_COPY.every releases nothing.
    const dropWrite = () => {
        if (writeTimer !== 0) clearTimeout(writeTimer);
        writeTimer = 0;
        writeNext = null;
    };
    // OSC 52 from the program: written only with the machine allowed, this
    // frame focused and shown, and the user's own input here moments ago;
    // otherwise dropped without a word. A read ('?') is never answered:
    // nothing here reads the clipboard (the frame's allow is clipboard-write
    // alone). Always handled (true), so xterm does nothing more with it.
    term.parser.registerOscHandler(52, (data) => {
        // Copies are off for a viewer (ADR-0010 §7.3): dropped, and nothing
        // is asked.
        if (viewMode) return true;
        const r = programCopy(data);
        if (r.kind === 'query' || r.kind === 'invalid') return true;
        const now = performance.now();
        if (!document.hasFocus() || document.visibilityState !== 'visible' || now - lastInput > PROGRAM_COPY.window) return true;
        if (r.kind === 'big') {
            say('A program tried to copy more than 100 KB: nothing was copied.');
            return true;
        }
        if (!copyAllowed) {
            // Paused by the tab's switch: dropped, and nothing is asked;
            // the note says so.
            if (copyPaused) {
                keepSaying(PAUSED);
                return true;
            }
            // The question is the dashboard's, in its own chrome: this frame
            // can ask for it, never answer it.
            if (copyPending === null || now - copyPending.at > PROGRAM_COPY.offerFor) copyPending = { text: r.text, at: now, stale: false };
            else copyPending.stale = true;
            if (now - lastAsk >= PROGRAM_COPY.askEvery) {
                lastAsk = now;
                askAt = now;
                frame.post({ v: 1, t: 'copy_ask' });
            }
            return true;
        }
        programWrite(r.text);
        return true;
    });

    // Touch scroll's steps (header comment). To tmux: summed, one scroll in
    // flight (scrollWait, its timer, until the engine's output answers it);
    // scrolledBack is how far back this frame has taken it; frameGate, at
    // most one scroll an animation frame, however fast the engine answers
    // (each is a tmux call there). canScroll: whether the engine takes tag 5
    // (touchScroll: its SYN reply, else init's scroll, the dashboard's
    // reading of its version: byVersion); null until the SYN reply, while a
    // step is dropped without a word.
    let byVersion;
    let canScroll = null;
    let tmuxLines = 0;
    let scrollWait = 0;
    let frameGate = 0;
    let scrolledBack = 0;
    const flushTmux = () => {
        if (scrollWait !== 0 || frameGate !== 0 || tmuxLines === 0) return;
        const n = tmuxLines;
        tmuxLines = 0;
        scrolledBack = Math.max(0, scrolledBack + n);
        send(TAG_SCROLL, scrollPayload(n));
        scrollWait = setTimeout(scrollAnswered, SCROLL_WAIT);
        frameGate = requestAnimationFrame(() => {
            frameGate = 0;
            flushTmux();
        });
    };
    function scrollAnswered() {
        clearTimeout(scrollWait);
        scrollWait = 0;
        flushTmux();
    }
    const step = (steps, x, y) => {
        if (steps === 0) return;
        if (dragRoute(term.modes.mouseTrackingMode, term.buffer.active.type) === 'tmux') {
            if (canScroll === null) return;
            if (!canScroll) {
                if (!viewMode && stream !== null && note.hidden) say('Scrolling back here needs Lem Engine v0.1.4 or newer: run the Lem installer again on this machine, then reopen this terminal.');
                return;
            }
            tmuxLines += steps;
            flushTmux();
            return;
        }
        // xterm's own scrollback, a line a step. (xterm 6's viewport scrolls
        // a wheel line by its own sensitivity, several rows, so a step is
        // not a wheel event there.)
        if (term.modes.mouseTrackingMode === 'none') {
            term.scrollLines(-steps);
            return;
        }
        // xterm's wheel handling, at the finger: a report in the program's
        // encoding at that cell, one line each, so one report per row. At
        // the screen, from which it reaches xterm's listener on its element.
        const screen = term.element.querySelector('.xterm-screen') ?? term.element;
        for (let i = 0; i < Math.abs(steps); i++) {
            screen.dispatchEvent(new WheelEvent('wheel', {
                deltaY: steps > 0 ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE,
                clientX: x, clientY: y, bubbles: true, cancelable: true,
            }));
        }
    };
    let glide = 0;       // momentum's animation frame
    const stopGlide = () => {
        cancelAnimationFrame(glide);
        glide = 0;
    };
    // Typed input while tmux shows its history: the live screen first.
    // (A wheel report from a step above is input too, but then nothing was
    // sent to tmux, and the glide goes on.)
    function live() {
        if (scrolledBack === 0 && tmuxLines === 0) return;
        clearTimeout(scrollWait);
        scrollWait = 0;
        tmuxLines = 0;
        scrolledBack = 0;
        stopGlide();
        send(TAG_SCROLL, scrollPayload(0));
    }
    let carry = 0;       // travel not yet a whole row
    const rowHeight = () => {
        const screen = term.element?.querySelector('.xterm-screen');
        return screen && term.rows > 0 ? screen.clientHeight / term.rows : 0;
    };
    const travel = (dy, x, y) => {
        const r = dragSteps(carry, dy, rowHeight());
        carry = r.carry;
        step(r.steps, x, y);
    };
    const startGlide = (v, x, y, to = travel) => {
        let last = performance.now();
        const frame = (now) => {
            const r = momentum(v, Math.max(0, now - last));
            last = now;
            v = r.v;
            to(r.dy, x, y);
            glide = Math.abs(v) >= MOMENTUM.min ? requestAnimationFrame(frame) : 0;
        };
        glide = requestAnimationFrame(frame);
    };

    // Touch selection (header comment). sel is its ends, [col, row] in the
    // buffer, in order, while one made by touch is shown; null otherwise.
    let sel = null;
    // What the selection read when made (selText): Copy copies nothing if
    // the program has since drawn other text into those cells. barOn: the
    // bar is wanted (it hides while both ends are off the screen).
    let selText = '';
    let barOn = false;
    const screenBox = () => term.element.querySelector('.xterm-screen').getBoundingClientRect();
    const cellAt = (x, y) => {
        const r = screenBox();
        const col = Math.min(term.cols - 1, Math.max(0, Math.floor((x - r.left) * term.cols / r.width)));
        const row = Math.min(term.rows - 1, Math.max(0, Math.floor((y - r.top) * term.rows / r.height)));
        return [col, row + term.buffer.active.viewportY];
    };
    const wordCells = (p) => {
        const line = term.buffer.active.getLine(p[1]);
        if (line === undefined) return [p, p];
        const [a, b] = wordAt((x) => {
            const c = line.getCell(x);
            return c === undefined ? [' ', 1] : [c.getChars(), c.getWidth()];
        }, term.cols, p[0]);
        return [[a, p[1]], [b, p[1]]];
    };
    const bar = document.createElement('div');
    bar.className = 'lem-selbar';
    bar.hidden = true;
    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.textContent = 'Copy';
    // Find (header comment) with the selection's first line, where no key
    // bar is (a view) as well as where one is.
    const findSelButton = document.createElement('button');
    findSelButton.type = 'button';
    findSelButton.textContent = 'Find';
    // Paste (header comment): an editable field drawn as a button.
    const pasteField = document.createElement('textarea');
    pasteField.className = 'lem-paste';
    pasteField.rows = 1;
    pasteField.placeholder = 'Paste';
    pasteField.setAttribute('aria-label', 'Paste');
    // No suggestions, corrections or Writing Tools of the system's own: the
    // fields only take a paste (or a key, for the shell).
    const FIELD_ATTRS = { autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', writingsuggestions: 'false' };
    for (const [k, v] of Object.entries(FIELD_ATTRS)) {
        pasteField.setAttribute(k, v);
    }
    bar.append(copyButton, findSelButton, pasteField);
    const handles = [0, 1].map(() => {
        const h = document.createElement('div');
        h.className = 'lem-handle';
        h.hidden = true;
        return h;
    });
    document.body.append(bar, ...handles);
    // Touch paste (header comment): the empty field over the grid, in
    // xterm's screen, shown on a touch screen only (term.css). Out of the
    // tab order; inputmode is set as each finger lands.
    const pasteLayer = document.createElement('textarea');
    pasteLayer.className = 'lem-paste-layer';
    pasteLayer.tabIndex = -1;
    pasteLayer.inputMode = 'none';
    pasteLayer.setAttribute('aria-label', 'Paste');
    for (const [k, v] of Object.entries(FIELD_ATTRS)) {
        pasteLayer.setAttribute(k, v);
    }
    term.element.querySelector('.xterm-screen').append(pasteLayer);
    const layerShown = () => getComputedStyle(pasteLayer).display !== 'none';
    // A tap is xterm's: the field takes no focus, and the event bubbles on.
    pasteLayer.addEventListener('mousedown', (e) => e.preventDefault());
    const select = (a, b) => {
        sel = before(b, a) ? [b, a] : [a, b];
        const r = selectRange(sel[0], sel[1], term.cols);
        term.select(r.col, r.row, r.length);
        selText = term.getSelection();
    };
    // The bar is open as a menu (menu: null, or { refocus }): Paste has (or
    // had) the focus; refocus, xterm had it before, and gets it back.
    let menu = null;
    const hideSel = () => {
        sel = null;
        barOn = false;
        bar.hidden = true;
        for (const h of handles) h.hidden = true;
        const m = menu;
        menu = null;
        pasteField.value = '';
        pasteLayer.value = '';
        if (m !== null && document.activeElement === pasteField) {
            if (m.refocus) term.focus();
            else pasteField.blur();
        }
        // The system's menu on the field over the grid closes with it; the
        // keyboard as it was when the finger landed (its inputmode).
        if (document.activeElement === pasteLayer) {
            if (pasteLayer.inputMode === 'text') term.focus();
            else pasteLayer.blur();
        }
    };
    // A menu is open: a selection, the bar, or the system's on the field.
    const menuOpen = () => sel !== null || menu !== null || document.activeElement === pasteLayer;
    // The bar with Paste alone, over the cell at x, y (below it where there
    // is no room above).
    const placeBar = (x, y) => {
        copyButton.hidden = true;
        findSelButton.hidden = true;
        barOn = true;
        bar.hidden = false;
        const bw = bar.offsetWidth;
        const bh = bar.offsetHeight;
        const ch = rowHeight();
        const above = y - ch / 2 - bh - 8;
        bar.style.left = `${Math.max(4, Math.min(innerWidth - bw - 4, x - bw / 2))}px`;
        bar.style.top = `${Math.max(4, above >= 4 ? above : Math.min(y + ch / 2 + 8, innerHeight - bh - 4))}px`;
    };
    // On the long press's lift (a user gesture): the bar, and the focus on
    // Paste, with the keyboard as it was (header comment).
    const openMenu = (x, y) => {
        if (viewMode) {
            // Copy alone: a viewer has no Paste, and the field never takes
            // the focus (no keyboard).
            if (sel !== null) showSel();
            return;
        }
        if (sel !== null) showSel();
        else placeBar(x, y);
        if (bar.hidden) return;
        const refocus = menu !== null ? menu.refocus : document.activeElement === term.textarea;
        menu = { refocus };
        pasteField.inputMode = refocus ? 'text' : 'none';
        pasteField.value = '';
        pasteField.focus({ preventScroll: true });
    };
    const closeMenu = () => {
        term.clearSelection();
        hideSel();
    };
    // The handles under the selection's ends, and the bar (withBar) above it,
    // or below it where there is no room above.
    const showSel = (withBar = true) => {
        if (sel === null || !term.hasSelection()) {
            hideSel();
            return;
        }
        const r = screenBox();
        const cw = r.width / term.cols;
        const ch = r.height / term.rows;
        const top = term.buffer.active.viewportY;
        const [s, e] = sel;
        const place = (h, x, row) => {
            h.hidden = row < top || row >= top + term.rows;
            h.style.left = `${x}px`;
            h.style.top = `${r.top + (row - top + 1) * ch}px`;
        };
        place(handles[0], r.left + s[0] * cw, s[1]);
        place(handles[1], r.left + (e[0] + 1) * cw, e[1]);
        const shown = selectionButtons({ find: searcher !== null });
        copyButton.hidden = !shown.copy;
        findSelButton.hidden = !shown.find;
        barOn = withBar;
        bar.hidden = !withBar || (handles[0].hidden && handles[1].hidden);
        if (bar.hidden) return;
        const bw = bar.offsetWidth;
        const bh = bar.offsetHeight;
        const above = r.top + (s[1] - top) * ch - bh - 8;
        const below = r.top + (e[1] - top + 1) * ch + 32;   // under the handles
        const mid = r.left + (s[1] === e[1] ? (s[0] + e[0] + 1) / 2 : term.cols / 2) * cw;
        bar.style.left = `${Math.max(4, Math.min(innerWidth - bw - 4, mid - bw / 2))}px`;
        bar.style.top = `${Math.max(4, above >= 4 ? above : Math.min(below, innerHeight - bh - 4))}px`;
    };
    term.onSelectionChange(() => {
        if (sel !== null && !term.hasSelection()) hideSel();
    });
    term.onScroll(() => {
        if (sel !== null) showSel(barOn);
    });
    term.onResize(() => {
        if (sel === null) return;
        term.clearSelection();
        hideSel();
    });
    // Copy takes no focus (the keyboard stays as it was) and is a tap.
    bar.addEventListener('mousedown', (e) => {
        if (e.target !== pasteField) e.preventDefault();
    });
    copyButton.addEventListener('click', () => {
        if (term.getSelection() !== selText) say('The text there changed: select it again');
        else if (copySelection()) say('Copied');
        closeMenu();
    });
    findSelButton.addEventListener('click', () => {
        const text = term.getSelection().split('\n')[0].trim().slice(0, 200);
        closeMenu();
        findOpen(text);
    });
    // Paste's paste event: the sink (pasteIn; the field over the grid is in
    // el, whose listener takes it), and the menu closes. The close is on
    // window, ahead of the stale guard on document, which may stop the
    // event there.
    window.addEventListener('paste', (e) => {
        if (e.target === pasteField || e.target === pasteLayer) closeMenu();
    }, true);
    pasteField.addEventListener('paste', pasteIn);
    // Keys in either field: a paste key pastes there (the browser's); a copy
    // key copies the selection; Escape closes the menu; anything else closes
    // it and goes to the shell as it would from xterm (the sink's guards
    // included: term.input is xterm's onData).
    for (const field of [pasteField, pasteLayer]) field.addEventListener('keydown', (e) => {
        if (e.isComposing || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;
        // An IME's key (Android's keyboards send 229, Unidentified): its text
        // comes after, as an insert or a composition's end (below), and the
        // field keeps the focus until then, or the first character is lost.
        if (e.keyCode === 229 || e.key === 'Unidentified') return;
        const k = clipboardKey(e, { mac, selection: sel !== null && term.hasSelection() });
        if (k === 'copy') {
            e.preventDefault();
            if (sel !== null && term.getSelection() === selText) copySelection();
            closeMenu();
            return;
        }
        if (k === 'paste' || e.metaKey || (e.shiftKey && e.key === 'Insert')) return;
        // The key bar's armed ctrl or alt on a key (Enter, an arrow): sent
        // as xterm's own modified key, as at xterm's input. A character
        // takes it in onData (keybar.typed), after term.input below.
        if (e.key !== 'Escape' && keybar.key(e)) {
            closeMenu();
            term.focus();
            return;
        }
        e.preventDefault();
        const bytes = e.key === 'Escape' ? null : viewKeyBytes(e, term.modes.applicationCursorKeysMode, mac);
        closeMenu();
        if (bytes === null) return;
        term.focus();
        term.input(bytes);
    });
    // Text that is a paste in all but name: a field's insert of more than
    // one character or of a control (insertAsPaste: AutoFill, Scan Text,
    // Writing Tools, a keyboard's suggestion), or an IME's commit. As a
    // paste: nothing in a view, nothing while the history view is stale (it
    // goes live, as the stale guard on document does for a paste event),
    // else ESC removed and bracketed when the program asked, never typed.
    const pasteText = (text) => {
        if (viewMode) return;
        if (swallowing() || (hist?.state === 'open' && stale())) {
            closeHistory(false);
            return;
        }
        term.paste(cleanPaste(text));
    };
    // Text from a field, after its menu closes: one character as typed, the
    // rest as a paste.
    const fieldText = (text) => {
        closeMenu();
        if (typeof text !== 'string' || text === '') return;
        if (insertAsPaste(text)) {
            pasteText(text);
            return;
        }
        term.focus();
        term.input(text);
    };
    // Text a phone keyboard puts in without a key: to the shell the same
    // way; nothing ever stays in the field (a paste that is not text, too).
    // A composition is left to run, and its end (below) carries its text.
    for (const field of [pasteField, pasteLayer]) field.addEventListener('beforeinput', (e) => {
        if (e.isComposing || e.inputType === 'insertCompositionText') return;
        if (e.cancelable) e.preventDefault();
        if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') return;
        const t = e.inputType;
        if (t === 'insertText' || t === 'insertReplacementText') {
            fieldText(e.data ?? e.dataTransfer?.getData('text/plain'));
            return;
        }
        const bytes = t === 'insertLineBreak' || t === 'insertParagraph' ? '\r'
            : t === 'deleteContentBackward' ? '\x7f' : null;
        closeMenu();
        if (bytes === null) return;
        term.focus();
        term.input(bytes);
    });
    for (const field of [pasteField, pasteLayer]) {
        field.addEventListener('compositionend', (e) => {
            field.value = '';
            fieldText(e.data);
        });
        field.addEventListener('input', (e) => {
            if (!e.isComposing) field.value = '';
        });
    }
    // A handle moves its end; the other end stays where it was.
    handles.forEach((h, i) => {
        let fixed = null;
        h.addEventListener('touchstart', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (sel === null) return;
            fixed = sel[1 - i];
            barOn = false;
            bar.hidden = true;
        }, { passive: false });
        h.addEventListener('touchmove', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (sel === null || fixed === null) return;
            // The handle hangs under its cell, so the finger is a row low.
            const t = e.touches[0];
            select(fixed, cellAt(t.clientX, t.clientY - rowHeight()));
            showSel(false);
        }, { passive: false });
        const end = (e) => {
            e.preventDefault();
            fixed = null;
            showSel();
        };
        h.addEventListener('touchend', end);
        h.addEventListener('touchcancel', end);
    });
    // A long press: the word under the finger, extended as it moves on; on
    // a blank cell nothing: the platform's own long press on the field over
    // the grid (native), else the bar with Paste alone once lifted (menu);
    // in a view, which pastes nothing, nothing at all (blank).
    const startSelect = (g) => {
        clearTimeout(g.timer);
        stopGlide();
        const p = cellAt(g.x0, g.y0);
        const c = term.buffer.active.getLine(p[1])?.getCell(p[0]);
        if (c === undefined || (c.getWidth() !== 0 && c.getChars().trim() === '')) {
            g.kind = viewMode ? 'blank' : layerShown() ? 'native' : 'menu';
            if (sel !== null) {
                term.clearSelection();
                hideSel();
            }
            return;
        }
        // Text: the selection's, so the platform's long press finds no field
        // (shown again as the finger lifts).
        pasteLayer.style.visibility = 'hidden';
        g.kind = 'select';
        g.word = wordCells(p);
        select(g.word[0], g.word[1]);
        showSel(false);
    };

    // The history view (header comment). hv scrolls natively over the
    // terminal: a column-reverse flex box, so it starts at its bottom and a
    // page put in above what is shown moves nothing. hist: null (closed), or
    // the view's state: opening (the open asked, the travel so far in
    // pending) or open (snap, total and from: the snapshot and how much of
    // it is shown; asked: a request in flight; over: travel past the
    // bottom). canHistory: the engine said so in its SYN reply.
    // histSkipUntil: for a moment after the engine answered that the pane
    // has no history (a full-screen program) or none now, drags and wheels
    // go the old way (tag 5, xterm) without asking again.
    let canHistory = false;
    let hist = null;
    // The view was clicked or tapped since it opened (it then has the
    // keys: the frame's body has the focus).
    let histClicked = false;
    let histSkipUntil = 0;
    const HIST_PAGE = 500;
    const hv = document.createElement('div');
    hv.className = 'lem-history';
    hv.hidden = true;
    hv.setAttribute('role', 'region');
    hv.setAttribute('aria-label', 'Terminal history');
    const hvLines = document.createElement('div');
    hvLines.className = 'lem-history-lines';
    const hvEdge = document.createElement('div');
    hvEdge.className = 'lem-history-edge';
    hvLines.append(hvEdge);
    hv.append(hvLines);
    const liveButton = document.createElement('button');
    liveButton.type = 'button';
    liveButton.className = 'lem-live';
    liveButton.textContent = 'Live';
    liveButton.hidden = true;
    document.body.append(hv, liveButton);
    const useHistory = () => canHistory && stream !== null && performance.now() >= histSkipUntil;
    const histSend = (op, snap, from, lines) => send(TAG_HISTORY, historyRequest(op, snap, from, lines).subarray(1));
    // The view's box and type are the grid's, so its last rows are the
    // screen's, cell for cell, and nothing moves as it opens.
    const layoutHistory = () => {
        const r = screenBox();
        Object.assign(hv.style, {
            left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`,
            fontFamily: term.options.fontFamily, fontSize: `${term.options.fontSize}px`, lineHeight: `${rowHeight()}px`,
        });
        hv.style.setProperty('--lem-row', `${rowHeight()}px`);
        hv.style.setProperty('--lem-cell', `${term.cols > 0 ? r.width / term.cols : 0}px`);
    };
    // A page's lines as elements: text only (textContent), styled by SGR.
    const decoder = new TextDecoder();
    const renderLines = (text) => {
        const frag = document.createDocumentFragment();
        for (const runs of historyLines(decoder.decode(text))) {
            const line = document.createElement('div');
            line.className = 'lem-hl';
            for (const r of runs) {
                const css = sgrStyle(r.sgr);
                const plain = Object.keys(css).length === 0;
                const put = (t, wide) => {
                    if (plain && !wide) {
                        line.append(t);
                        return;
                    }
                    const e = document.createElement('span');
                    Object.assign(e.style, css);
                    if (wide) e.className = 'lem-w';
                    e.textContent = t;
                    line.append(e);
                };
                let narrow = '';
                for (const ch of r.text) {
                    if (!wideChar(ch.codePointAt(0))) {
                        narrow += ch;
                        continue;
                    }
                    if (narrow !== '') put(narrow, false);
                    narrow = '';
                    put(ch, true);
                }
                if (narrow !== '') put(narrow, false);
            }
            frag.append(line);
        }
        return frag;
    };
    const edgeText = () => {
        hvEdge.textContent = hist.gone ? 'Older lines are no longer held here: go live, then scroll back again'
            : hist.from < hist.total ? 'Loading…'
                : hist.cut ? 'Start of the history kept here' : 'Start of history';
    };
    // Whether the view shows its last line (sign-free: column-reverse
    // scrollTop runs negative in some engines).
    const atBottom = () => hvLines.getBoundingClientRect().bottom <= hv.getBoundingClientRect().bottom + 1;
    // The next page, asked while three screens of what is shown remain
    // above: a page is 500 lines, so a scroll never meets the edge while
    // history remains, and no scroll step waits for the network.
    const aheadCheck = () => {
        if (hist === null || hist.state !== 'open' || hist.asked || hist.gone || hist.from >= hist.total) return;
        const above = hv.getBoundingClientRect().top - hvEdge.getBoundingClientRect().bottom;
        if (above > 3 * hv.clientHeight) return;
        hist.asked = true;
        histSend(HISTORY.page, hist.snap, hist.from, HIST_PAGE);
    };
    hv.addEventListener('scroll', aheadCheck, { passive: true });
    // Opens sent and not answered yet. The engine answers every open once
    // (one it cannot queue at once, unavailable, which may come before the
    // answers to opens queued ahead of it), and its snapshot is the last
    // capture it answered: so the last answer to arrive is the open now,
    // and the ones before it are dropped, whatever their order. The count
    // is never reset, so a late answer is never taken for a newer open's.
    let histOpens = 0;
    let histWait = 0;
    hv.addEventListener('pointerdown', () => { histClicked = true; });
    const openHistory = (pending) => {
        if (menuOpen()) closeMenu();
        histClicked = false;
        const h = { state: 'opening', snap: 0, total: 0, from: 0, asked: true, pending, over: 0, cut: false, gone: false, newer: false, find: false };
        hist = h;
        histOpens++;
        histSend(HISTORY.open, 0, 0, Math.min(HISTORY.maxPage, Math.max(100, 3 * term.rows)));
        clearTimeout(histWait);
        // No answer (an engine that lost it): scroll the old way, not wait
        // for a key.
        histWait = setTimeout(() => {
            if (hist === h && h.state === 'opening') historyFallback();
        }, HISTORY.openWait);
    };
    // findBack: find, if the view closed it as it opened, comes back (the
    // view went: back down, Live, output at its bottom, the stream gone);
    // false when the user goes on to the shell (a key, a paste, typing),
    // whose input it would take. True if find came back.
    function closeHistory(findBack = true) {
        histClicked = false;
        if (hist === null) return false;
        const back = findBack && hist.find === true;
        if (hist.snap !== 0) histSend(HISTORY.close, hist.snap, 0, 0);
        hist = null;
        clearTimeout(histWait);
        stopGlide();
        if (viewSelection() !== null) getSelection().removeAllRanges();
        hv.hidden = true;
        liveButton.hidden = true;
        liveButton.classList.remove('lem-new');
        liveButton.removeAttribute('aria-label');
        hvLines.replaceChildren(hvEdge);
        // Find, closed as the view opened: back, its query and the focus in
        // its field.
        if (back) findOpen();
        return back;
    }
    // No history to show (a full-screen program, or none now): the travel so
    // far, and the drag's rest, go as before (tag 5).
    const historyFallback = () => {
        const p = hist.pending;
        hist = null;
        clearTimeout(histWait);
        histSkipUntil = performance.now() + 1000;
        if (p > 0) travel(p, 0, 0);
    };
    function onHistory(a) {
        const older = a.op === HISTORY.open && --histOpens > 0;
        if (histOpens < 0) histOpens = 0;
        if (hist === null) {
            // Closed while the open was in flight: the engine drops it.
            if (a.op === HISTORY.open && a.snap !== 0) histSend(HISTORY.close, a.snap, 0, 0);
            return;
        }
        if (older) return; // the next open replaces it
        hist.asked = false;
        if (a.op === HISTORY.open) {
            if (hist.state !== 'opening') return;
            if (a.flags & (HISTORY.alt | HISTORY.unavailable)) {
                historyFallback();
                return;
            }
            Object.assign(hist, { state: 'open', snap: a.snap, total: a.total, from: a.count, cut: (a.flags & HISTORY.cut) !== 0 });
            // Find and the history view are never up together (findOpen):
            // find goes now the view is here (not when it is asked for:
            // refused, find stays), and comes back as the view closes.
            if (!findBar.hidden) {
                hist.find = true;
                findShut(false);
            }
            hvLines.replaceChildren(hvEdge, renderLines(a.text));
            layoutHistory();
            hv.hidden = false;
            liveButton.hidden = false;
            hv.scrollTop = 0;
            // The travel made while the page came: the text catches up
            // with the finger (or the wheel).
            hv.scrollTop -= hist.pending;
            hist.pending = 0;
            edgeText();
            aheadCheck();
            if (hist.newer) newOutput();
            return;
        }
        if (hist.state !== 'open') return;
        if (a.flags & HISTORY.gone) {
            hist.gone = true;
        } else if (a.snap === hist.snap && a.from === hist.from) {
            hvEdge.after(renderLines(a.text));
            hist.from += a.count;
        }
        edgeText();
        aheadCheck();
    }
    // Output while the view is open goes on below it, into the live screen.
    // At the view's bottom (and nothing selected) the view looks just like
    // the screen it no longer is, so it goes live. Above, the view stays put,
    // Live says there is more, and the next key only goes live (stale()):
    // it is not sent to a screen the owner has not seen. Output while the
    // open is in flight may be newer than the snapshot: the same, once open.
    const stale = () => liveButton.classList.contains('lem-new');
    // The key that only went live may start more input that reaches xterm
    // without a keydown of its own: an IME's commit, a phone keyboard's
    // word. That is dropped too, until the key is up (a second at most), or
    // until a composition it began has ended.
    let swallowUntil = 0;
    let swallowComp = false;
    const swallowing = () => swallowComp || performance.now() < swallowUntil;
    const newOutput = () => {
        if (hist?.state === 'opening') hist.newer = true;
        if (hist?.state !== 'open' || stale()) return;
        if (atBottom() && viewSelection() === null) {
            closeHistory();
            return;
        }
        liveButton.classList.add('lem-new');
        liveButton.setAttribute('aria-label', 'Live: new output');
    };
    // One finger's (or a glide's) travel at a shell prompt, dy > 0 back into
    // the history: it opens the view, then scrolls it; past the bottom by a
    // finger's 72 px, it closes.
    const histTravel = (dy, finger, x, y) => {
        if (hist === null) {
            if (!useHistory()) {
                if (canHistory) histSkipUntil = performance.now() + 1000;
                travel(dy, x, y);
            } else if (dy > 0) {
                openHistory(dy);
            }
            return;
        }
        if (hist.state === 'opening') {
            hist.pending = Math.max(0, hist.pending + dy);
            return;
        }
        if (dy < 0 && atBottom()) {
            if (!finger) {
                stopGlide();
                return;
            }
            hist.over -= dy;
            if (hist.over > 72) closeHistory();
            return;
        }
        hist.over = 0;
        hv.scrollTop -= dy;
    };
    // Touch on the view itself scrolls it natively (momentum, the platform's
    // own); a pull up past its bottom closes it.
    let hvTouch = null;
    hv.addEventListener('touchstart', (e) => {
        stopGlide();
        hvTouch = e.touches.length === 1 && atBottom() ? e.touches[0].clientY : null;
    }, { passive: true });
    hv.addEventListener('touchmove', (e) => {
        if (hvTouch === null) return;
        if (!atBottom()) hvTouch = null;
        else if (hvTouch - e.touches[0].clientY > 72) {
            hvTouch = null;
            closeHistory();
        }
    }, { passive: true });
    // Wheel pixels (a line is a row, a page the view).
    const wheelPx = (e) => e.deltaY * (e.deltaMode === 1 ? rowHeight() : e.deltaMode === 2 ? el.clientHeight : 1);
    let wheelOver = 0;
    let wheelAt = 0;
    // The rest of the wheel that closed the view is its own: xterm would
    // send it on as cursor keys (Down, into the shell's history).
    let wheelSpentUntil = 0;
    hv.addEventListener('wheel', (e) => {
        if (e.deltaY <= 0 || !atBottom()) {
            wheelOver = 0;
            return;
        }
        const now = performance.now();
        if (now - wheelAt > 400) wheelOver = 0;
        wheelAt = now;
        wheelOver += wheelPx(e);
        if (wheelOver > 3 * rowHeight()) {
            closeHistory();
            wheelSpentUntil = now + 400;
        }
    }, { passive: true });
    // A desktop wheel at a shell prompt opens the view, as a drag does. A
    // program that tracks the mouse keeps the wheel (its reports, xterm's),
    // and so does a full-screen one (the answer says alt: cursor keys, as
    // xterm sends them, for a moment, then the view is asked for again).
    el.addEventListener('wheel', (e) => {
        if (hist === null && e.deltaY > 0 && performance.now() < wheelSpentUntil) {
            wheelSpentUntil = performance.now() + 400;
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        if (hist === null && (e.deltaY >= 0 || !useHistory()
            || dragRoute(term.modes.mouseTrackingMode, term.buffer.active.type) !== 'tmux')) {
            if (hist === null && canHistory && performance.now() < histSkipUntil) histSkipUntil = performance.now() + 1000;
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        histTravel(-wheelPx(e), false, e.clientX, e.clientY);
    }, { capture: true, passive: false });
    liveButton.addEventListener('mousedown', (e) => e.preventDefault());
    liveButton.addEventListener('click', () => {
        if (!closeHistory() && !coarse()) term.focus();
    });
    // The view's selection, when there is one: what a copy copies while it
    // is open (native selection: mouse, keyboard, a long press).
    function viewSelection() {
        const sel = getSelection();
        if (sel === null || sel.isCollapsed || !hv.contains(sel.anchorNode) || !hv.contains(sel.focusNode)) return null;
        return sel.toString();
    }
    // Keys while the view has the focus (a click in it took it from xterm):
    // a copy key copies its selection; anything typed goes live, to the shell.
    document.addEventListener('keydown', (e) => {
        if (hist === null || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;
        // Find's field keeps its keys; and a key at nobody (the frame's
        // body, the view not clicked: find closed under it as the view
        // opened) is nobody's.
        if (findBar.contains(e.target)) return;
        if (e.target !== term.textarea && !hv.contains(e.target) && !histClicked) return;
        const mine = e.target !== term.textarea;
        const sel = viewSelection();
        if (mine && clipboardKey(e, { mac, selection: sel !== null }) === 'copy') {
            e.preventDefault();
            if (sel !== null) copyText(sel);
            return;
        }
        // A viewer's keys type nothing: the view stays as it is, and its
        // own keys (arrows, Page Up) scroll it.
        if (viewMode) return;
        // Output came while the view was open: the key goes live, no
        // further (not to xterm either, nor as a paste).
        if (hist.state === 'open' && stale()) {
            e.preventDefault();
            e.stopImmediatePropagation();
            closeHistory(false);
            term.focus();
            swallowUntil = performance.now() + 1000;
            return;
        }
        if (!mine) return;
        const bytes = viewKeyBytes(e, term.modes.applicationCursorKeysMode, mac);
        closeHistory(false);
        term.focus();
        if (bytes === null) return;
        e.preventDefault();
        term.input(bytes);
    }, true);
    document.addEventListener('keyup', (e) => {
        if (!swallowComp && !e.isComposing && e.keyCode !== 229) swallowUntil = 0;
    }, true);
    term.textarea?.addEventListener('compositionstart', () => {
        if (performance.now() < swallowUntil) swallowComp = true;
    });
    // xterm sends a composition's text just after compositionend.
    const compositionDone = () => {
        if (swallowComp) setTimeout(() => { swallowComp = false; swallowUntil = 0; }, 50);
    };
    term.textarea?.addEventListener('compositionend', compositionDone);
    term.textarea?.addEventListener('blur', compositionDone);
    // A paste while the view is stale goes live and no further, whatever it
    // is aimed at (the view, or xterm's textarea by a menu or a phone).
    // Otherwise a paste in the view (the browser's menu, or Cmd+V) is the
    // shell's, as xterm's own (the listener on el).
    document.addEventListener('paste', (e) => {
        // Find's field takes its own paste, in a view too.
        if (findBar.contains(e.target)) return;
        if (viewMode) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        if (hist === null && !swallowing()) return;
        if (swallowing() || (hist?.state === 'open' && stale())) {
            e.preventDefault();
            e.stopImmediatePropagation();
            closeHistory(false);
            term.focus();
            return;
        }
        if (el.contains(e.target) || e.target === pasteField) return;
        // At nobody (as for keys, above): nobody's.
        if (!hv.contains(e.target) && !histClicked) return;
        e.preventDefault();
        const text = e.clipboardData?.getData('text/plain');
        closeHistory(false);
        term.focus();
        if (typeof text === 'string') term.paste(cleanPaste(text));
    }, true);
    // The sink, for what xterm sends: input while the view is stale, or
    // while the key that took it live is being swallowed, is dropped (and
    // the view goes live). xterm's own replies start with ESC (a cursor
    // report, the terminal's attributes) and still go: a program waits for
    // them, and keys that send ESC were judged at keydown.
    function swallowed(data) {
        if (data.charCodeAt(0) === 0x1b) return false;
        if (!swallowing() && !(hist?.state === 'open' && stale())) return false;
        closeHistory(false);
        return true;
    }
    term.onResize(() => {
        if (hist?.state === 'open') layoutHistory();
    });

    // The gesture: null, or pending (under the slop: a tap, or a long press
    // until LONG_PRESS), select (a long press on text), menu (one on a blank
    // cell), drag, ignore (sideways), pinch, or done (a pinch's last finger
    // still down).
    let gesture = null;
    const spread = (ts) => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
    const endPinch = () => {
        const size = term.options.fontSize;
        if (size !== gesture.s0) {
            chosen = size;
            try {
                localStorage.setItem(FONT_KEY, String(size));
            } catch (e) {
                // Storage refused: the size lasts this page.
            }
        }
        refit();
    };
    // Times are the events' own (eventTime): when the finger moved, however
    // late the page runs the event.
    // Capture, on the container: ahead of xterm's own touch handling (which
    // scrolls only its scrollback, and nothing while the mouse is tracked).
    // A touch's later events go to the node it started on even once xterm has
    // redrawn that node away (a row's text is replaced on every redraw: a
    // scroll, a selection, the cursor), and from outside the document they
    // reach no ancestor: so that node gets the listeners too, and each event
    // is handled once (seen).
    const seen = new WeakSet();
    const once = (fn) => (e) => {
        if (seen.has(e)) return;
        seen.add(e);
        fn(e);
    };
    el.addEventListener('touchstart', (e) => {
        const n = e.target;
        if (n !== el && n instanceof Node) {
            // The same listener twice on one node is one listener.
            n.addEventListener('touchmove', touchMove, { passive: false });
            n.addEventListener('touchend', touchEnd);
            n.addEventListener('touchcancel', touchEnd);
        }
        stopGlide();
        if (e.touches.length >= 2) {
            if (gesture?.kind !== 'pinch') {
                clearTimeout(gesture?.timer);
                if (menuOpen()) closeMenu();
                gesture = { kind: 'pinch', d0: spread(e.touches), s0: term.options.fontSize };
            }
            e.preventDefault();   // the page's zoom, and mouse events
            return;
        }
        if (gesture !== null) return;
        pressClickUntil = 0;
        const t = e.touches[0];
        carry = 0;
        // Should the platform's long press give the field over the grid the
        // focus, the keyboard stays as it is (header comment, Touch paste):
        // up with xterm's input focused, or the bar's Paste focused with it
        // up (inputmode text). Empty, too: the system's menu on an empty
        // field is Paste (and AutoFill), and nothing is left in it to select
        // or send.
        if (document.activeElement !== pasteLayer) {
            const a = document.activeElement;
            const up = a === term.textarea || (a === pasteField && pasteField.inputMode === 'text');
            pasteLayer.value = '';
            pasteLayer.inputMode = up ? 'text' : 'none';
        }
        const g = {
            kind: 'pending', x0: t.clientX, y0: t.clientY, y: t.clientY, samples: [[eventTime(e.timeStamp, performance.now()), t.clientY]],
            hadSel: menuOpen(), timer: 0,
        };
        g.timer = setTimeout(() => {
            if (gesture === g && g.kind === 'pending') startSelect(g);
        }, LONG_PRESS);
        gesture = g;
    }, { capture: true, passive: false });
    const touchMove = once((e) => {
        e.stopPropagation();
        if (gesture === null) return;
        if (gesture.kind === 'pinch') {
            e.preventDefault();
            if (e.touches.length < 2) return;
            const size = pinchFont(gesture.s0, gesture.d0, spread(e.touches));
            if (size !== null && size !== term.options.fontSize) term.options.fontSize = size;
            return;
        }
        const t = e.touches[0];
        if (gesture.kind === 'select') {
            e.preventDefault();
            const p = cellAt(t.clientX, t.clientY);
            const [a, b] = gesture.word;
            select(before(p, a) ? p : a, before(b, p) ? p : b);
            showSel(false);
            return;
        }
        if (gesture.kind === 'pending') {
            const axis = gestureAxis(t.clientX - gesture.x0, t.clientY - gesture.y0);
            if (axis === null) return;
            clearTimeout(gesture.timer);
            gesture.kind = axis === 'y' ? 'drag' : 'ignore';
            gesture.history = hist !== null || (useHistory()
                && dragRoute(term.modes.mouseTrackingMode, term.buffer.active.type) === 'tmux');
            // A scroll moves the text under a selection, which would then
            // name other text: it goes, and the bar with it.
            if (gesture.kind === 'drag' && menuOpen()) closeMenu();
        }
        if (gesture.kind !== 'drag') return;
        e.preventDefault();
        const dy = t.clientY - gesture.y;
        gesture.y = t.clientY;
        gesture.samples.push([eventTime(e.timeStamp, performance.now()), t.clientY]);
        if (gesture.samples.length > 32) gesture.samples.shift();
        if (gesture.history) histTravel(dy, true, t.clientX, t.clientY);
        else travel(dy, t.clientX, t.clientY);
    });
    const touchEnd = once((e) => {
        touchedAt = performance.now();
        if (e.touches.length === 0) pasteLayer.style.visibility = '';
        if (gesture === null) return;
        if (gesture.kind === 'pinch') {
            if (e.touches.length >= 2) return;
            endPinch();
            gesture = e.touches.length > 0 ? { kind: 'done' } : null;
            return;
        }
        if (e.touches.length > 0) return;
        clearTimeout(gesture.timer);
        // A long press on a blank cell that the platform took: its menu is
        // up, and nothing here opens (blankPress).
        if (gesture.kind === 'native'
            && blankPress({ layer: true, cancelled: e.type === 'touchcancel', focused: document.activeElement === pasteLayer }) === 'system') {
            // The touch end is left alone (cancelling it could cancel the
            // platform's menu); a click it may still make of the press is not
            // (pressClickUntil).
            pressClickUntil = performance.now() + 1000;
            gesture = null;
            return;
        }
        // A long press lifted (the bar; in a view, on a blank cell, nothing),
        // or the bar closed by a tap: no click follows (no keyboard, nothing
        // to xterm).
        const pressed = ['select', 'menu', 'native', 'blank'].includes(gesture.kind);
        if (pressed || (gesture.kind === 'pending' && gesture.hadSel && e.type === 'touchend')) {
            if (e.cancelable) e.preventDefault();
            if (pressed && gesture.kind !== 'blank') openMenu(gesture.x0, gesture.y0);
            else if (!pressed) closeMenu();
            gesture = null;
            return;
        }
        if (gesture.kind === 'drag' && e.type === 'touchend') {
            const t = e.changedTouches[0];
            const v = releaseVelocity(gesture.samples, eventTime(e.timeStamp, performance.now()));
            if (Math.abs(v) >= MOMENTUM.start) {
                startGlide(v, t.clientX, t.clientY, gesture.history ? (dy, x, y) => histTravel(dy, false, x, y) : travel);
            }
        }
        // A tap: a link under it asks.
        if (gesture.kind === 'pending' && e.type === 'touchend') tapLink(e.changedTouches[0].clientX, e.changedTouches[0].clientY);
        gesture = null;
    });
    // A long press the platform took may still end in a click (Chromium
    // makes a tap of a press shorter than its own long press): that click
    // is not xterm's, and does not take the focus from the field (its menu)
    // or raise the keyboard. For a moment, or until the next touch.
    let pressClickUntil = 0;
    for (const type of ['mousedown', 'mouseup', 'click']) {
        el.addEventListener(type, (e) => {
            if (performance.now() >= pressClickUntil) return;
            e.preventDefault();
            e.stopPropagation();
        }, { capture: true });
    }
    el.addEventListener('touchmove', touchMove, { capture: true, passive: false });
    el.addEventListener('touchend', touchEnd, { capture: true });
    el.addEventListener('touchcancel', touchEnd, { capture: true });
    // A long press's own contextmenu (Android's): on text, the bar, not the
    // browser's menu; on a blank cell over the field, the platform's own (its
    // Paste). Never xterm's right-click handling.
    el.addEventListener('contextmenu', (e) => {
        if (gesture === null || !['pending', 'select', 'menu', 'native', 'blank'].includes(gesture.kind)) return;
        if (gesture.kind === 'pending') startSelect(gesture);
        if (gesture.kind !== 'native') e.preventDefault();
        e.stopPropagation();
    }, { capture: true });
    // Safari's own pinch events: the page's zoom, cancelled.
    for (const type of ['gesturestart', 'gesturechange']) el.addEventListener(type, (e) => e.preventDefault());

    let pending = 0;
    new ResizeObserver(() => {
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(refit);
        // Hidden (0 by 0) or shown again: the renderer may change. Not in
        // the animation frame, which a hidden frame may not get.
        pickRenderer();
    }).observe(el);
    pickRenderer();
    document.fonts?.ready.then(() => {
        autoWidth = -1;   // the cell may have changed: measure again
        refit();
    });
    el.addEventListener('click', () => term.focus());
    // The frame's window takes the keys (the dashboard's give, ADR-0015 §6;
    // a pane going full screen or coming back): they go to the grid, not to
    // the body. While find is open the keys go to its field.
    window.addEventListener('focus', () => {
        if (findBar.hidden) term.focus();
        else if (document.activeElement !== findInput) findInput.focus();
    });

    // The grid takes the keys this frame was given (gridFocuser).
    const focusGrid = gridFocuser({
        focusGrid: () => term.focus(),
        hasFocus: () => document.hasFocus(),
        idle: () => document.activeElement === document.body,
        findOpen: () => !findBar.hidden,
        now: () => performance.now(),
        setTimeout: (fn, ms, ...a) => setTimeout(fn, ms, ...a),
        clearTimeout: (t) => clearTimeout(t),
    });
    // The keys this frame has: to find's field while find is open, else to
    // the grid.
    function keysIn() {
        if (findBar.hidden) focusGrid();
        else findInput.focus();
    }

    // KeyGate's word to the dashboard (the keys message), once init came.
    tellKeys = (has) => frame.post({ v: 1, t: 'keys', has });
    tellFocusOut = () => frame.post({ v: 1, t: 'focus_out' });

    // view_size and stream_end, built by their own functions (numbers and
    // an enum), go to the dashboard only from a view.
    const postView = (m) => {
        if (viewMode && m !== null) frame.post(m);
    };
    // The owner's size from tag 7 (the security review's L1, L2), applied
    // as xterm reaches it in the output (term.write's callback), so the
    // redraw after it is drawn at it. A tag 7 with a later one already
    // received behind it is skipped (a flood arriving at once costs one
    // resize). A tag 7 that arrives within VIEW_SIZE_GAP of the last is
    // held, and the stream's frames after it too, until the gap is up; then
    // they go on in order, together, so a flood costs one resize per gap
    // and the redraw after the last size is still drawn at it. A size
    // applies only to the stream it came on, in a view, so one parsed after
    // that stream ended (behind a backlog) never resizes the next
    // connection's grid (a control connection would send that size on).
    // The same size again changes nothing and says nothing. At most
    // VIEW_SIZE_HELD_MAX frames are held (SizeHold).
    let sizeSeq = 0; // tag 7s passed to xterm
    const isSize = (f) => {
        const b = new Uint8Array(f.payload);
        return b.byteLength > 0 && b[0] === TAG_SIZE;
    };
    // Held frames go on only while their stream is the open one.
    const sizeHold = new SizeHold((g) => {
        if (stream === null || g.streamId !== stream.id) return false;
        streamData(g);
        return true;
    });
    const dropSize = () => sizeHold.drop();
    const applySize = (s, z, n) => {
        if (!viewMode || stream !== s || n !== sizeSeq) return;
        if (viewSize !== null && viewSize.cols === z.cols && viewSize.rows === z.rows) return;
        viewSize = z;
        layoutView();
        postView(viewSizeMessage(s.cid, z));
    };
    // A DAT (or FIN) of the open stream, in order (onStreamFrame, through
    // sizeHold, which may hold it behind a tag 7 for a while).
    const streamData = (f) => {
        const view = new Uint8Array(f.payload);
        const credit = outputCredit(view);
        const swsp = stream.swsp;
        if (!credit.onParse) swsp.onConsumed(f.streamId, credit.bytes);
        if (view.byteLength > 1 && (view[0] === TAG_STDOUT || view[0] === TAG_STDERR)) {
            // Granted back once parsed (a stream ended meanwhile has no
            // credit left to grant: onConsumed ignores it).
            const n = view.byteLength - 1;
            outputCame(n);
            term.write(view.subarray(1), () => {
                out.parsed += n;
                swsp.onConsumed(f.streamId, credit.bytes);
            });
            if (scrollWait !== 0) scrollAnswered();
            if (hist !== null) newOutput();
        }
        if (view.byteLength > 0 && view[0] === TAG_HISTORY) {
            const a = historyAnswer(view);
            if (a !== null) onHistory(a);
        }
        // The owner's window changed size: the grid follows once the
        // output before it is drawn (xterm parses writes in order,
        // and the redraw at the new size comes after), and nothing
        // goes back.
        const z = viewMode && view.byteLength > 0 && view[0] === TAG_SIZE ? sizeMessage(view) : null;
        if (z !== null) {
            const s = stream;
            const n = ++sizeSeq;
            sizeHold.sized();
            term.write(new Uint8Array(0), () => applySize(s, z, n));
        }
        if (f.flags & FLAG_FIN) {
            closeHistory();
            stream.swsp.dropCredit(f.streamId);
            if (viewMode) postView(streamEndMessage(stream.cid, stream.opened));
            stream = null;
            term.write('\r\n[session ended]\r\n');
        }
    };
    // This connection's mode, before its stream opens (header comment). A
    // later connection may be offered the other mode (the dashboard's, by
    // its permit), so each undoes the other.
    const setView = (on) => {
        const was = viewMode;
        viewMode = on;
        viewSize = null;
        dropSize();
        hideLink();
        // A view keeps less of its own scrollback: each resize reflows it.
        term.options.scrollback = on ? 1000 : 5000;
        const p = pausedCopy({ allow: dCopyAllowed, off: dCopyOff }, copyPaused);
        copyAllowed = on ? false : p.allow;
        copyOff = on ? true : p.off;
        copyPending = null;
        askAt = null;
        term.options.disableStdin = on;
        term.options.cursorBlink = !on;
        if (term.textarea) {
            term.textarea.readOnly = on;
            if (on) term.textarea.setAttribute('inputmode', 'none');
            else term.textarea.removeAttribute('inputmode');
        }
        pasteField.hidden = on;
        // No field over the grid in a view, so a long press there opens no
        // system menu with a Paste (and no paste lands in it); it comes back
        // with control.
        if (on && document.activeElement === pasteLayer) pasteLayer.blur();
        pasteLayer.hidden = on;
        document.body.classList.toggle('lem-view', on);
        // No key bar in a view; back from one, it may show again.
        keybar.update();
        if (!on) term.element.style.transform = '';
        if (was && !on) {
            // Back from a view: the usual font (a pinched size, else the
            // desktop's, else refit's automatic one), not the fitted one.
            term.options.fontSize = chosen ?? FONT.desktop;
            autoWidth = -1;
        }
        refit();
    };
    const frame = new ResourceFrame({
        kind: 'terminal',
        win: window,
        rtc: { RTCPeerConnection },
        config: { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, build: BUILD, ownTab: OWN_TAB },
        hooks: {
            // From the dashboard, whose word it is: a wrong one only chooses
            // between sending scrolls the engine may drop and showing a note.
            onInit(init) {
                byVersion = typeof init.scroll === 'boolean' ? init.scroll : undefined;
                dCopyAllowed = init.copy === true;
                dCopyOff = init.copy_off === true;
                copyPaused = false;
                copyAllowed = dCopyAllowed;
                copyOff = dCopyOff;
            },
            // The dashboard's decision for this machine. After Allow (a click
            // in the dashboard, which then hands this frame the focus) the
            // write that asked goes on, if it is recent and no other write
            // came after it; Not now and Ask drop it.
            onCopy(m) {
                // From the tab shell, only lower, or answer this frame's own
                // question (ADR-0014 §9, tabCopy).
                const d = frame.viaTab ? tabCopy({ allow: dCopyAllowed, off: dCopyOff }, m, askAnswered(askAt, performance.now()))
                    : { allow: m.allow === true, off: m.off === true };
                askAt = null;
                dCopyAllowed = d.allow;
                dCopyOff = d.off;
                // The mode is decided above as before; the pause only
                // narrows it (pausedCopy).
                copyPaused = m.paused === true;
                if (copyPaused || !d.allow) dropWrite();
                if (viewMode) return;
                const now = pausedCopy(d, copyPaused);
                copyAllowed = now.allow;
                // Off takes effect at the next attachment (a reconnect):
                // the engine reads the SYN once.
                copyOff = now.off;
                const p = copyPending;
                copyPending = null;
                if (copyAllowed && p !== null && !p.stale && document.hasFocus() && performance.now() - p.at <= PROGRAM_COPY.offerFor) {
                    programWrite(p.text);
                }
            },
            // D gives this frame the keys (ADR-0015 §6): the frame takes
            // them itself. D's own iframe.focus() leaves them where a sibling
            // frame can take them with no change D can read (Chromium,
            // WebKit: measured).
            onFocus() {
                gate.give();
                window.focus();
                keysIn();
            },
            onSession(session) {
                setView(sessionMode(session) === 'view');
                const swsp = session.swsp;
                const id = swsp.newStreamId();
                // cid: the connection's, from D's own offer (never the
                // engine's); opened: the SYN reply came.
                stream = { id, swsp, cid: session.cid, opened: false };
                canScroll = null;
                closeHistory();
                canHistory = false;
                histSkipUntil = 0;
                clearTimeout(scrollWait);
                scrollWait = 0;
                cancelAnimationFrame(frameGate);
                frameGate = 0;
                tmuxLines = 0;
                scrolledBack = 0;
                swsp.openCredit(id);
                swsp.send(id, FLAG_SYN, JSON.stringify({
                    type: 'terminal', resource: frame.resourceId, mode: viewMode ? 'view' : 'control',
                    cols: term.cols, rows: term.rows,
                    // A view has copyOff set (setView): it declines copies.
                    ...synCopyMember(copyAllowed, copyOff),
                }));
                term.reset();
                gate.session();
                // A new attachment: the latest title and state once more.
                resendStatus();
                // Only where the keys already are: a frame gets them by D's
                // give alone (ADR-0015 §6). A reconnect while the keys were on
                // a dashboard button took them from it, and the focus guard
                // took them back with a note no one caused. Not from find's
                // field while it is open (keysIn).
                if (document.hasFocus()) keysIn();
            },
            onStreamFrame(f) {
                if (stream === null || f.streamId !== stream.id) return;
                // Counted now, granted back as taken (outputCredit): output
                // once xterm has parsed it (streamData), the rest at once.
                stream.swsp.onArrived(f, false);
                if (f.flags & FLAG_SYN) {
                    stream.opened = true;
                    canScroll = viewMode ? false : touchScroll(synScroll(f.payload), byVersion);
                    canHistory = synHistory(f.payload, viewMode);
                    // The dashboard shows the machine's setting once an
                    // engine says it carries copies. It grants nothing; a
                    // viewer takes no copies.
                    if (!viewMode && synCopy(f.payload)) frame.post({ v: 1, t: 'copy_supported' });
                    if (viewMode) {
                        const z = synSize(f.payload);
                        if (z !== null) {
                            viewSize = z;
                            layoutView();
                            postView(viewSizeMessage(stream.cid, z));
                        }
                    }
                    return;
                }
                sizeHold.take(f, viewMode && isSize(f));
            },
            // why (the engine's words) goes nowhere: the dashboard is told
            // refused or ended, by whether the SYN reply came.
            onStreamReset(id) {
                if (stream !== null && id === stream.id) {
                    dropSize();
                    closeHistory();
                    if (viewMode) postView(streamEndMessage(stream.cid, stream.opened));
                    stream = null;
                    term.write('\r\n[session ended]\r\n');
                }
            },
            onSessionEnd() {
                dropSize();
                closeHistory();
                askAt = null;
                if (stream !== null) term.write('\r\n[disconnected]\r\n');
                stream = null;
            },
        },
    });
    // Status (header comment): the program's title, its bell and its OSC
    // 7501 state go to the dashboard for the tab, display only; a view sends
    // its state and bell, never a title (the dashboard shows none on a share,
    // and takes none). Nothing goes back to the program: no title report
    // (windowOptions) and no answer to an OSC 7501 query.
    // The latest of each, for a new attachment (resendStatus).
    let lastTitle = '';
    let lastStatus = 'none';
    const postTitle = (s) => {
        if (!viewMode) frame.post({ v: 1, t: 'title', s });
    };
    const postStatus = (s) => frame.post({ v: 1, t: 'status', s });
    const sendTitle = latestSender(postTitle, SIGNALS.every);
    const sendStatus = latestSender(postStatus, SIGNALS.every);
    const tellTitle = (s) => {
        lastTitle = s;
        sendTitle(s);
    };
    const tellStatus = (s) => {
        lastStatus = s;
        sendStatus(s);
    };
    // The dashboard clears a tab's title and state while its connection is
    // not open; the program is still where it was (a "Needs you" included),
    // and an OSC 7501 state is not told again, so a new attachment tells
    // the latest title and state once (no history). tmux then tells its own
    // title as it attaches.
    resendStatus = () => {
        postTitle(lastTitle);
        postStatus(lastStatus);
    };
    term.onTitleChange((t) => tellTitle(titleText(t)));
    term.parser.registerOscHandler(7501, (data) => {
        const s = programStatus(data);
        if (s !== null) tellStatus(s);
        return true;
    });
    // RIS ends every OSC 7501 record; xterm's own reset goes on (false).
    term.parser.registerEscHandler({ final: 'c' }, () => {
        tellStatus('none');
        return false;
    });
    let lastBellPost = -Infinity;
    term.onBell(() => {
        const now = performance.now();
        if (now - lastBellPost < SIGNALS.bellEvery) return;
        lastBellPost = now;
        frame.post({ v: 1, t: 'bell' });
    });
    frame.start();
}

if (typeof window !== 'undefined') main();
