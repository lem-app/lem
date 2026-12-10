# Terminal status: title, bell, program state

**Status:** proposed 2026-12-10, waiting for the owner's decision (ADR-0015 §6.7 and §10, and
ADR-0003 §5, carry the same proposal). Built as stage 1. The escape format is not Lem's: it is
OSC 7501 as published (revision 0.4). What Lem takes from it, what it drops, the frame messages and
how the dashboard shows them are Lem's proposal, open to change before anything else depends on
them.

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
- A new attachment (a reconnect) clears the title and the state; tmux tells its title again.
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

The dashboard takes all three from terminal frames only, at most 4 a second per frame for each
kind. Past that a title or state waits, and the latest waiting one is applied as soon as the rate
allows, so the tab always ends on the program's last word. A bell past it is dropped (the tab is
marked already).

- **State:** the dashboard's own word and icon (Idle, Working, Needs you, Done, Failed), never the
  program's text. Shown on shared terminals too, under the guest mark.
- **Bell:** a dot on a tab that is not being looked at (not shown, or the page hidden), cleared
  when it is. Shared terminals too.
- **Title: on the user's own machines only.** Never on a terminal shared with the user: there it
  would be text a stranger's program sets, in the guest's chrome. On the user's own machines:
  - last on the tab, after the label, the machine name and every mark of the dashboard's;
  - in a style none of those use: italic, quieter, inside the dashboard's own quotation marks,
    behind a thin rule; in `<bdi>`;
  - it takes only the room left once the label and machine name have theirs, so it is cut to
    nothing before either loses a character;
  - not part of the tab button's accessible name: the button's description says "Program title:
    …";
  - cleaned again for the chrome: invisible and format characters (Hangul fillers, joiners,
    variation selectors, tag characters, U+206A to U+206F, U+FFF9 to U+FFFB, bidi controls) are
    dropped; only letters, combining marks (at most 2 on a character), decimal digits and
    punctuation of every script, spaces and printable ASCII are kept, so no emoji, pictograph, box,
    arrow or Braille blank can pass for one of the dashboard's marks; spaces collapsed; at most 120
    bytes.
- All of it is cleared when the frame reloads, and whenever the tab's connection is not open (a
  reconnect, a view's end, a share's access ending), and nothing shows meanwhile.

A title is whatever bytes the terminal printed set it to: a shell that puts each command line in
the title shows it on the tab, secrets on that line included, while other tabs are shown and on a
shared screen.

## Notifications

Off until the user turns on **Notifications** in the Workspace; the browser's permission is asked
only in that click, and a permission granted before turns nothing on. When on, `blocked`, `done`,
`error` or a bell on a tab not looked at raises one, only while the page is hidden: title "Lem",
body "*tab label* on *machine*: Needs you" (or Done, Failed, Bell). Never a program's text; never
for a terminal shared with the user; at most one per tab every 30 s and 3 a minute.

A click on one brings the window back with the keys in the dashboard, on the named tab's button,
never in a terminal: a click or Enter there shows that tab and gives it the keys. Keys typed before
that reach no terminal.

## tmux

The engine's tmux configuration sets `set-titles on` with the pane's title (empty while it is the
host name, tmux's default), and `terminal-features xterm*:programstatus`. A pane's title is a value
in that format, never format text: tmux's own `#{}`, `#()` and `%` syntax in a title reaches the
client literally and runs nothing (tested on 3.2a, 3.3a and 3.8). tmux 3.2a to 3.8 pass the title
and the bell but drop OSC 7501; tmux 3.9 (not yet released) passes it with that feature, so until
then a program's state does not reach the tab on a real engine; the title and the bell do. When
3.9 ships, what else `programstatus` forwards (queries especially) needs a look. A tmux server
started before this configuration keeps its old one until it restarts.
