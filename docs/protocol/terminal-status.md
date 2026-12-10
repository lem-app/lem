# Terminal status: title, bell, program state

**Status:** proposal (2026-12-10), built as stage 1 behind ADR-0015 §6.7 and §10 as amended that day.
The escape format is not Lem's: it is OSC 7501 as published (revision 0.4). What Lem takes from it,
what it drops and the frame messages are Lem's proposal, open to change before anything else
depends on them.

## What a program can send

| Sequence | What Lem does with it |
|---|---|
| `OSC 0 ; text BEL` or `OSC 2 ; text BEL` (or `ST`) | The terminal's title. tmux (`set-titles on`) passes the pane's title to the engine's client; the frame cleans it and sends `title` |
| `BEL` outside any sequence | The bell. The frame sends `bell`, at most once a second |
| `OSC 7501 ; key=value(:key=value)* ST` | Program state. The frame sends `status` for the root record only |
| `ESC c` (RIS) | Clears the state: `status` `none` |

## OSC 7501, as Lem reads it

- At most 4096 bytes. Pairs are `key=value`, separated by `:`; a key is `[a-z]+`, at most 16 bytes;
  a value is `[A-Za-z0-9_.,+/=-]*`. A report that breaks any of these is dropped whole. The last of
  a repeated key wins.
- `state=` one of `idle`, `working`, `blocked`, `done`, `error` sets the state; `clear` sets `none`.
  Any other value, or no `state`, changes nothing.
- A report with a non-empty `id` (a child record) is dropped: stage 1 shows one state per terminal.
- `msg`, `title` and `app` are checked against their caps (2732, 256 and 32 bytes; `id` 128) and
  then dropped: no program text leaves the frame. `kind`, progress and every other key are ignored.
- The query (`OSC 7501 ; ? ST`) is never answered, by the owner's frame or a viewer's.
- A new attachment (a reconnect) clears the title and the state; tmux tells its title again.

## Frame messages (frame to dashboard)

Defined in `internal/protocol/wire/schema.json`, documented in `messages.md`.

| `t` | Fields | Rules |
|---|---|---|
| `title` | `s`: text format, at most 120 bytes; `""` is no title | Frame: whitespace collapsed, controls, bidi and invisible characters dropped, cut at 120 bytes on a character boundary, the latest at most every 300 ms |
| `bell` | none | Frame: at most 1 a second |
| `status` | `s`: `none`, `idle`, `working`, `blocked`, `done`, `error` | Frame: the latest at most every 300 ms |

The dashboard takes all three from terminal frames only, at most 4 a second per frame for each
kind, and cleans the title again. It shows the title as text after the tab's own label and machine,
the state as its own word and icon (Idle, Working, Needs you, Done, Failed), and a bell as a dot on
a tab that is not being looked at (not shown, or the page hidden), cleared when it is.

## Notifications

Off until the user turns on **Notifications** in the Workspace; the browser's permission is asked
only in that click, and a permission granted before turns nothing on. When on, `blocked`, `done`,
`error` or a bell on a tab not looked at raises one, only while the page is hidden: title "Lem",
body "*tab label* on *machine*: Needs you" (or Done, Failed, Bell). Never a program's text; never
for a terminal shared with the user; at most one per tab every 30 s and 3 a minute.

## tmux

The engine's tmux configuration sets `set-titles on` with the pane's title (empty while it is the
host name, tmux's default), and `terminal-features xterm*:programstatus`. tmux 3.2a to 3.8 pass the
title and the bell but drop OSC 7501; tmux 3.9 (not yet released) passes it with that feature, so until then a program's state does not
reach the tab on a real engine; the title and the bell do. A tmux server started
before this configuration keeps its old one until it restarts.
