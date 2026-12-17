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

On a snapshot stream (the terminal stream section of [messages.md](messages.md)) there is no tmux
between the program and the frame: the title, the bell and OSC 7501 reach the frame as the program
printed them, and each snapshot starts with the title and the program's last OSC 7501 root record.
The frame takes a snapshot's title and state once, as the snapshot ends: a snapshot that sets no
title clears the title, and one with no record clears the state. It answers no query there, an OSC
7501 one included: the machine's terminal service answers the program, once, whatever windows are
open, with the fixed `ESC ] 7501 ; ? : states=idle,working,done,blocked,error :
kinds=permission,question,auth ESC \` (without the spaces). Coding agents report their state only
to a terminal that answers. The frame accepts each kind and shows them all as blocked.
