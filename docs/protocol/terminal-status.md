# Terminal status: title, bell, program state

The escape format is OSC 7501 as published (revision 0.4); what Lem takes from it, the frame
messages (`title`, `status` in [messages.md](messages.md)) and the dashboard's display are Lem's.

A program's title shows on the user's own machines only, never on a terminal shared with them, and
system notifications are behind the user's own switch. The reason: a title is whatever the terminal
printed set it to. A shell that puts each command line in the title shows it on the tab, secrets on
that line included, while other tabs are shown and on a shared screen.

A pane's title reaches the client as a value, never as tmux format text: `#{}`, `#()` and `%` in a
title run and expand nothing (tmux 3.8 writes `#(` as `_(`). tmux before 3.9 passes the title and
the bell but drops OSC 7501, so until 3.9 a program's state does not reach the tab on a real engine.
When 3.9 ships, what else its `programstatus` feature forwards (queries especially) needs a look.
