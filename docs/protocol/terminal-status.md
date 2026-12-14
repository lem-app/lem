# Terminal status: title, bell, program state

A program's title shows on the user's own machines only, never on a terminal shared with them,
and system notifications are behind the user's own switch. The escape format is OSC 7501 as
published (revision 0.4); what Lem takes from it, the frame messages and the dashboard's display
are Lem's.

## Titles

A title is whatever bytes the terminal printed set it to: a shell that puts each command line in
the title shows it on the tab, secrets on that line included, while other tabs are shown and on a
shared screen.

## tmux

The engine sets `set-titles on` with the pane's title (empty while it is the host name, tmux's
default), and `xterm*:programstatus` in `terminal-features` (at its own index, so setting it again
adds nothing), on the running Lem tmux server before every attachment, as it rebinds the viewers'
keys. `units/tmux.conf` does not carry these options, so they need no terminal server restart
(which ends every terminal): a server started from an older file gets them at the next
attachment. A client reads the features as it attaches. A pane's title is a value
in that format, never format text: tmux's own `#{}`, `#()` and `%` syntax in a title runs nothing
and expands to nothing (tested on 3.2a, 3.3a and 3.8). 3.2a and 3.3a pass it to the client
literally; 3.8 does too, except that it writes `#(` as `_(`, its own guard against a job in a
title. tmux 3.2a to 3.8 pass the title
and the bell but drop OSC 7501; tmux 3.9 (not yet released) passes it with that feature, so until
then a program's state does not reach the tab on a real engine; the title and the bell do. When
3.9 ships, what else `programstatus` forwards (queries especially) needs a look.

