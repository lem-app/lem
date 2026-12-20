# Terminal status: title, bell, program state

The escape format is OSC 7501, revision 0.4. The frame messages (`title`, `status` in
[messages.md](messages.md)) and the dashboard's display are Lem's.

The title, the bell and OSC 7501 reach the frame as the program printed them. Each snapshot (the
terminal stream section of [messages.md](messages.md)) starts with the title and the program's last
OSC 7501 root record. The frame takes both once, as the snapshot ends: a snapshot with no title
clears the title, and one with no record clears the state.

A program's title shows on the user's own machines only, never on a terminal shared with them: it is
whatever the terminal printed, and a shell that puts each command line in the title shows any secret
on that line. System notifications are behind the user's own switch.

The frame answers no OSC 7501 query. The machine's terminal service answers the program, once,
whatever windows are open, with the fixed `ESC ] 7501 ; ? : states=idle,working,done,blocked,error :
kinds=permission,question,auth ESC \` (without the spaces): coding agents report their state only
to a terminal that answers. The frame accepts each kind and shows them all as blocked.
