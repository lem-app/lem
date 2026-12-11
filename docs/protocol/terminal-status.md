# Terminal status: title, bell, program state

**Status:** accepted 2026-12-10 (ADR-0015 §6.7 and §10, and ADR-0003 §5, record the same rules):
a program's title on the user's own machines only, never on a terminal shared with them, and system
notifications behind the user's own switch. Built as stage 1. The escape format is not Lem's: it is
OSC 7501 as published (revision 0.4). What Lem takes from it, what it drops, the frame messages and
how the dashboard shows them are Lem's.

## What a program can send

| Sequence | What Lem does with it |
|---|---|
| `OSC 0 ; text BEL` or `OSC 2 ; text BEL` (or `ST`) | The terminal's title. tmux (`set-titles on`) passes the pane's title to the engine's client; the frame cleans it and sends `title` |
| `BEL` outside any sequence | The bell. The frame sends `bell`, at most once a second |
| `OSC 7501 ; key=value(:key=value)* ST` | Program state. The frame sends `status` for the root record only |
| `ESC c` (RIS) | Clears the state: `status` `none` |

## OSC 7501, as Lem reads it

- A report over 4096 bytes is dropped whole. Pairs are `key=value`, separated by `:`; a key is
  `[a-z]+`, at most 16 bytes; a value is `[A-Za-z0-9_.,+/=-]*`. A pair that breaks these is
  skipped, and the rest of the report is read. The last of a repeated key wins.
- `state=` one of `idle`, `working`, `blocked`, `done`, `error` sets the state; `clear` sets `none`.
  Any other value, or no `state`, changes nothing.
- A report with a non-empty `id` (a child record) is dropped: stage 1 shows one state per terminal.
- A report whose `msg`, `title`, `app` or `id` is past its cap (2732, 256, 32 and 128 bytes) is
  dropped whole. Under the caps they are dropped all the same: no program text leaves the frame.
  `kind`, progress and every other key are ignored.
- The query (`OSC 7501 ; ? ST`) is never answered, by the owner's frame or a viewer's.
- A new attachment (a reconnect) tells the latest title and state once more (the latest of each,
  never the earlier ones): the dashboard cleared both while the connection was down, and the
  program is still where it was. tmux then tells its title again as it attaches.
- xterm.js holds an OSC's payload up to its own limit (about 10 MB) before the handler sees it and
  drops anything past 4096 bytes, as it does for OSC 52.

## Frame messages (frame to dashboard)

Defined in `internal/protocol/wire/schema.json`, documented in `messages.md`.

| `t` | Fields | Rules |
|---|---|---|
| `title` | `s`: text format, at most 120 bytes; `""` is no title | Frame: whitespace collapsed, controls, bidi and invisible characters dropped, cut at 120 bytes on a character boundary, the latest at most every 300 ms |
| `bell` | none | Frame: at most 1 a second |
| `status` | `s`: `none`, `idle`, `working`, `blocked`, `done`, `error` | Frame: the latest at most every 300 ms |

## What the dashboard shows

With `LEM_PANES` off, on the terminal's tab in the tab strip. With it on there is no tab strip:
the same signals, by the same rules, are in the pane's header, and a pane that is not shown (in
another workspace, or hidden by Zoom or the fit rule) keeps its signals for when it is. A
workspace that holds a terminal needing the user (the attention dot below) has the dot on its
entry in the workspace list and "needs you" in the entry's accessible name; on a phone or under
the fit rule, a pane not shown has the dot on its chip and "needs you" in the chip's name. So a
pane not shown is not missed. Below, "tab" is either.

The dashboard takes all three from terminal frames only, at most 4 a second per frame for each
kind. Past that a title or state waits, and the latest waiting one is applied as soon as the rate
allows, so the tab always ends on the program's last word. A bell past it is dropped (the tab is
marked already).

- **State:** the dashboard's own word and icon (Idle, Working, Needs you, Done, Failed), never the
  program's text. Shown on shared terminals too, under the guest mark.
- **Bell:** a dot on a tab that is not being looked at (not shown, or the page hidden), cleared
  when it is. With `LEM_PANES` on, a pane is looked at only while the Workspaces view is on the
  page, the pane is shown and it has the keys (ADR-0015 §10): a shown pane the user is not working
  in keeps the dot until it gets the keys, and a bell while the user is on another page of the
  dashboard marks its workspace. A `blocked`, `done` or `error` state marks it the same way. Shared
  terminals too.
- A bell or a state that comes while the tab's connection is not open is dropped: no mark, no dot
  in the workspace list, no notification.
- **Title: on the user's own machines only.** Never on a terminal shared with the user: there it
  would be text a stranger's program sets, in the guest's chrome. On the user's own machines:
  - last on the tab, after the label, the machine name and every mark of the dashboard's (in a
    pane's header: after the name, the machine, the connection and the marks, before the header's
    buttons);
  - in a style none of those use: italic, quieter, inside the dashboard's own quotation marks,
    behind a thin rule; in `<bdi>`;
  - it takes only the room left once the label (the pane's name) and machine name have theirs, so
    it is cut to nothing before either loses a character;
  - not part of the tab button's (the pane name's) accessible name: the button's description says
    "Program title: …";
  - cleaned again for the chrome: invisible and format characters (Hangul fillers, joiners,
    variation selectors, tag characters, U+206A to U+206F, U+FFF9 to U+FFFB, bidi controls) are
    dropped; only letters, combining marks (at most 2 on a letter or digit, none on anything else),
    decimal digits and punctuation of every script, spaces and printable ASCII are kept, so no
    emoji, pictograph, box, arrow or Braille blank can pass for one of the dashboard's marks; no
    character like the dashboard's own frame around the title either: every quotation mark (`“ ” «
    » ‘ ’ "` and the rest of `\p{Pi}` and `\p{Pf}`, `„`, `〝`, `＂`), vertical bars and what is drawn
    as one (`|`, `¦`, `ǀ`, `ǁ`, `׀`, `।`, `॥`, `ᛁ`, `‖`, `∣`, `∥`, `⏐`, `│`, `ⵏ`, `ㅣ`, `︱`,
    `︳`, `｜`, `￨`) and enclosing marks (a circle or keycap on a letter); spaces collapsed; at
    most 120 bytes. The filter is a loop over code points, with no regex lookbehind (Safari before
    16.4 cannot parse one, and the whole dashboard would fail to load).
  - A limit: some real syllables carry three combining marks (in Indic scripts, a nukta, a vowel
    sign and a nasal), and lose the third.
- All of it is cleared when the frame reloads, and whenever the tab's connection is not open (a
  reconnect, a view's end, a share's access ending), and nothing shows meanwhile. When the same
  attachment's connection is open again, the frame tells the latest title and state once more.

A title is whatever bytes the terminal printed set it to: a shell that puts each command line in
the title shows it on the tab, secrets on that line included, while other tabs are shown and on a
shared screen.

## Notifications

Off until the user turns on **Notifications** (in the tab strip, or with `LEM_PANES` on at the
sidebar's foot beside View, or in the strip the hidden sidebar leaves); the browser's permission is
asked only in that click, and a permission granted before turns nothing on. When on, `blocked`, `done`,
`error` or a bell on a tab not looked at raises one, only while the page is hidden: title "Lem",
body "*tab label* on *machine*: Needs you" (or Done, Failed, Bell). Never a program's text; never
for a terminal shared with the user; at most one per tab every 30 s and 3 a minute.

A click on one brings the window back with the keys in the dashboard, on the named tab's button,
never in a terminal: a click or Enter there shows that tab and gives it the keys. With `LEM_PANES`
on, the button is the named pane's name in its header when that pane is shown (Enter gives it the
keys); when it is not (another workspace, Zoom, full screen), the keys are taken off whatever had
them and stay in the dashboard. The focus guard's hush applies to that Enter as to any other. The
tiling's settle is about the pointer and does not need to: the Enter is bound to the button's own
tab, not to a place on the screen. Keys typed before that reach no terminal.

## tmux

The engine sets `set-titles on` with the pane's title (empty while it is the host name, tmux's
default), and `xterm*:programstatus` in `terminal-features` (at its own index, so setting it again
adds nothing), on the running Lem tmux server before every attachment, as it rebinds the viewers'
keys (ADR-0010 §16 item 7). `units/tmux.conf` stays v0.1.3's, byte for byte: an update asks for no
terminal server restart and ends no terminal, and a server started from an older file gets the
options at the next attachment. A client reads the features as it attaches. A pane's title is a value
in that format, never format text: tmux's own `#{}`, `#()` and `%` syntax in a title runs nothing
and expands to nothing (tested on 3.2a, 3.3a and 3.8). 3.2a and 3.3a pass it to the client
literally; 3.8 does too, except that it writes `#(` as `_(`, its own guard against a job in a
title. tmux 3.2a to 3.8 pass the title
and the bell but drop OSC 7501; tmux 3.9 (not yet released) passes it with that feature, so until
then a program's state does not reach the tab on a real engine; the title and the bell do. When
3.9 ships, what else `programstatus` forwards (queries especially) needs a look.
